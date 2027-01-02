import { buildSessionContext, getPackageDir, hasTrustRequiringProjectResources, VERSION, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { deliveredIds, MESSAGE_TYPE, modelLabel, trackTreeWork, treeMetadata } from "../agents/registry.ts";
import { sendViaDaemon } from "../daemon/client.mjs";
import { executableOnPath, nextPi, notePiPackage, packageOf, piVersion, runningCli } from "../pi.mjs";
import { rootSnapshot } from "./discovery.mjs";
import { readMailbox, updateMailbox } from "./mailbox.ts";
import { fault, prepareDirectory, sessionDir as resolveSessionDir, statePaths } from "./paths.mjs";
import { createRpc } from "./rpc.ts";
import { listen, recoverSocket, request } from "./transport.mjs";

export type RootDelivery = "followUp" | "steer" | "write";
export interface RootMessage { id: string; sender?: { id: string; name?: string }; user?: true; recipient: string; body: string; deliverAs?: RootDelivery; }
export interface RootEntry { id: string; name?: string; cwd: string; state: "running" | "idle"; sessionFile: string; model?: string; }
export interface RootHooks {
	/** A message, or notes and steers delivered together. */
	receive(message: RootMessage | RootMessage[]): boolean | void | Promise<boolean | void>;
	treeIdle(): boolean;
	receivedIds(ctx: ExtensionContext): Iterable<string>;
}
type SendError = Error & { code?: string; uncertainDelivery?: boolean };

const SEND_ERRORS: Record<string, (l: string, m: string) => string> = {
	ENOENT: l => `${l} is offline, and a write does not start it. Send an input instead.`,
	ECONNREFUSED: l => `${l} is offline, and a write does not start it. Send an input instead.`,
	NOT_READY: l => `${l} is still starting. Try again shortly.`,
	HOST_START_FAILED: (l, m) => `${l} could not start: ${m}`,
	UNAVAILABLE: (l, m) => `${l} cannot take messages because ${m}.`,
	SESSION_OCCUPIED: l => `${l} is open in another Pi and cannot take messages.`,
	UNKNOWN_AGENT: l => `No saved Session of ${l} was found.`,
	SERVER_CLOSED: l => `${l} is offline, and a write does not start it. Send an input instead.`,
	ETIMEDOUT: l => `${l} did not accept the message in time. Try again later.`,
};

/** What the model reads of a send that failed: a timeout that may have delivered it does not ask to send again. */
export function sendError(label: string, err: SendError): string {
	if (err.code === "ETIMEDOUT" && err.uncertainDelivery !== false) return `${label} did not confirm the message in time. It may have received it.`;
	return err.code && Object.hasOwn(SEND_ERRORS, err.code) ? SEND_ERRORS[err.code](label, err.message) : `Sending to ${label} failed: ${err.message}`;
}

export function createRootRuntime(pi: ExtensionAPI, hooks: RootHooks) {
	const paths = statePaths(), sessionDir = resolveSessionDir(), rpc = createRpc();
	let active: ExtensionContext | undefined, server: Awaited<ReturnType<typeof listen>> | undefined;
	let ready = false, seen = new Set<string>(), redelivered: Promise<void> = Promise.resolve(), handingOver = false, taking = 0;
	// Taken at start: if an update removes it later, the daemon sees it gone and finds pi on PATH.
	const ownCli = runningCli(), remember = join(paths.state, "pi");
	// pd asks a script that starts Pi again once a session of another Pi has started.
	if (ownCli) notePiPackage(remember, packageOf(ownCli));
	// This Pi's directory, while it holds this Pi.
	const piDir = (() => { try { const dir = realpathSync(getPackageDir()); return piVersion(dir) === VERSION ? dir : undefined; } catch { return undefined; } })();
	const next = () => nextPi(remember, piDir, VERSION) as { dir?: string; version?: string } | undefined;

	function availabilityError(): string | undefined {
		const ctx = active!;
		if (!ctx.model) return "it has no available model";
		const saved = buildSessionContext(ctx.sessionManager.getEntries(), ctx.sessionManager.getLeafId()).model;
		if (saved && (saved.provider !== ctx.model.provider || saved.modelId !== ctx.model.id)) return `its saved model ${saved.provider}/${saved.modelId} is unavailable`;
		if (hasTrustRequiringProjectResources(ctx.cwd) && !ctx.isProjectTrusted()) return `its project in ${ctx.cwd} is not trusted`;
	}

	function current() {
		const ctx = active!;
		return {
			id: ctx.sessionManager.getSessionId(), name: pi.getSessionName(), cwd: ctx.cwd, sessionFile: ctx.sessionManager.getSessionFile()!,
			state: active && active.isIdle() && !active.hasPendingMessages() && hooks.treeIdle() ? "idle" : "running",
			ready, pid: process.pid,
			model: ctx.model ? { provider: ctx.model.provider, modelId: ctx.model.id, ...(ctx.model.reasoning && { thinkingLevel: pi.getThinkingLevel() }) } : undefined,
			availabilityError: availabilityError(),
		};
	}

	async function receive(msg: RootMessage | RootMessage[]): Promise<boolean> {
		const msgs = [msg].flat();
		for (const m of msgs) seen.add(m.id);
		const release = trackTreeWork(msgs[0]!.recipient);
		try { return await hooks.receive(msg) === true; }
		catch (e) { for (const m of msgs) seen.delete(m.id); throw e; }
		finally { release(); }
	}

	function settle() {
		if (!active) return;
		const ctx = active;
		updateMailbox(ctx.sessionManager.getSessionId(), m => {
			if (!m.inbox.length || !existsSync(ctx.sessionManager.getSessionFile()!)) return false;
			const received = new Set(hooks.receivedIds(ctx));
			const kept = m.inbox.filter(x => !received.has(x.id));
			if (kept.length === m.inbox.length) return false;
			m.inbox = kept;
		});
	}

	async function accept(msg: RootMessage, options: { signal: AbortSignal }) {
		// Refused before it is kept, so that its sender delivers it again, to the Session reopened on the updated code.
		if (handingOver) throw fault("SERVER_CLOSED", "The Session is switching to updated code; the message was not taken", { uncertainDelivery: false });
		taking++;
		try { return await take(msg, options); } finally { taking--; }
	}

	async function take(msg: RootMessage, { signal }: { signal: AbortSignal }) {
		if (!ready || !active) throw fault("NOT_READY", "The recipient is not ready.");
		if (msg.recipient !== active.sessionManager.getSessionId()) throw new Error("Message recipient does not match this Agent.");
		const err = availabilityError();
		if (err) throw fault("UNAVAILABLE", err);
		signal.throwIfAborted();
		await redelivered;
		let queued = false;
		if (!seen.has(msg.id)) {
			if (!msg.user) updateMailbox(msg.recipient, m => { m.inbox.push(msg); });
			try { queued = await receive(msg); }
			catch (e) {
				updateMailbox(msg.recipient, m => { const k = m.inbox.filter(x => x.id !== msg.id); if (k.length === m.inbox.length) return false; m.inbox = k; });
				throw e;
			}
			settle();
		}
		return { accepted: true, messageId: msg.id, ...(queued && { queued }) };
	}

	pi.on("resources_discover", () => {
		if (!active || !server || ready) return;
		ready = true;
		const id = active.sessionManager.getSessionId();
		redelivered = new Promise(r => setTimeout(r)).then(async () => {
			if (!ready || availabilityError()) return;
			// Notes and steers from one sender that wait together go in as one; each followUp on its own, in order. After a
			// followUp, which waits for the turn the first message starts, later steers queue behind it as followUps; notes stay
			// notes, which start no turn.
			let task = false, batch: RootMessage[] = [];
			const deliver = async (msgs: RootMessage[]) => {
				if (task) msgs = msgs.map(m => m.deliverAs === "steer" ? { ...m, deliverAs: "followUp" } : m);
				try { await receive(msgs.length === 1 ? msgs[0]! : msgs); }
				catch (e) { console.warn(`[pi-agents] redelivery of message ${msgs.map(m => m.id).join(", ")} failed: ${e instanceof Error ? e.message : String(e)}`); }
			};
			for (const msg of readMailbox(id).inbox) {
				if (!ready) return;
				if (seen.has(msg.id)) continue;
				const note = !msg.user && (msg.deliverAs === "steer" || msg.deliverAs === "write");
				if (batch.length && (!note || msg.sender?.id !== batch[0]!.sender?.id)) { await deliver(batch); batch = []; if (!ready) return; }
				if (note) { batch.push(msg); continue; }
				await deliver([msg]);
				task ||= (msg.deliverAs ?? "followUp") === "followUp";
			}
			if (batch.length) await deliver(batch);
			settle();
		});
	});
	pi.on("message_end", ev => {
		const m = ev.message;
		if (m.role === "custom" && m.customType === MESSAGE_TYPE && deliveredIds(m.details).length) setTimeout(settle);
	});
	pi.on("agent_end", settle);

	return {
		async roots(signal?: AbortSignal): Promise<RootEntry[]> {
			if (!active || !ready) return [];
			const self = current();
			const records = await rootSnapshot(paths, sessionDir, { signal, current: self });
			return records.filter((r: { id: string }) => r.id !== self.id).map(({ id, name, cwd, state, sessionFile, model }: any) => ({
				id, name, cwd, state, sessionFile, ...(model && { model: modelLabel(model.provider, model.modelId, model.thinkingLevel) }),
			}));
		},
		async send(target: { id: string; label: string }, delivery: RootDelivery, body: string, signal?: AbortSignal): Promise<{ queued: boolean }> {
			if (!active || !ready) throw new Error("This Session is not saved, so it cannot message other root Agents.");
			const sender = { id: active.sessionManager.getSessionId(), ...(pi.getSessionName() ? { name: pi.getSessionName() } : {}) };
			const message: RootMessage = { id: randomUUID(), sender, recipient: target.id, body, deliverAs: delivery };
			const deliver = async (): Promise<{ queued?: boolean }> => {
				if (delivery === "write") {
					const r = await request(paths.session(target.id), { action: "deliver", message }, { signal });
					if (r?.accepted !== true || r.messageId !== message.id) throw Object.assign(new Error("Invalid acknowledgement"), { uncertainDelivery: true });
					return r;
				}
				const ext = pi.getAllTools().find(t => t.name === "agent")!.sourceInfo.path;
				const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
				// A woken root runs this Pi, or the one a later session ran once this one is out of date, so that it does not
				// note this Pi again; the daemon finds pi on PATH if it is gone by then. The package the extension imports may be
				// its own dependency, so the CLI this process runs comes first.
				const cliIn = (dir: string) => { const bundled = join(dir, "dist/bundle/cli.js"); return existsSync(bundled) ? bundled : join(dir, "dist/cli.js"); };
				const other = next()?.dir, newer = other !== undefined && other !== piDir;
				const cli = newer ? cliIn(other) : ownCli ?? cliIn(getPackageDir());
				// Pi's override of its package directory names this one.
				if (newer && env.PI_PACKAGE_DIR) env.PI_PACKAGE_DIR = other;
				const launch = { command: executableOnPath("node", process.execPath, env), args: [cli, "-e", ext], env };
				return sendViaDaemon(paths, message, { sessionDir, launch, signal });
			};
			let resent = false;
			try {
				try { return { queued: (await deliver()).queued === true }; }
				catch (e) { if (!(e as SendError).uncertainDelivery || signal?.aborted) throw e; resent = true; return { queued: (await deliver()).queued === true }; }
			} catch (e) {
				const err = e as SendError;
				if (signal?.aborted) throw new Error("Operation aborted");
				if (resent) throw new Error(`${target.label} did not confirm the message. It may have received it.`);
				throw new Error(sendError(target.label, err));
			}
		},
		async start(ctx: ExtensionContext): Promise<void> {
			if (server && active?.sessionManager === ctx.sessionManager) { active = ctx; return; }
			if (!ctx.sessionManager.getSessionFile() || treeMetadata(ctx)) return;
			active = ctx;
			seen = new Set(hooks.receivedIds(ctx));
			await prepareDirectory(paths.runtime);
			const socket = paths.session(ctx.sessionManager.getSessionId());
			await recoverSocket(socket);
			await rpc.prepare();
			server = await listen(socket, {
				status: current, accept,
				stream: (input: { role: string; resend?: boolean }, channel: Parameters<typeof rpc.open>[1]) => {
					if (input.role !== "rpc" && input.role !== "print") throw new Error("Unsupported stream role.");
					if (!ready || !active) throw fault("NOT_READY", "The Session is not ready for RPC clients.");
					return input.role === "rpc" ? rpc.open(active.sessionManager, channel, input.resend === true) : rpc.print(active.sessionManager, channel);
				},
			});
		},
		rpcClients: () => rpc.clients(),
		/** Handing the Session over to another Pi: it refuses commands and messages while it exits, to reach it reopened there. */
		handOver: {
			next,
			busy: () => taking > 0 || (active !== undefined && rpc.busy(active.sessionManager)),
			begin(reply: string) { handingOver = true; rpc.refuse(reply); },
			end() { handingOver = false; rpc.refuse(undefined); },
		},
		async stop(): Promise<void> {
			settle(); ready = false; rpc.close();
			await server?.close(); server = undefined; active = undefined;
		},
	};
}

export type RootRuntime = ReturnType<typeof createRootRuntime>;
