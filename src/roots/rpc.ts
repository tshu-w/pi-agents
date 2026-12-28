import { getPackageDir, SessionManager, type AgentSession, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { deferred } from "../agents/wait.ts";
import { admit, agentSession, forwardUI, lane, type Job, type Lane } from "./rpc-patches.ts";

type Patchable = Record<PropertyKey, any>;
export interface RpcChannel { signal: AbortSignal; send(value: object): void; onMessage(listener: (value: any) => void): void; }
let toJsonEvent: ((event: unknown) => object) | undefined;
export const HANDOVER = "pi_agents_handover";

function branch(manager: SessionManager, leafId: string | null, parentSession: string | undefined): string {
	const copy = SessionManager.inMemory(manager.getCwd(), undefined, leafId ? [manager.getHeader()!, ...manager.getEntries()] : undefined);
	if (leafId) copy.createBranchedSession(leafId);
	const header = { ...copy.getHeader()!, parentSession };
	const file = join(manager.getSessionDir(), `${header.timestamp.replace(/[:.]/g, "-")}_${header.id}.jsonl`);
	mkdirSync(manager.getSessionDir(), { recursive: true });
	writeFileSync(file, [header, ...copy.getEntries()].map(e => `${JSON.stringify(e)}\n`).join(""), { flag: "wx" });
	return file;
}

function whenSettled(session: Patchable, job: Job | undefined, claim?: () => void): Promise<void> {
	const cur = lane(session);
	const settled = () => session.isIdle && !session._isEmittingAgentSettled && (job ? job.admitting === 0 : cur.admitting === 0 && cur.deferred === 0);
	return new Promise(resolve => {
		let done = false;
		const check = () => setImmediate(() => {
			if (done || !settled()) return;
			done = true; unsub(); cur.changed.delete(check); clearInterval(timer); claim?.(); resolve();
		});
		const unsub = session.subscribe(check); cur.changed.add(check);
		const timer = setInterval(check, 100); check();
	});
}

const stopTurn = (s: Patchable) => { if (s.isStreaming ? !s._agentRunAbortRequested : s.isCompacting) void s.abort().catch(() => undefined); };

async function drain(session: Patchable, cur: Lane): Promise<void> {
	if (cur.draining) return;
	cur.draining = true;
	try {
		while (cur.waiting.length) {
			let job: Job | undefined;
			await whenSettled(session, undefined, () => { job = cur.holder = cur.waiting.shift(); });
			if (!job) continue;
			let err: string | undefined;
			const unsub = session.subscribe((e: unknown) => { job!.channel.send({ event: toJsonEvent!(e) }); if (job!.stopped) stopTurn(session); });
			try {
				job.channel.send({ start: true });
				for (const { message, images } of job.prompts) {
					if (job.stopped || job.channel.signal.aborted) break;
					for (;;) {
						try { await new Promise<void>((res, rej) => { admit(session as AgentSession, job!, message, { images, source: "rpc", streamingBehavior: "followUp", preflightResult: () => res() }).then(res, rej); }); break; }
						catch (e) { if (!session.isCompacting || job.stopped) throw e; await whenSettled(session, job); }
					}
					await whenSettled(session, job);
				}
			} catch (e) { err = e instanceof Error ? e.message : String(e); }
			finally { unsub(); lane(session).holder = undefined; job.end(); job.channel.send(err === undefined ? { end: true } : { end: true, error: err }); }
		}
	} finally { cur.draining = false; }
}

const HANDLERS: Record<string, (cur: Patchable, cmd: Patchable, reply: (v: object) => void) => unknown> = {
	prompt: (cur, cmd, reply) => {
		let preflight = false;
		// Settled once the prompt ran, or once Pi put it off to after `agent_settled` handlers, which then run it.
		return cur.prompt(cmd.message, {
			images: cmd.images, streamingBehavior: cmd.streamingBehavior, source: "rpc",
			preflightResult: (disposition: string) => { preflight = true; reply({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition } }); },
		}).catch((e: Error) => { if (!preflight) reply({ id: cmd.id, type: "response", command: "prompt", success: false, error: e.message }); });
	},
	steer: async (c, m) => ({ disposition: await c.steer(m.message, m.images, { source: "rpc" }) }),
	follow_up: async (c, m) => ({ disposition: await c.followUp(m.message, m.images, { source: "rpc" }) }),
	abort: async c => { await c.abort(); },
	clear_queue: c => c.clearQueue(),
	get_state: c => ({
		model: c.model, thinkingLevel: c.thinkingLevel, isStreaming: c.isStreaming, isCompacting: c.isCompacting, steeringMode: c.steeringMode, followUpMode: c.followUpMode,
		sessionFile: c.sessionFile, sessionId: c.sessionId, sessionName: c.sessionName, autoCompactionEnabled: c.autoCompactionEnabled, messageCount: c.messages.length, pendingMessageCount: c.pendingMessageCount,
	}),
	set_model: async (c, m) => {
		const found = c.modelRuntime.getAvailableSnapshot().find((x: Patchable) => x.provider === m.provider && x.id === m.modelId);
		if (!found) throw new Error(`Model not found: ${m.provider}/${m.modelId}`);
		await c.setModel(found); return found;
	},
	cycle_model: async c => (await c.cycleModel()) ?? null,
	get_available_models: c => ({ models: c.modelRuntime.getAvailableSnapshot() }),
	set_thinking_level: (c, m) => void c.setThinkingLevel(m.level),
	cycle_thinking_level: c => { const level = c.cycleThinkingLevel(); return level ? { level } : null; },
	get_available_thinking_levels: c => ({ levels: c.getAvailableThinkingLevels() }),
	set_steering_mode: (c, m) => void c.setSteeringMode(m.mode),
	set_follow_up_mode: (c, m) => void c.setFollowUpMode(m.mode),
	compact: (c, m) => c.compact(m.customInstructions),
	set_auto_compaction: (c, m) => void c.setAutoCompactionEnabled(m.enabled),
	set_auto_retry: (c, m) => void c.setAutoRetryEnabled(m.enabled),
	abort_retry: c => void c.abortRetry(),
	abort_bash: c => void c.abortBash(),
	bash: async (c, m) => {
		const ev = await c.extensionRunner.emitUserBash({ type: "user_bash", command: m.command, excludeFromContext: m.excludeFromContext ?? false, cwd: c.sessionManager.getCwd() });
		if (ev?.result) { c.recordBashResult(m.command, ev.result, { excludeFromContext: m.excludeFromContext }); return ev.result; }
		return c.executeBash(m.command, undefined, { excludeFromContext: m.excludeFromContext, id: m.id, operations: ev?.operations });
	},
	get_session_stats: c => c.getSessionStats(),
	export_html: async (c, m) => ({ path: await c.exportToHtml(m.outputPath) }),
	new_session: (c, m) => ({ cancelled: false, sessionFile: branch(c.sessionManager, null, m.parentSession) }),
	fork: (c, m) => {
		const e = c.sessionManager.getEntry(m.entryId);
		if (e?.type !== "message" || e.message.role !== "user") throw new Error("Invalid entry ID for forking");
		const text = typeof e.message.content === "string" ? e.message.content : (e.message.content as Patchable[]).filter(p => p.type === "text" && typeof p.text === "string").map(p => p.text).join("");
		return { text, cancelled: false, sessionFile: branch(c.sessionManager, e.parentId, c.sessionFile) };
	},
	clone: c => {
		const leaf = c.sessionManager.getLeafId();
		if (!leaf) throw new Error("Cannot clone session: no current entry selected");
		return { cancelled: false, sessionFile: branch(c.sessionManager, leaf, c.sessionFile) };
	},
	get_fork_messages: c => ({ messages: c.getUserMessagesForForking() }),
	get_entries: (c, m) => {
		let entries = c.sessionManager.getEntries();
		if (m.since !== undefined) {
			const at = entries.findIndex((e: Patchable) => e.id === m.since);
			if (at === -1) throw new Error(`Entry not found: ${m.since}`);
			entries = entries.slice(at + 1);
		}
		return { entries, leafId: c.sessionManager.getLeafId() };
	},
	get_tree: c => ({ tree: c.sessionManager.getTree(), leafId: c.sessionManager.getLeafId() }),
	get_last_assistant_text: c => ({ text: c.getLastAssistantText() }),
	set_session_name: (c, m) => { const n = m.name.trim(); if (!n) throw new Error("Session name cannot be empty"); c.setSessionName(n); },
	get_messages: c => ({ messages: c.messages }),
	get_commands: c => ({
		commands: [
			...c.extensionRunner.getRegisteredCommands().map((x: Patchable) => ({ name: x.invocationName, description: x.description, source: "extension", sourceInfo: x.sourceInfo })),
			...c.promptTemplates.map((t: Patchable) => ({ name: t.name, description: t.description, source: "prompt", sourceInfo: t.sourceInfo })),
			...c.resourceLoader.getSkills().skills.map((s: Patchable) => ({ name: `skill:${s.name}`, description: s.description, source: "skill", sourceInfo: s.sourceInfo })),
		],
	}),
};

