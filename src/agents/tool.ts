import { defineTool, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { missingFields, rejectFields } from "../../core/fields.ts";
import { boundText } from "../output.ts";
import { renderTextResult, renderToolCall, startDuration, type DurationState } from "../render-call.ts";
import { agentSession, steerQueued } from "../roots/rpc-patches.ts";
import type { RootRuntime } from "../roots/runtime.ts";
import { THINKING_LEVELS, type Limits } from "./agents.ts";
import { readConversation, storedConversation } from "./read.ts";
import { deliver, label, modelLabel, nodes, rememberRoots, resolveIn, treeEntries, type AgentNode, type Entry } from "./registry.ts";
import { listLine, savedModel, searchEntries } from "./search.ts";
import { waitText } from "./wait.ts";

/** The parameters each action does not take. */
const REJECTED = {
	spawn: ["target", "deliverAs", "timeout", "query", "state", "limit", "offset", "entryId"],
	send: ["name", "cwd", "context", "model", "thinkingLevel", "timeout", "query", "state", "limit", "offset", "disown", "entryId"],
	wait: ["name", "message", "cwd", "context", "model", "thinkingLevel", "deliverAs", "query", "state", "limit", "offset", "disown", "entryId"],
	list: ["name", "message", "cwd", "context", "model", "thinkingLevel", "target", "deliverAs", "timeout", "disown", "entryId"],
	read: ["name", "message", "cwd", "context", "model", "thinkingLevel", "deliverAs", "timeout", "query", "state", "disown"],
	interrupt: ["name", "message", "cwd", "context", "model", "thinkingLevel", "deliverAs", "timeout", "query", "state", "limit", "offset", "disown", "entryId"],
};

export function registerAgentTool(
	pi: ExtensionAPI,
	{ limits, roots, requireNode }: { limits: Limits; roots: RootRuntime; requireNode: (current: ExtensionContext) => AgentNode },
): void {
	const visible = async (self: AgentNode, signal?: AbortSignal): Promise<Entry[]> => {
		const tree = treeEntries(self.scopeId);
		if (self.ownerId !== undefined) return tree;
		const treeIds = new Set(tree.map(e => e.id));
		const others = (await roots.roots(signal)).filter(r => !treeIds.has(r.id)).map(r => ({ ...r, remote: !nodes.has(r.id) }));
		rememberRoots(others.map(r => r.id));
		return [...tree, ...others];
	};
	const { maxConcurrent, maxOutstanding } = limits;
	const slotsBusy = `all ${maxConcurrent} slots are busy`, turnBusy = "its current turn is in progress";
	const sending = new WeakMap<AgentNode, Set<Promise<unknown>>>();

	const tool = defineTool({
		name: "agent",
		label: "Agent",
		renderCall: (args, theme, context) => {
			startDuration(context.state as DurationState, args.action === "wait", context.executionStarted);
			return renderToolCall("agent", args, theme, context.lastComponent);
		},
		renderResult: (result, options, theme, context) => renderTextResult(result, options, theme, context),
		description: `Create, message, and coordinate Agents. \`spawn\` creates an Agent and sends its first input; \`send\` sends an input or a write to a visible Agent; \`wait\` waits for owned Agents to finish; \`list\` finds visible Agents; \`read\` reads a visible Agent's conversation; \`interrupt\` stops an owned Agent's current turn and queued inputs while keeping it available. An Agent is owned by its spawner unless spawned with \`disown\`. When an owned Agent finishes an input, its owner receives a notification with the result; the Agent goes offline when its owner does. A disowned Agent is an independent root Agent that replies to its spawner with \`send\`. Owned Agents under the same root share ${maxConcurrent} execution slots and a limit of ${maxOutstanding} inputs that have not ended. Inputs that start a new turn queue when all slots are busy; new inputs are rejected at the input limit.`,
		promptSnippet: "Create, message, and coordinate Agents",
		promptGuidelines: [
			"Use `agent(action='spawn', name=..., message=...)` for concrete, bounded work with a clear expected result.",
			"Keep each `agent` `spawn` message self-contained; use `context='fork'` only when the Agent needs the caller's conversation.",
			"For independent work, use `agent` to start the Agents in parallel, each with a non-overlapping responsibility.",
			"Use `agent(action='wait', ...)` only when your next step or answer depends on Agent results. Use one longer wait instead of repeated short polling.",
		],
		parameters: Type.Object({
			action: StringEnum(["spawn", "send", "wait", "list", "read", "interrupt"] as const, { description: "Operation and applicable parameters: `spawn(name, message, cwd?, context?, model?, thinkingLevel?, disown?)`, `send(target, message, deliverAs?)`, `wait(target?, timeout?)`, `list(query?, state?, limit?, offset?)`, `read(target, limit?, offset?, entryId?)`, or `interrupt(target)`." }),
			name: Type.Optional(Type.String({ description: "Name of the new Agent for `spawn`; unique among the caller's Agents." })),
			message: Type.Optional(Type.String({ description: "Non-empty text for `spawn` or `send`." })),
			cwd: Type.Optional(Type.String({ description: "Working directory for `spawn` (default: the caller's current working directory)." })),
			context: Type.Optional(StringEnum(["fresh", "fork"] as const, { description: "Context for `spawn` (default: fresh). `fresh` starts without the caller's conversation; `fork` snapshots it." })),
			model: Type.Optional(Type.String({ description: "Model for `spawn` as provider/modelId (default: the caller's model)." })),
			thinkingLevel: Type.Optional(StringEnum(THINKING_LEVELS, { description: "Thinking level for `spawn`: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max` (default: the caller's level)." })),
			disown: Type.Optional(Type.Boolean({ description: "For `spawn`, start a root Agent the caller does not own (default: false)." })),
			target: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())], { description: "Agent ID, name, or unique ID prefix for `send`, `wait`, `read`, or `interrupt`. `wait` and `send` with `deliverAs='write'` also accept an array. When omitted for `wait`, selects all owned Agents with pending inputs." })),
			deliverAs: Type.Optional(StringEnum(["followUp", "steer", "write"] as const, { description: "Delivery for `send` (default: followUp). `followUp`, for a new task: after the recipient's current turn ends, as a turn of its own. `steer`, to correct or add to its current work: after its current tool calls, before the next model call. `write`, for notes it need not act on: like `steer`, but does not wake an idle recipient and has no result." })),
			timeout: Type.Optional(Type.Number({ minimum: 10, maximum: 3600, description: "Maximum seconds for `wait` (default: 300, min: 10, max: 3600). Timeout does not interrupt Agents." })),
			query: Type.Optional(Type.String({ description: "Search query for `list`, matching ID, name, cwd, summaries, and user messages. Case-insensitive; spaces mean AND; `|` means OR." })),
			state: Type.Optional(StringEnum(["running", "waiting", "queued", "idle"] as const, { description: "State for `list`: `running` (processing an input), `waiting` (turn ended; resumes when its background work returns), `queued` (input awaiting a slot), or `idle` (nothing pending)." })),
			limit: Type.Optional(Type.Integer({ minimum: 1, description: "Maximum Agents returned by `list` or entries by `read` (default: 20, max: 200), or lines to read for `read` with `entryId` (default: all lines)." })),
			offset: Type.Optional(Type.Integer({ minimum: 0, description: "Number of Agents to skip for `list` or of the latest entries for `read` (default: 0), or the line to start from for `read` with `entryId` (1-indexed, default: 1)." })),
			entryId: Type.Optional(Type.String({ description: "Entry ID for `read`, to read that entry in full." })),
		}),
		async execute(_toolCallId, params, signal, onUpdate, current) {
			const self = requireNode(current), agents = self.agents, caller = { id: self.id, name: self.name() };
			const targets = params.target === undefined ? undefined : Array.isArray(params.target) ? params.target : [params.target];
			switch (params.action) {
				case "spawn": {
					rejectFields(params, "spawn", REJECTED);
					if (!params.name?.trim() || !params.message?.trim()) throw missingFields("spawn", { name: params.name?.trim(), message: params.message?.trim() });
					if (params.disown) {
						if (params.context === "fork") throw new Error("Only an owned Agent can fork the caller's context.");
						if (self.ownerId !== undefined) throw new Error("Only a root Agent can disown an Agent.");
						const root = agents.disown({ name: params.name, cwd: params.cwd, model: params.model, thinkingLevel: params.thinkingLevel });
						await roots.send({ id: root.id, label: root.name }, "followUp", params.message, signal);
						// Roots listed now, as one spawned since the last list may share the new root's time prefix; the message went,
						// so a failed list only leaves the known ones.
						const ids = await visible(self, signal).then(entries => entries.map(e => e.id), () => agents.ids());
						return { content: [{ type: "text", text: `Agent ${label(root, ids)} started.` }], details: { id: root.id, name: root.name, queued: false } };
					}
					const { record, queued } = agents.spawn({ name: params.name, message: params.message, cwd: params.cwd, context: params.context, model: params.model, thinkingLevel: params.thinkingLevel });
					return { content: [{ type: "text", text: `Agent ${label(record, agents.ids())} ${queued ? `queued: ${slotsBusy}` : "started"}.` }], details: { id: record.id, name: record.name, queued } };
				}
				case "send": {
					rejectFields(params, "send", REJECTED);
					const delivery = params.deliverAs ?? "followUp";
					if (!targets?.length || !params.message?.trim()) throw missingFields("send", { target: targets?.length, message: params.message?.trim() });
					if (targets.length > 1 && delivery !== "write") throw new Error("Only a write can go to several Agents.");
					const tree = treeEntries(self.scopeId);
					const cands = targets.every(t => tree.some(e => e.id === t)) ? tree : await visible(self, signal);
					const entries = targets.map(t => resolveIn(cands, t));
					if (entries.some(e => e.id === self.id)) throw new Error("An Agent cannot send to itself.");
					const body = params.message;
					const send = (e: Entry) => !e.remote ? deliver(caller, e, delivery, body) : roots.send({ id: e.id, label: label(e, agents.ids()) }, delivery, body, signal);
					if (delivery === "write") {
						for (const e of entries) await send(e);
						return { content: [{ type: "text", text: `Write accepted by ${entries.map(e => label(e, agents.ids())).join(", ")}.` }], details: { ids: entries.map(e => e.id) } };
					}
					const e = entries[0]!, { queued } = await send(e);
					return { content: [{ type: "text", text: `Input accepted by ${label(e, agents.ids())}${queued ? `, queued: ${e.remote ? turnBusy : slotsBusy}` : ""}.` }], details: { id: e.id, queued } };
				}
				case "wait": {
					rejectFields(params, "wait", REJECTED);
					const selected = targets?.map(t => agents.ownedTarget(t));
					onUpdate?.({ content: [], details: undefined });
					const session = agentSession(current.sessionManager);
					const { end, pending } = await agents.wait(selected, params.timeout ?? 300, signal, () => steerQueued(session?.agent) || self.heldReports?.() === true);
					const ids = agents.ids();
					return {
						content: [{ type: "text", text: waitText(end, "Agents", `Still running: ${pending.map(a => label(a, ids)).join(", ")}`) }],
						details: { pending: pending.map(({ id, name }) => ({ id, name })), ...(end === "timedOut" && { timedOut: true }), ...(end === "interrupted" && { interrupted: true }) },
					};
				}
				case "list": {
					rejectFields(params, "list", REJECTED);
					const offset = params.offset ?? 0, limit = params.limit ?? 20;
					if (limit > 200) throw new Error("`limit` must not exceed 200.");
					const all = await visible(self, signal);
					const items = searchEntries(all.filter(e => e.id !== self.id && (!params.state || e.state === params.state)), params.query);
					const page = items.slice(offset, offset + limit);
					const list = page.map(({ entry: { id, name, ownerId, state } }) => ({ id, name, ownerId, state }));
					if (!page.length) return { content: [{ type: "text", text: "No matching Agents." }], details: { total: items.length, agents: list } };
					const allIds = all.map(e => e.id);
					const modelOf = (e: Entry) => {
						const live = nodes.get(e.id)?.model?.() ?? e.model;
						if (live) return live;
						const s = savedModel(e.sessionFile);
						return s && modelLabel(s.provider, s.modelId, current.modelRegistry.find(s.provider, s.modelId)?.reasoning ? s.thinkingLevel : undefined);
					};
					const lines = page.map(it => listLine(it, allIds, modelOf(it.entry)));
					const rem = items.length - offset - page.length;
					if (rem > 0) lines.push(`[${rem} more results. Use offset=${offset + page.length} to continue.]`);
					const text = boundText(lines.join("\n"), "pi-agents-list");
					return { content: [{ type: "text", text: text.text }], details: { total: items.length, agents: list, ...text.details } };
				}
				case "read": {
					rejectFields(params, "read", REJECTED);
					if (!targets?.length) throw new Error("`target` is required for `read`.");
					if (targets.length > 1) throw new Error("`target` must name one Agent for `read`.");
					if (params.entryId === undefined && (params.limit ?? 0) > 200) throw new Error("`limit` must not exceed 200.");
					const all = await visible(self, signal), entry = resolveIn(all, targets[0]!), who = label(entry, all.map(e => e.id));
					const conv = nodes.get(entry.id)?.conversation?.() ?? storedConversation(entry.sessionFile);
					if (!conv) throw new Error(`${who} has no stored conversation.`);
					return readConversation({ id: entry.id, label: who, state: entry.state }, conv, { limit: params.limit, offset: params.offset, entryId: params.entryId });
				}
				case "interrupt": {
					rejectFields(params, "interrupt", REJECTED);
					if (!targets?.length) throw new Error("`target` is required for `interrupt`.");
					if (targets.length > 1) throw new Error("`target` must name one Agent for `interrupt`.");
					const agent = agents.ownedTarget(targets[0]!), interrupted = await agents.abort(agent, { silent: true });
					return { content: [{ type: "text", text: `Agent ${label(agent.record, agents.ids())} ${interrupted ? "interrupted" : "has no turn or queued inputs"}.` }], details: { id: agent.record.id, interrupted } };
				}
			}
		},
	});
	const origExecute = tool.execute;
	pi.registerTool({
		...tool,
		async execute(id, params: any, signal, onUpdate, current) {
			const self = requireNode(current), sends = sending.get(self) ?? (sending.set(self, new Set()), sending.get(self)!);
			if (params.action === "wait") await Promise.allSettled([...sends]);
			const run = origExecute.call(tool, id, params, signal, onUpdate, current);
			if (params.action === "send") { sends.add(run); run.finally(() => sends.delete(run)).catch(() => {}); }
			return run;
		},
	});
}
