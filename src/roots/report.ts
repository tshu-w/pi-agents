import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MESSAGE_TYPE, onTreeChange, treeMetadata, type Sender } from "../agents/registry.ts";
import { ensureDaemon } from "../daemon/client.mjs";
import { firstLine, sessionDir as resolveSessionDir, statePaths } from "./paths.mjs";
import { openStream } from "./transport.mjs";

export interface ReportHooks {
	treeIdle(): boolean;
	liveWork(): number;
	browsing(): boolean;
	host?: { socket: string; attached(): boolean; onChange(listener: () => void): void };
}

/** Whether the turn messaged `s`, among the full IDs it messaged: by its full ID, or by its short ID when the message lacks that. */
export const answered = (s: Sender, sent: string[]) => sent.some(id => s.fullId ? id === s.fullId : id.startsWith(s.id));

export function createReporter(pi: ExtensionAPI, hooks: ReportHooks): void {
	const paths = statePaths(), sessionDir = resolveSessionDir();
	let ctx: ExtensionContext | undefined, stream: { send(m: object): void; close(): void; end(ms: number): Promise<void> } | undefined;
	let gen = 0, timer: ReturnType<typeof setTimeout> | undefined, reconnectMs = 1000, dialog = false;
	let tools = new Map<string, string>(), turn: { at: number; failed: boolean; by: "user" | "agent"; replied?: boolean } | undefined;
	let by: "user" | "agent" = "user", fromUser = false, senders: Sender[] = [], sent: string[] = [], unanswered: Sender[] = [];
	let reply: string | undefined, title: string | undefined, unsub: (() => void) | undefined;

	const lastReply = (c: ExtensionContext) => {
		const last = c.sessionManager.getBranch().findLast(e => e.type === "message" && e.message.role === "assistant");
		const message = last?.type === "message" && last.message.role === "assistant" ? last.message : undefined;
		return { message, reply: message ? firstLine(message.content) || firstLine(message.errorMessage ?? "") : undefined };
	};

	const changed = () => {
		if (timer || !ctx) return;
		timer = setTimeout(() => {
			timer = undefined;
			if (!ctx || !stream) return;
			const m = ctx.sessionManager;
			if (title === undefined) {
				const first = m.getEntries().find(e => e.type === "message" && e.message.role === "user");
				if (first?.type === "message") title = firstLine((first.message as { content?: unknown }).content);
			}
			stream.send({
				type: "state",
				state: {
					id: m.getSessionId(), sessionFile: m.getSessionFile(), cwd: ctx.cwd, name: pi.getSessionName(), title,
					host: hooks.host?.socket, attached: hooks.host ? hooks.host.attached() : true,
					working: !ctx.isIdle() || ctx.hasPendingMessages() || !hooks.treeIdle(),
					blocked: dialog, tool: [...tools.values()].at(-1), reply, agents: hooks.liveWork(), turn,
				},
			});
		}, 50);
		timer.unref();
	};

	const retry = (g: number) => {
		if (g !== gen) return;
		setTimeout(() => { if (g === gen) void connect(g); }, reconnectMs).unref();
		reconnectMs = Math.min(reconnectMs * 2, 30000);
	};

	async function connect(g: number): Promise<void> {
		try {
			await ensureDaemon(paths, { sessionDir });
			const opened = await openStream(paths.daemon, { action: "stream", role: "session" }, {
				onMessage: (m: { type?: string; id?: string }) => { if (m?.type === "interrupt" && ctx && m.id === ctx.sessionManager.getSessionId()) ctx.abort(); },
				onClose: () => { if (stream === opened) { stream = undefined; retry(g); } },
			});
			opened.unref();
			if (g !== gen) return opened.close();
			stream = opened; reconnectMs = 1000; changed();
		} catch { retry(g); }
	}

	pi.on("session_start", (_e, current) => {
		if (!current.sessionManager.getSessionFile() || treeMetadata(current)) return;
		ctx = current; reply = lastReply(current).reply; unsub ??= onTreeChange(changed);
		void connect(++gen);
	});
	pi.on("session_shutdown", async () => {
		if (!ctx) return;
		const current = ctx, opened = stream;
		clearTimeout(timer); timer = stream = ctx = undefined; gen++;
		unsub?.(); unsub = undefined; dialog = fromUser = false; tools = new Map();
		turn = reply = title = undefined; by = "user"; senders = sent = unanswered = [];
		if (!opened) return;
		try { opened.send({ type: "end", id: current.sessionManager.getSessionId() }); } finally { await opened.end(1000); }
	});
	pi.on("message_end", ev => {
		const m = ev.message as { role: string; customType?: string; details?: { delivery?: string; sender?: Sender } };
		if (m.role === "user") fromUser = true;
		else if (m.role === "custom" && m.customType === MESSAGE_TYPE && m.details?.sender && m.details.delivery !== "write") senders.push(m.details.sender);
	});
	pi.on("session_info_changed", changed);
	pi.on("agent_start", changed);
	pi.on("tool_execution_start", ev => {
		if (ev.parentToolCallId) return;
		const detail = ev.args && typeof ev.args === "object" ? Object.values(ev.args).find(v => typeof v === "string" && v.trim()) : undefined;
		tools.set(ev.toolCallId, detail ? `${ev.toolName} ${firstLine(detail as string, 80)}` : ev.toolName);
		changed();
	});
	pi.on("tool_execution_end", ev => {
		const d = ev.result?.details as { id?: string; ids?: string[] } | undefined;
		if (ev.toolName === "agent" && !ev.isError && d) sent.push(...d.ids ?? (d.id ? [d.id] : []));
		if (tools.delete(ev.toolCallId)) changed();
	});
	pi.on("ui_prompt_start", () => { if (!hooks.browsing()) { dialog = true; changed(); } });
	pi.on("ui_prompt_end", () => { dialog = false; changed(); });
	pi.on("agent_settled", ev => {
		if (!ctx) return;
		const settled = lastReply(ctx);
		reply = settled.reply;
		if (fromUser) { by = "user"; unanswered = []; }
		else if (senders.length) { by = "agent"; unanswered.push(...senders); }
		unanswered = unanswered.filter(s => !answered(s, sent));
		fromUser = false; senders = []; sent = []; tools = new Map();
		turn = { at: Date.now(), failed: !ev.aborted && settled.message?.stopReason === "error", by, ...(by === "agent" && { replied: unanswered.length === 0 }) };
		changed();
	});
	hooks.host?.onChange(changed);
}
