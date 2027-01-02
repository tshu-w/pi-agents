import { AgentSession, AgentSessionRuntime, ExtensionRunner, getAgentDir, parseSessionEntries, SessionManager, VERSION, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as path from "node:path";
import { Agents, notePromptSections, type Limits } from "./agents/agents.ts";
import { customMessage, liveWork, MESSAGE_TYPE, messageText, modelLabel, nodes, receivedMessageIds, rememberRoots, sender, treeIdle, treeMetadata, visibleIds, type AgentNode, type Notice } from "./agents/registry.ts";
import { registerAgentTool } from "./agents/tool.ts";
import { throwSettled } from "./agents/wait.ts";
import { hostExtension } from "./host/extension.ts";
import { registerMainAgent } from "./main-agent.ts";
import { applyProgramOnlyFlag, CODEMODE_TOOL_NAME, loadPiCodemode, PROGRAM_ONLY_FLAG } from "./programs/codemode.ts";
import { PROGRAM_TOOL_NAME } from "./programs/execute.ts";
import { installProgramPatches } from "./programs/pi-patches.ts";
import { addProgramFiles, Programs } from "./programs/programs.ts";
import { registerProgramTools } from "./programs/tool.ts";
import { installGuard } from "./roots/guard.mjs";
import lockExtension from "./roots/lock-extension.mjs";
import { readJsonSync, statePaths } from "./roots/paths.mjs";
import { createReporter } from "./roots/report.ts";
import { agentSession, installQueuePatches, installRpcPatches } from "./roots/rpc-patches.ts";
import { createRootRuntime } from "./roots/runtime.ts";
import { createPanel, renderAgentMessage, showQueue } from "./ui/panel.ts";
import { openTaskViewer } from "./ui/viewer.ts";

const DEFAULT_LIMITS: Limits = { maxConcurrent: 3, maxOutstanding: 8 };
interface Settings extends Limits { extensions: string[]; messageUser: boolean; }

export function readSettings(agentDir: string): Settings {
	let raw: unknown;
	try { raw = readJsonSync(path.join(agentDir, "settings.json"), {}, true)?.["pi-agents"]; } catch {}
	const section = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
	const settings: Settings = { ...DEFAULT_LIMITS, extensions: [], messageUser: false };
	const { maxConcurrent = DEFAULT_LIMITS.maxConcurrent, maxOutstanding = DEFAULT_LIMITS.maxOutstanding, extensions = [], messageUser = false } = section;
	const pos = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 1;
	if (pos(maxConcurrent) && pos(maxOutstanding) && maxConcurrent <= maxOutstanding) { settings.maxConcurrent = maxConcurrent; settings.maxOutstanding = maxOutstanding; }
	else console.warn(`[pi-agents] invalid maxConcurrent/maxOutstanding ${JSON.stringify({ maxConcurrent, maxOutstanding })}; using ${DEFAULT_LIMITS.maxConcurrent}/${DEFAULT_LIMITS.maxOutstanding}`);
	if (Array.isArray(extensions) && extensions.every(e => typeof e === "string")) settings.extensions = [...new Set(extensions.map(e => path.resolve(agentDir, e)))];
	else console.warn("[pi-agents] invalid extensions; expected an array of paths");
	if (typeof messageUser === "boolean") settings.messageUser = messageUser;
	else console.warn("[pi-agents] invalid messageUser; expected true or false");
	return settings;
}

function olderThan(version: string, min: string): boolean {
	const a = version.split(/[.-]/).map(p => Number.parseInt(p, 10) || 0), b = min.split(".").map(Number);
	for (let i = 0; i < b.length; i++) if (a[i] !== b[i]) return (a[i] ?? 0) < b[i]!;
	return false;
}

export default async function (pi: ExtensionAPI): Promise<void> {
	if (olderThan(VERSION, "1.2.0")) throw new Error(`pi-agents requires Pi 1.2.0 or later, found ${VERSION}`);
	const agentDir = getAgentDir(), settings = readSettings(agentDir), piCodemode = await loadPiCodemode();
	let node: AgentNode | undefined, programs: Programs | undefined, ctx!: ExtensionContext, queryingBusy = false, browsing = false, warnedBoth = false;
	// Reports of Agents that arrive while the root runs, and how to deliver them as one.
	let reports: { text: string; notice: Notice }[] = [], reportsAsWrites = false, deliverReports = (_write?: boolean): void => {};
	const panel = createPanel(() => node);
	const idle = () => node === undefined || treeIdle(node.rootId);

	installGuard({ SessionManager, AgentSession, AgentSessionRuntime, parseSessionEntries, stateDir: statePaths().locks });
	installProgramPatches(AgentSession, ExtensionRunner, piCodemode.codemodeSchema);
	installQueuePatches(AgentSession);
	const roots = createRootRuntime(pi, {
		receive: async (received) => {
			const msgs = [received].flat(), msg = msgs[0]!;
			// Messages taken together go as the most that any of them asks: a followUp, a steer, or a write.
			const delivery = (["followUp", "steer", "write"] as const).find(d => msgs.some(m => (m.deliverAs ?? "followUp") === d))!;
			if (msg.user) return pi.sendUserMessage(msg.body, { deliverAs: delivery === "steer" ? "steer" : "followUp" });
			rememberRoots((await roots.roots()).map(r => r.id));
			if (!node) return;
			const ids = visibleIds(node.scopeId, true), queued = delivery === "followUp" && !node.stopped && node.busy();
			// One sender's messages taken together read as one message from it.
			const text = messageText(msg.sender!, false, delivery, msgs.map(m => m.body).join("\n\n"), ids);
			node.receive(text, delivery, Array.isArray(received) ? msgs.map(m => m.id) : msg.id, { ...sender(msg.sender!, ids), fullId: msg.sender!.id });
			return queued;
		},
		treeIdle: idle,
		receivedIds: receivedMessageIds,
	});
	lockExtension(pi, { start: (c: ExtensionContext) => roots.start(c), stop: () => roots.stop(), runner: ExtensionRunner });
	const host = hostExtension(pi, { treeIdle: idle, rpcClients: () => roots.rpcClients(), handOver: roots.handOver });
	installRpcPatches(AgentSession, ExtensionRunner);
	createReporter(pi, { treeIdle: idle, liveWork: () => node ? liveWork(node) : 0, browsing: () => browsing, host });
	pi.events.on("session:busy", q => { if (!queryingBusy && node && !treeIdle(node.rootId)) (q as { busy: boolean }).busy = true; });

	const requireNode = (current: ExtensionContext): AgentNode => {
		if (!node) throw new Error("pi-agents is not initialized");
		ctx = current; node.agents.setContext(current); return node;
	};

	pi.registerFlag(PROGRAM_ONLY_FLAG, { type: "boolean", description: "Present tools as with codemode.mode \"only\": scripts reach them through program" });
	const mainAgent = registerMainAgent(pi, settings.messageUser);

	pi.on("session_start", (_e, current) => {
		applyProgramOnlyFlag(pi); warnedBoth = false; ctx = current;
		const id = current.sessionManager.getSessionId(), meta = treeMetadata(current), rootId = meta?.rootId ?? id;
		const self = { id, rootId, scopeId: meta?.scopeId ?? rootId, ownerId: meta?.ownerId, name: () => pi.getSessionName() };
		const agents = new Agents(pi, self, current, agentDir, settings, settings.extensions);
		agents.restore(current);
		const queue = showQueue(current, () => agentSession(current.sessionManager), () => reports.map(r => r.text));
		const created: AgentNode = {
			...self, agents,
			cwd: () => ctx.cwd, busy: () => !ctx.isIdle(),
			extensionsBusy: () => { const q = { busy: false }; queryingBusy = true; try { pi.events.emit("session:busy", q); } finally { queryingBusy = false; } return q.busy; },
			stopAwaited: (ids: string[]) => { pi.events.emit("session:stop-awaited", { ids }); },
			extensionsAwaited: () => { const q = { busy: false, awaitedJobs: [] as string[] }; queryingBusy = true; try { pi.events.emit("session:busy", q); } finally { queryingBusy = false; } return q.awaitedJobs; },
			sessionFile: () => ctx.sessionManager.getSessionFile(),
			conversation: () => ({ entries: ctx.sessionManager.getEntries(), branch: ctx.sessionManager.getBranch() }),
			model: () => ctx.model && modelLabel(ctx.model.provider, ctx.model.id, ctx.model.reasoning ? pi.getThinkingLevel() : undefined),
			heldReports: () => reports.length > 0,
			reportsStopped: () => { reportsAsWrites = true; },
			receive: (text, delivery, messageId, from, notice) => {
				const as = created.stopped ? "write" : delivery;
				// A report that would queue behind a running turn waits for the next point the root takes steers, with the others
				// that arrive meanwhile: one message, not one model request each. The user's own messages are not reports.
				// Once some wait, later ones join them, also after a stop, so that they keep their order.
				if (notice && messageId === undefined && from === undefined && (reports.length || reportsAsWrites || (as === "steer" && agentSession(current.sessionManager)?.isStreaming))) { reports.push({ text, notice }); queue.update(); return; }
				const note = as === "write" ? "" : mainAgent.wakeNote(ctx);
				pi.sendMessage(customMessage(text + note, as, { messageId, sender: from, notice, notes: note ? [note.trim()] : undefined }), as === "write" ? { deliverAs: "steer" } : { deliverAs: as, triggerTurn: true });
				queue.update();
			},
		};
		reports = []; reportsAsWrites = false;
		deliverReports = (ending = false) => {
			if (!reports.length) return;
			// After the root's turn was stopped they arrive as writes, as any message then does.
			const batch = reports, write = ending || reportsAsWrites || created.stopped === true, note = write ? "" : mainAgent.wakeNote(ctx); reports = [];
			const images = batch.flatMap(r => r.notice.images ?? []);
			const notice: Notice = { results: batch.flatMap(r => r.notice.results), ...(images.length && { images }) };
			const message = customMessage(batch.map(r => r.text).join("\n\n") + note, write ? "write" : "steer", { notice, notes: note ? [note.trim()] : undefined });
			// A Session that ends takes no more messages, even queued ones: they go into its history directly.
			const session = ending ? agentSession(current.sessionManager) : undefined;
			if (session) session.sessionManager.appendCustomMessageEntry(message.customType, message.content, message.display, message.details);
			// A write goes straight into the history, not into a queue a stopped run may never take.
			else pi.sendMessage(message, write ? { triggerTurn: false } : { deliverAs: "steer", triggerTurn: true });
			queue.update();
		};
		node = created; nodes.set(id, node); agents.reportOffline();
		programs = new Programs(rootId, {
			appendEntry: (t, d) => pi.appendEntry(t, d),
			notify: (t, n) => agents.notify(t, n),
			write: (t, n) => pi.sendMessage(customMessage(t, "write", { notice: n }), { deliverAs: "steer" }),
			changed: () => panel.update(),
		});
		created.programs = programs; programs.restore(current); panel.start(current);
	});

	pi.on("input", () => { if (node) node.stopped = false; });
	// Pi takes steers after each turn; one left after the last wakes the root again.
	pi.on("turn_end", () => deliverReports());
	pi.on("agent_settled", () => { deliverReports(); reportsAsWrites = false; });
	// Any still waiting when the Session ends stay in it, as writes.
	pi.on("session_shutdown", () => deliverReports(true));
	pi.on("before_agent_start", (ev, current) => {
		notePromptSections(current, ev.systemPromptOptions.sections);
		const active = pi.getActiveTools();
		if (warnedBoth || !active.includes(PROGRAM_TOOL_NAME) || !active.includes(CODEMODE_TOOL_NAME)) return;
		warnedBoth = true;
		current.ui.notify("Both `program` and `codemode` are active and do a similar job; remove `codemode` from `defaultTools` or `--tools` to avoid declaring the script API twice.", "warning");
	});
	pi.on("session_before_compact", ev => addProgramFiles(ev.branchEntries as never, ev.preparation.firstKeptEntryId, ev.preparation.fileOps));
	pi.on("session_shutdown", async ev => {
		const closing = node;
		if (!closing) return;
		if (ev.reason === "quit" && closing.ownerId === undefined) {
			setTimeout(() => { console.error("[pi-agents] Cleanup did not finish within 30s; killing the process."); process.kill(process.pid, "SIGKILL"); }, 30_000).unref();
		}
		panel.stop(); node = undefined;
		const stopping = programs; programs = undefined;
		try { throwSettled(await Promise.allSettled([stopping?.shutdown(), programTools.shutdown(), closing.agents.shutdown()])); }
		finally { if (nodes.get(closing.id) === closing) nodes.delete(closing.id); }
	});

	registerAgentTool(pi, { limits: settings, roots, requireNode });
	const programTools = registerProgramTools(pi, { agentDir, settings, piCodemode, requireNode });
	pi.registerMessageRenderer(MESSAGE_TYPE, renderAgentMessage);
	pi.registerCommand("tasks", {
		description: "Watch an Agent or Program (/tasks panel toggles the panel)",
		handler: async (args, current) => {
			if (args.trim() === "panel") return panel.toggle();
			if (args.trim()) return current.ui.notify("Usage: /tasks [panel]", "error");
			browsing = true;
			try { await openTaskViewer(current, requireNode(current), pi.getSettings().editorPaddingX ?? 0); } finally { browsing = false; }
		},
	});
}
