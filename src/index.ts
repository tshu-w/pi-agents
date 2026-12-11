import {
	AgentSession,
	AgentSessionRuntime,
	ExtensionRunner,
	getAgentDir,
	parseSessionEntries,
	SessionManager,
	VERSION,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { Agents, notePromptSections, type Limits } from "./agents/agents.ts";
import {
	customMessage,
	liveWork,
	MESSAGE_TYPE,
	messageText,
	modelLabel,
	rememberRoots,
	sender,
	visibleIds,
	nodes,
	receivedMessageIds,
	treeIdle,
	treeMetadata,
	type AgentNode,
} from "./agents/registry.ts";
import { registerAgentTool } from "./agents/tool.ts";
import { hostExtension } from "./host/extension.ts";
import { CODEMODE_TOOL_NAME, loadPiCodemode } from "./programs/codemode.ts";
import { PROGRAM_TOOL_NAME } from "./programs/execute.ts";
import { installProgramPatches } from "./programs/pi-patches.ts";
import { applyProgramOnlyFlag, PROGRAM_ONLY_FLAG } from "./programs/loadout.ts";
import { addProgramFiles, Programs } from "./programs/programs.ts";
import { registerProgramTools } from "./programs/tool.ts";
import { installGuard } from "./roots/guard.mjs";
import lockExtension from "./roots/lock-extension.mjs";
import { statePaths } from "./roots/paths.mjs";
import { createReporter } from "./roots/report.ts";
import { installQueuePatches } from "./roots/queue.ts";
import { agentSession, installRpcPatches } from "./roots/rpc-patches.ts";
import { createRootRuntime } from "./roots/runtime.ts";
import { registerMainAgent } from "./main-agent.ts";
import { renderAgentMessage } from "./ui/message.ts";
import { createPanel } from "./ui/panel.ts";
import { showQueue } from "./ui/queue.ts";
import { openTaskViewer } from "./ui/viewer.ts";

const DEFAULT_LIMITS: Limits = { maxConcurrent: 3, maxOutstanding: 8 };

interface Settings extends Limits {
	extensions: string[];
	/** Whether a main Agent speaks to the user through `message_user` alone. */
	messageUser: boolean;
}

export function readSettings(agentDir: string): Settings {
	let section: Record<string, unknown> = {};
	try {
		const document = JSON.parse(readFileSync(path.join(agentDir, "settings.json"), "utf8")) as Record<string, unknown>;
		const value = document["pi-agents"];
		if (value && typeof value === "object") section = value as Record<string, unknown>;
	} catch {}
	const settings: Settings = { ...DEFAULT_LIMITS, extensions: [], messageUser: false };
	const { maxConcurrent = DEFAULT_LIMITS.maxConcurrent, maxOutstanding = DEFAULT_LIMITS.maxOutstanding, extensions = [], messageUser = false } = section;
	const positive = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 1;
	if (positive(maxConcurrent) && positive(maxOutstanding) && maxConcurrent <= maxOutstanding) {
		settings.maxConcurrent = maxConcurrent;
		settings.maxOutstanding = maxOutstanding;
	} else {
		console.warn(`[pi-agents] invalid maxConcurrent/maxOutstanding ${JSON.stringify({ maxConcurrent, maxOutstanding })}; using ${DEFAULT_LIMITS.maxConcurrent}/${DEFAULT_LIMITS.maxOutstanding}`);
	}
	if (Array.isArray(extensions) && extensions.every((entry) => typeof entry === "string")) {
		settings.extensions = [...new Set(extensions.map((entry) => path.resolve(agentDir, entry)))];
	} else {
		console.warn("[pi-agents] invalid extensions; expected an array of paths");
	}
	if (typeof messageUser === "boolean") settings.messageUser = messageUser;
	else console.warn("[pi-agents] invalid messageUser; expected true or false");
	return settings;
}

const MIN_PI_VERSION = "1.2.0";
const EXIT_GRACE_MS = 30_000;

function olderThan(version: string, minimum: string): boolean {
	const a = version.split(/[.-]/).map((part) => Number.parseInt(part, 10) || 0);
	const b = minimum.split(".").map(Number);
	for (let i = 0; i < b.length; i++) if (a[i] !== b[i]) return (a[i] ?? 0) < b[i];
	return false;
}

export default async function (pi: ExtensionAPI): Promise<void> {
	if (olderThan(VERSION, MIN_PI_VERSION)) throw new Error(`pi-agents requires Pi ${MIN_PI_VERSION} or later, found ${VERSION}`);
	const agentDir = getAgentDir();
	const settings = readSettings(agentDir);
	const piCodemode = await loadPiCodemode();
	let node: AgentNode | undefined;
	let programs: Programs | undefined;
	let ctx!: ExtensionContext;
	let queryingBusy = false;
	const panel = createPanel(() => node);

	installGuard({ SessionManager, AgentSession, AgentSessionRuntime, parseSessionEntries, stateDir: statePaths().locks });
	installProgramPatches(AgentSession, ExtensionRunner, piCodemode.codemodeSchema);
	installQueuePatches(AgentSession);
	const roots = createRootRuntime(pi, {
		receive: async (message) => {
			const delivery = message.deliverAs ?? "followUp";
			if (message.user) return pi.sendUserMessage(message.body, { deliverAs: delivery === "steer" ? "steer" : "followUp" });
			rememberRoots((await roots.roots()).map((root) => root.id));
			if (!node) return;
			const ids = visibleIds(node.scopeId, true);
			const queued = delivery === "followUp" && !node.stopped && node.busy();
			node.receive(messageText(message.sender!, false, delivery, message.body, ids), delivery, message.id, sender(message.sender!, ids));
			return queued;
		},
		treeIdle: () => node === undefined || treeIdle(node.rootId),
		receivedIds: receivedMessageIds,
	});
	lockExtension(pi, { start: (current: ExtensionContext) => roots.start(current), stop: () => roots.stop(), runner: ExtensionRunner });
	const idle = () => node === undefined || treeIdle(node.rootId);
	const host = hostExtension(pi, { treeIdle: idle, rpcClients: () => roots.rpcClients() });
	installRpcPatches(AgentSession, ExtensionRunner);
	let browsing = false;
	createReporter(pi, { treeIdle: idle, liveWork: () => node ? liveWork(node) : 0, browsing: () => browsing, host });
	// Event bus handlers run synchronously, so an extension that emits a query object reads the answer right after emit.
	pi.events.on("session:busy", (query) => {
		if (!queryingBusy && node && !treeIdle(node.rootId)) (query as { busy: boolean }).busy = true;
	});

	const requireNode = (current: ExtensionContext): AgentNode => {
		if (!node) throw new Error("pi-agents is not initialized");
		ctx = current;
		node.agents.setContext(current);
		return node;
	};

	pi.registerFlag(PROGRAM_ONLY_FLAG, { type: "boolean", description: "Present tools as with codemode.mode \"only\": scripts reach them through program" });
	const mainAgent = registerMainAgent(pi, settings.messageUser);

	let warnedBothScriptTools = false;
	pi.on("session_start", (_event, current) => {
		applyProgramOnlyFlag(pi);
		warnedBothScriptTools = false;
		ctx = current;
		const id = current.sessionManager.getSessionId();
		const metadata = treeMetadata(current);
		const rootId = metadata?.rootId ?? id;
		const self = { id, rootId, scopeId: metadata?.scopeId ?? rootId, ownerId: metadata?.ownerId, name: () => pi.getSessionName() };
		const agents = new Agents(pi, self, current, agentDir, settings, settings.extensions);
		agents.restore(current);
		const manager = current.sessionManager;
		const queue = showQueue(current, () => agentSession(manager));
		const created: AgentNode = {
			...self,
			agents,
			cwd: () => ctx.cwd,
			busy: () => !ctx.isIdle(),
			extensionsBusy: () => {
				const query = { busy: false };
				queryingBusy = true;
				try { pi.events.emit("session:busy", query); }
				finally { queryingBusy = false; }
				return query.busy;
			},
			sessionFile: () => ctx.sessionManager.getSessionFile(),
			conversation: () => ({ entries: ctx.sessionManager.getEntries(), branch: ctx.sessionManager.getBranch() }),
			model: () => {
				const model = ctx.model;
				return model && modelLabel(model.provider, model.id, model.reasoning ? pi.getThinkingLevel() : undefined);
			},
			receive: (text, delivery, messageId, from, notice) => {
				const as = created.stopped ? "write" : delivery;
				// An input that wakes the main Agent says when the user last wrote.
				const note = as === "write" ? "" : mainAgent.wakeNote(ctx);
				pi.sendMessage(customMessage(text + note, as, { messageId, sender: from, notice, notes: note ? [note.trim()] : undefined }), as === "write"
					? { deliverAs: "steer" }
					: { deliverAs: as, triggerTurn: true });
				queue.update();
			},
		};
		node = created;
		nodes.set(id, node);
		agents.reportOffline();
		programs = new Programs(rootId, {
			appendEntry: (customType, data) => pi.appendEntry(customType, data),
			notify: (text, notice) => agents.notify(text, notice),
			write: (text, notice) => pi.sendMessage(customMessage(text, "write", { notice }), { deliverAs: "steer" }),
			changed: () => panel.update(),
		});
		created.programs = programs;
		programs.restore(current);
		panel.start(current);
	});

	pi.on("input", () => {
		if (node) node.stopped = false;
	});

	pi.on("before_agent_start", (event, current) => {
		notePromptSections(current, event.systemPromptOptions.sections);
		const active = pi.getActiveTools();
		if (warnedBothScriptTools || !active.includes(PROGRAM_TOOL_NAME) || !active.includes(CODEMODE_TOOL_NAME)) return;
		warnedBothScriptTools = true;
		current.ui.notify("Both `program` and `codemode` are active and do a similar job; disable `codemode` to avoid declaring the script API twice.", "warning");
	});

	pi.on("session_before_compact", (event) => {
		addProgramFiles(event.branchEntries as never, event.preparation.firstKeptEntryId, event.preparation.fileOps);
	});

	pi.on("session_shutdown", async (event) => {
		const closing = node;
		if (!closing) return;
		if (event.reason === "quit" && closing.ownerId === undefined) {
			setTimeout(() => {
				console.error(`[pi-agents] Cleanup did not finish within ${EXIT_GRACE_MS / 1000}s; killing the process.`);
				process.kill(process.pid, "SIGKILL");
			}, EXIT_GRACE_MS).unref();
		}
		panel.stop();
		node = undefined;
		const stopping = programs;
		programs = undefined;
		try {
			const results = await Promise.allSettled([stopping?.shutdown(), programTools.shutdown(), closing.agents.shutdown()]);
			const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
			if (errors.length > 0) throw new Error(errors.map((error) => error instanceof Error ? error.message : String(error)).join("\n"));
		} finally {
			if (nodes.get(closing.id) === closing) nodes.delete(closing.id);
		}
	});

	registerAgentTool(pi, { limits: settings, roots, requireNode });
	const programTools = registerProgramTools(pi, { agentDir, settings, piCodemode, requireNode });
	pi.registerMessageRenderer(MESSAGE_TYPE, renderAgentMessage);

	pi.registerCommand("tasks", {
		description: "Watch an Agent or Program; `/tasks panel` toggles the panel",
		handler: async (args, current) => {
			if (args.trim() === "panel") return panel.toggle();
			if (args.trim()) {
				current.ui.notify("Usage: /tasks [panel]", "error");
				return;
			}
			const self = requireNode(current);
			browsing = true;
			try {
				await openTaskViewer(current, self, pi.getSettings().editorPaddingX ?? 0);
			} finally {
				browsing = false;
			}
		},
	});
}