export function createRpc() {
	// Clients that send again what a Session handing over did not answer (`pd --mode rpc`), told once it hands over.
	const clients = new Set<RpcChannel>(), printers = new Set<RpcChannel>(), resenders = new Set<RpcChannel>();
	let session: Patchable | undefined, unsubscribe: (() => void) | undefined, handling = 0, refusal: string | undefined, handedOver = false;
	const broadcast = (v: object) => { for (const c of clients) c.send(v); };

	return {
		async prepare(): Promise<void> { toJsonEvent ??= (await import(pathToFileURL(join(getPackageDir(), "dist/modes/json-event.js")).href)).toJsonEvent; },
		open(manager: ExtensionContext["sessionManager"], channel: RpcChannel, resend = false): { header: unknown } {
			const cur = agentSession(manager);
			if (!cur) throw new Error("The Session is not ready.");
			if (session !== cur) {
				unsubscribe?.(); session = cur;
				unsubscribe = cur.subscribe(e => broadcast(toJsonEvent!(e)));
				forwardUI(manager, r => broadcast({ type: "extension_ui_request", id: randomUUID(), ...r }));
			}
			clients.add(channel);
			if (resend) { resenders.add(channel); if (handedOver) channel.send({ type: HANDOVER }); }
			channel.signal.addEventListener("abort", () => { clients.delete(channel); resenders.delete(channel); }, { once: true });
			channel.onMessage(async cmd => {
				const id = cmd?.id, type = cmd?.type;
				if (type === "extension_ui_response") return;
				// Once the Session hands over to updated code, commands go to it reopened there; pd sends them again.
				if (refusal !== undefined) return channel.send({ id, type: "response", command: type, success: false, error: refusal, retryable: true });
				let open = true;
				const done = () => { if (open) { open = false; handling--; } };
				const reply = (v: object) => { done(); channel.send(v); };
				handling++;
				try {
					const fn = typeof type === "string" && Object.hasOwn(HANDLERS, type) ? HANDLERS[type] : undefined;
					if (!fn) return reply({ id, type: "response", command: type, success: false, error: `Unknown command: ${type}` });
					const data = await fn(session!, cmd, reply);
					if (type !== "prompt") reply({ id, type: "response", command: type, success: true, ...(data !== undefined && { data }) });
				} catch (e) { reply({ id, type: "response", command: type, success: false, error: e instanceof Error ? e.message : String(e) }); }
				finally { done(); }
			});
			return { header: manager.getHeader() };
		},
		print(manager: ExtensionContext["sessionManager"], channel: RpcChannel): { header: unknown } {
			const cur = agentSession(manager) as Patchable | undefined;
			if (!cur) throw new Error("The Session is not ready.");
			const queue = lane(cur);
			let job: Job | undefined;
			const withdraw = () => { const at = job ? queue.waiting.indexOf(job) : -1; return at >= 0 && (queue.waiting.splice(at, 1), true); };
			printers.add(channel);
			channel.signal.addEventListener("abort", () => { printers.delete(channel); withdraw(); }, { once: true });
			channel.onMessage(cmd => {
				if (cmd?.type === "run" && !job) {
					if (refusal !== undefined) return channel.send({ end: true, error: refusal });
					const done = deferred();
					job = { channel, prompts: cmd.prompts, stopped: false, admitting: 0, ended: done.promise, end: done.resolve };
					queue.waiting.push(job); void drain(cur, queue);
				} else if (cmd?.type === "stop" && job && !job.stopped) {
					job.stopped = true;
					if (withdraw()) channel.send({ end: true }); else if (queue.holder === job) stopTurn(cur);
				}
			});
			return { header: manager.getHeader() };
		},
		clients: () => clients.size + printers.size,
		/** Whether a command is being handled, a `!` command runs, or a prompt or a print run is on its way into the Session. */
		busy(manager: ExtensionContext["sessionManager"]): boolean {
			const cur = agentSession(manager) as Patchable | undefined, l = cur && lane(cur);
			return handling > 0 || Boolean(cur?.isBashRunning || cur?._isEmittingAgentSettled) || Boolean(l && (l.admitting || l.deferred || l.waiting.length || l.holder));
		},
		/**
		 * Refuses commands with `reply` while it is set. A refusal still set once this tick ends is a hand-over: no command
		 * runs any more, so clients that send again what got no answer are told.
		 */
		refuse(reply: string | undefined): void {
			refusal = reply; handedOver = false;
			if (reply !== undefined) setImmediate(() => { if (refusal === undefined || handedOver) return; handedOver = true; for (const c of resenders) c.send({ type: HANDOVER }); });
		},
		close(): void { unsubscribe?.(); unsubscribe = undefined; if (session) forwardUI(session.sessionManager); session = undefined; clients.clear(); resenders.clear(); },
	};
}
