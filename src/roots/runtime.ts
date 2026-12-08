import { buildSessionContext, getPackageDir, hasTrustRequiringProjectResources, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { MESSAGE_TYPE, modelLabel, trackTreeWork, treeMetadata } from "../agents/registry.ts";
import { sendViaDaemon } from "../daemon/client.mjs";
import { piLaunch } from "../pi.mjs";
import { prepareDirectory, statePaths, sessionDir as resolveSessionDir } from "./paths.mjs";
import { readMailbox, updateMailbox } from "./mailbox.ts";
import { createRpc } from "./rpc.ts";
import { rootSnapshot } from "./snapshot.mjs";
import { recoverSocket } from "./socket-recovery.mjs";
import { listen, request } from "./transport.mjs";

export type RootDelivery = "followUp" | "steer" | "write";

export interface RootMessage {
	id: string;
	sender?: { id: string; name?: string };
	user?: true;
	recipient: string;
	body: string;
	deliverAs?: RootDelivery;
}

export interface RootEntry {
	id: string;
	name?: string;
	cwd: string;
	state: "running" | "idle";
	sessionFile: string;
	model?: string;
}

export interface RootHooks {
	/** Resolves true when the message waits for the recipient's current turn to end. */
	receive(message: RootMessage): boolean | void | Promise<boolean | void>;
	treeIdle(): boolean;
	receivedIds(ctx: ExtensionContext): Iterable<string>;
}

type SendError = Error & { code?: string; uncertainDelivery?: boolean };

function sendFailure(error: SendError, label: string): string {
	switch (error.code) {
		case "ENOENT":
		case "ECONNREFUSED":
			return `${label} is offline, and a write does not start it. Send an input instead.`;
		case "NOT_READY":
			return `${label} is still starting. Try again shortly.`;
		case "HOST_START_FAILED":
			return `${label} could not start: ${error.message}`;
		case "UNAVAILABLE":
			return `${label} cannot take messages: ${error.message}.`;
		case "SESSION_OCCUPIED":
			return `${label} is open in another Pi and cannot take messages.`;
		case "UNKNOWN_AGENT":
			return `No saved Session of ${label} was found.`;
		case "ETIMEDOUT":
			return `${label} did not accept the message in time. Try again later.`;
		default:
			return `Sending to ${label} failed: ${error.message}`;
	}
}

function piCli(): string {
	const dir = getPackageDir();
	const bundled = join(dir, "dist/bundle/cli.js");
	return existsSync(bundled) ? bundled : join(dir, "dist/cli.js");
}

export function createRootRuntime(pi: ExtensionAPI, hooks: RootHooks) {
	const paths = statePaths();
	const sessionDir = resolveSessionDir();
	let active: ExtensionContext | undefined;
	let server: Awaited<ReturnType<typeof listen>> | undefined;
	let ready = false;
	let seen = new Set<string>();
	let redelivered: Promise<void> = Promise.resolve();
	const rpc = createRpc();

	function availabilityError(): string | undefined {
		const ctx = active!;
		if (!ctx.model) return "it has no available model";
		const saved = buildSessionContext(ctx.sessionManager.getEntries(), ctx.sessionManager.getLeafId()).model;
		if (saved && (saved.provider !== ctx.model.provider || saved.modelId !== ctx.model.id)) {
			return `its saved model ${saved.provider}/${saved.modelId} is unavailable`;
		}
		if (hasTrustRequiringProjectResources(ctx.cwd) && !ctx.isProjectTrusted()) return `its project in ${ctx.cwd} is not trusted`;
	}

	function idle(): boolean {
		return active !== undefined && active.isIdle() && !active.hasPendingMessages() && hooks.treeIdle();
	}

	function current() {
		const ctx = active!;
		return {
			id: ctx.sessionManager.getSessionId(),
			name: pi.getSessionName(),
			cwd: ctx.cwd,
			sessionFile: ctx.sessionManager.getSessionFile()!,
			state: idle() ? "idle" : "running",
			ready,
			pid: process.pid,
			model: ctx.model ? { provider: ctx.model.provider, modelId: ctx.model.id, ...(ctx.model.reasoning && { thinkingLevel: pi.getThinkingLevel() }) } : undefined,
			availabilityError: availabilityError(),
		};
	}

	async function accept(message: RootMessage, { signal }: { signal: AbortSignal }) {
		if (!ready || !active) throw Object.assign(new Error("The recipient is not ready."), { code: "NOT_READY" });
		if (message.recipient !== active.sessionManager.getSessionId()) throw new Error("Message recipient does not match this Agent.");
		const error = availabilityError();
		if (error) throw Object.assign(new Error(error), { code: "UNAVAILABLE" });
		signal.throwIfAborted();
		await redelivered;
		let queued = false;
		if (!seen.has(message.id)) {
			// Kept until it is in the Session, so that a restart delivers it; the user's message carries no ID there.
			if (!message.user) updateMailbox(message.recipient, (mailbox) => { mailbox.inbox.push(message); });
			try {
				queued = await receive(message);
			} catch (error) {
				forget(message.recipient, message.id);
				throw error;
			}
			settle();
		}
		return { accepted: true, messageId: message.id, ...(queued && { queued }) };
	}

	async function receive(message: RootMessage): Promise<boolean> {
		seen.add(message.id);
		const release = trackTreeWork(message.recipient);
		try {
			return await hooks.receive(message) === true;
		} catch (error) {
			seen.delete(message.id);
			throw error;
		} finally {
			release();
		}
	}

	async function redeliver(sessionId: string) {
		if (!ready || availabilityError()) return;
		for (const message of readMailbox(sessionId).inbox) {
			if (!ready) return;
			if (seen.has(message.id)) continue;
			try {
				await receive(message);
			} catch (error) {
				console.warn(`[pi-agents] redelivery of message ${message.id} failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		settle();
	}

	function forget(sessionId: string, messageId: string) {
		updateMailbox(sessionId, (mailbox) => {
			const kept = mailbox.inbox.filter((message) => message.id !== messageId);
			if (kept.length === mailbox.inbox.length) return false;
			mailbox.inbox = kept;
		});
	}

	function settle() {
		if (!active) return;
		const ctx = active;
		updateMailbox(ctx.sessionManager.getSessionId(), (mailbox) => {
			// Pi writes a Session's file once it holds a conversation; until then its entries are only in memory.
			if (mailbox.inbox.length === 0 || !existsSync(ctx.sessionManager.getSessionFile()!)) return false;
			const received = new Set(hooks.receivedIds(ctx));
			const kept = mailbox.inbox.filter((message) => !received.has(message.id));
			if (kept.length === mailbox.inbox.length) return false;
			mailbox.inbox = kept;
		});
	}

	pi.on("resources_discover", () => {
		if (!active || !server || ready) return;
		ready = true;
		const sessionId = active.sessionManager.getSessionId();
		redelivered = new Promise((resolve) => setTimeout(resolve)).then(() => redeliver(sessionId));
	});

	// Pi adds a message to the Session after this event's handlers. One added while the Session is idle has no event; the other places settle it.
	pi.on("message_end", (event) => {
		const message = event.message;
		if (message.role === "custom" && message.customType === MESSAGE_TYPE && (message.details as { messageId?: string } | undefined)?.messageId) setTimeout(settle);
	});
	pi.on("agent_end", () => settle());

	return {
		/** Other root Agents with their state. Only a root Agent sees them. */
		async roots(signal?: AbortSignal): Promise<RootEntry[]> {
			if (!active || !ready) return [];
			const self = current();
			const records = await rootSnapshot(paths, sessionDir, { signal, current: self });
			return records
				.filter((root: { id: string }) => root.id !== self.id)
				.map(({ id, name, cwd, state, sessionFile, model }: Omit<RootEntry, "model"> & { model?: { provider: string; modelId: string; thinkingLevel?: string } }) => ({
					id, name, cwd, state, sessionFile, ...(model && { model: modelLabel(model.provider, model.modelId, model.thinkingLevel) }),
				}));
		},

		/** Sends to another root: inputs start it in a host through the daemon, writes reach it only while it runs. */
		async send(target: { id: string; label: string }, delivery: RootDelivery, body: string, signal?: AbortSignal): Promise<{ queued: boolean }> {
			if (!active || !ready) throw new Error("This Session is not saved, so it cannot message other root Agents.");
			const sender = { id: active.sessionManager.getSessionId(), ...(pi.getSessionName() ? { name: pi.getSessionName() } : {}) };
			const message: RootMessage = { id: randomUUID(), sender, recipient: target.id, body, deliverAs: delivery };
			const deliver = async (): Promise<{ queued?: boolean }> => {
				if (delivery === "write") {
					const receipt: { accepted?: boolean; messageId?: string; queued?: boolean } = await request(paths.session(target.id), { action: "deliver", message }, { signal });
					if (receipt?.accepted !== true || receipt.messageId !== message.id) {
						throw Object.assign(new Error("Invalid acknowledgement"), { uncertainDelivery: true });
					}
					return receipt;
				}
				// The recipient runs with this Session's Pi, environment, and pi-agents, which Pi loads once.
				// The daemon has checked the recipient's acknowledgement.
				const extension = pi.getAllTools().find((tool) => tool.name === "agent")!.sourceInfo.path;
				const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
				const launch = { ...piLaunch(piCli(), ["-e", extension], env), env };
				return await sendViaDaemon(paths, message, { sessionDir, launch, signal });
			};
			let resent = false;
			try {
				try {
					return { queued: (await deliver()).queued === true };
				} catch (error) {
					if (!(error as SendError).uncertainDelivery || signal?.aborted) throw error;
					resent = true;
					return { queued: (await deliver()).queued === true };
				}
			} catch (error) {
				if (signal?.aborted) throw new Error(`Sending to ${target.label} was cancelled.`);
				if (resent) throw new Error(`${target.label} did not confirm the message. It may have received it.`);
				throw new Error(sendFailure(error as SendError, target.label));
			}
		},

		async start(ctx: ExtensionContext): Promise<void> {
			if (server && active?.sessionManager === ctx.sessionManager) {
				active = ctx;
				return;
			}
			if (!ctx.sessionManager.getSessionFile() || treeMetadata(ctx)) return;
			active = ctx;
			seen = new Set(hooks.receivedIds(ctx));
			await prepareDirectory(paths.runtime);
			const socket = paths.session(ctx.sessionManager.getSessionId());
			await recoverSocket(socket);
			await rpc.prepare();
			server = await listen(socket, {
				status: current,
				accept,
				stream: (input: { role: string }, channel: Parameters<typeof rpc.open>[1]) => {
					if (input.role !== "rpc" && input.role !== "print") throw new Error("Unsupported stream role.");
					if (!ready || !active) throw Object.assign(new Error("The Session is not ready for RPC clients."), { code: "NOT_READY" });
					return input.role === "rpc" ? rpc.open(active.sessionManager, channel) : rpc.print(active.sessionManager, channel);
				},
			});
		},

		rpcClients: () => rpc.clients(),

		async stop(): Promise<void> {
			settle();
			ready = false;
			rpc.close();
			await server?.close();
			server = undefined;
			active = undefined;
		},
	};
}

export type RootRuntime = ReturnType<typeof createRootRuntime>;
