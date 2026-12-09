import { defineTool, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { boundText } from "../output.ts";
import { rejectFields } from "../params.ts";
import { renderTextResult, renderToolCall, startDuration, type DurationState } from "../render-call.ts";
import { agentSession } from "../roots/rpc-patches.ts";
import type { RootRuntime } from "../roots/runtime.ts";
import { steerQueued, THINKING_LEVELS, type Limits } from "./agents.ts";
import { waitText } from "./wait.ts";
import { readConversation, storedConversation } from "./read.ts";
import {
	deliver,
	label,
	modelLabel,
	nodes,
	rememberRoots,
	resolveIn,
	treeEntries,
	type AgentNode,
	type Entry,
} from "./registry.ts";
import { listLine, savedModel, searchEntries } from "./search.ts";

export function registerAgentTool(
	pi: ExtensionAPI,
	{ limits, roots, requireNode }: { limits: Limits; roots: RootRuntime; requireNode: (current: ExtensionContext) => AgentNode },
): void {
	const visible = async (self: AgentNode, signal?: AbortSignal): Promise<Entry[]> => {
		const tree = treeEntries(self.scopeId);
		if (self.ownerId !== undefined) return tree;
		const others = (await roots.roots(signal))
			.filter((root) => !tree.some((entry) => entry.id === root.id))
			.map((root) => ({ ...root, remote: !nodes.has(root.id) }));
		rememberRoots(others.map((root) => root.id));
		return [...tree, ...others];
	};

	const { maxConcurrent, maxOutstanding } = limits;
	const slotsBusy = `all ${maxConcurrent} slots are busy`;
	const turnBusy = "its current turn is in progress";

	pi.registerTool(waitingForSends(requireNode, defineTool({
		name: "agent",
		label: "Agent",
		renderCall: (args, theme, context) => {
			startDuration(context.state as DurationState, args.action === "wait", context.executionStarted);
			return renderToolCall("agent", args, theme, context.lastComponent);
		},
		renderResult: (result, options, theme, context) => renderTextResult(result, options, theme, context),
		description: `Create, message, and coordinate Agents. \`spawn\` creates an Agent and sends its first input; \`send\` sends an input or a write to a visible Agent; \`wait\` waits for owned Agents to finish; \`list\` finds visible Agents; \`read\` reads a visible Agent's conversation; \`interrupt\` stops an owned Agent's current turn and queued inputs while keeping it available. An Agent is owned by its spawner unless spawned with \`disown\`. When an owned Agent finishes an input, its owner receives a notification with the result; the Agent goes offline when its owner does. A disowned Agent is an independent root Agent that replies to its spawner with \`send\`. Owned Agents under the same root share \`${maxConcurrent}\` execution slots and a limit of \`${maxOutstanding}\` inputs that have not ended. Inputs that start a new turn queue when all slots are busy; new inputs are rejected at the input limit.`,
		promptSnippet: "Create, message, and coordinate Agents",
		parameters: Type.Object({
			action: StringEnum(["spawn", "send", "wait", "list", "read", "interrupt"] as const, { description: "Operation and applicable parameters: `spawn(name, message, cwd?, context?, model?, thinkingLevel?, disown?)`, `send(target, message, deliverAs?)`, `wait(target?, timeout?)`, `list(query?, state?, limit?, offset?)`, `read(target, limit?, offset?, entryId?)`, or `interrupt(target)`." }),
			name: Type.Optional(Type.String({ description: "Name of the new Agent for `spawn`; unique among the caller's Agents." })),
			message: Type.Optional(Type.String({ description: "Non-empty text for `spawn` or `send`." })),
			cwd: Type.Optional(Type.String({ description: "Working directory for `spawn` (default: the caller's current working directory)." })),
			context: Type.Optional(StringEnum(["fresh", "fork"] as const, { description: "Context for `spawn` (default: fresh). fresh starts without the caller's conversation; fork snapshots it." })),
			model: Type.Optional(Type.String({ description: "Model for `spawn` as provider/modelId (default: the caller's model)." })),
			thinkingLevel: Type.Optional(StringEnum(THINKING_LEVELS, { description: "Thinking level for `spawn`: off, minimal, low, medium, high, xhigh, or max (default: the caller's level)." })),
			disown: Type.Optional(Type.Boolean({ description: "For `spawn`, start a root Agent the caller does not own (default: false)." })),
			target: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())], { description: "Agent ID, name, or unique ID prefix for `send`, `wait`, `read`, or `interrupt`. `wait` and `send` with `deliverAs='write'` also accept an array. When omitted for `wait`, selects all owned Agents with pending inputs." })),
			deliverAs: Type.Optional(StringEnum(["followUp", "steer", "write"] as const, { description: "Delivery for `send` (default: followUp). followUp waits until the recipient's current turn ends; steer delivers after its current tool calls, before the next model call; write delivers like steer but does not wake an idle recipient and has no result, for notes the recipient need not act on." })),
			timeout: Type.Optional(Type.Number({ minimum: 10, maximum: 3600, description: "Maximum seconds for `wait` (default: 300, min: 10, max: 3600). Timeout does not interrupt Agents." })),
			query: Type.Optional(Type.String({ description: "Search query for `list`, matching ID, name, cwd, summaries, and user messages. Case-insensitive; spaces mean AND; `|` means OR." })),
			state: Type.Optional(StringEnum(["running", "waiting", "queued", "idle"] as const, { description: "State for `list`: running (processing an input), waiting (turn ended; resumes when its background work returns), queued (input awaiting a slot), or idle (nothing pending)." })),
			limit: Type.Optional(Type.Integer({ minimum: 1, description: "Maximum Agents returned by `list` or entries by `read` (default: 20, max: 200), or lines to read for `read` with `entryId` (default: all lines)." })),
			offset: Type.Optional(Type.Integer({ minimum: 0, description: "Number of Agents to skip for `list` or of the latest entries for `read` (default: 0), or the line to start from for `read` with `entryId` (1-indexed, default: 1)." })),
			entryId: Type.Optional(Type.String({ description: "Entry ID for `read`, to read that entry in full." })),
		}),
		async execute(_toolCallId, params, signal, onUpdate, current) {
			const self = requireNode(current);
			const agents = self.agents;
			const caller = { id: self.id, name: self.name() };
			const ids = () => agents.ids();
			const targets = params.target === undefined ? undefined : Array.isArray(params.target) ? params.target : [params.target];
			switch (params.action) {
				case "spawn": {
					rejectFields(params, "spawn", ["target", "deliverAs", "timeout", "query", "state", "limit", "offset", "entryId"]);
					if (!params.name?.trim() || !params.message?.trim()) throw new Error("spawn requires name and message");
					if (params.disown) {
						if (params.context === "fork") throw new Error("Only an owned Agent can fork the caller's context.");
						if (self.ownerId !== undefined) throw new Error("Only a root Agent can disown an Agent.");
						const root = agents.disown({ name: params.name, cwd: params.cwd, model: params.model, thinkingLevel: params.thinkingLevel });
						await roots.send({ id: root.id, label: root.name }, "followUp", params.message, signal);
						return {
							content: [{ type: "text", text: `Agent ${label(root, ids())} started.` }],
							details: { id: root.id, name: root.name, queued: false },
						};
					}
					const { record, queued } = agents.spawn({
						name: params.name,
						message: params.message,
						cwd: params.cwd,
						context: params.context,
						model: params.model,
						thinkingLevel: params.thinkingLevel,
					});
					return {
						content: [{ type: "text", text: `Agent ${label(record, ids())} ${queued ? `queued: ${slotsBusy}` : "started"}.` }],
						details: { id: record.id, name: record.name, queued },
					};
				}
				case "send": {
					rejectFields(params, "send", ["name", "cwd", "context", "model", "thinkingLevel", "timeout", "query", "state", "limit", "offset", "disown", "entryId"]);
					const delivery = params.deliverAs ?? "followUp";
					if (!targets?.length || !params.message?.trim()) throw new Error("send requires target and message");
					if (targets.length > 1 && delivery !== "write") throw new Error("Only a write can go to several Agents.");
					const tree = treeEntries(self.scopeId);
					const candidates = targets.every((target) => tree.some((entry) => entry.id === target)) ? tree : await visible(self, signal);
					const entries = targets.map((target) => resolveIn(candidates, target));
					if (entries.some((entry) => entry.id === self.id)) throw new Error("An Agent cannot send to itself.");
					const body = params.message;
					const send = async (entry: Entry) => {
						if (!entry.remote) return deliver(caller, entry, delivery, body);
						return roots.send({ id: entry.id, label: label(entry, ids()) }, delivery, body, signal);
					};
					if (delivery === "write") {
						for (const entry of entries) await send(entry);
						return {
							content: [{ type: "text", text: `Write accepted by ${entries.map((entry) => label(entry, ids())).join(", ")}.` }],
							details: { ids: entries.map((entry) => entry.id) },
						};
					}
					const entry = entries[0]!;
					const { queued } = await send(entry);
					return {
						content: [{ type: "text", text: `Input accepted by ${label(entry, ids())}${queued ? `, queued: ${entry.remote ? turnBusy : slotsBusy}` : ""}.` }],
						details: { id: entry.id, queued },
					};
				}
				case "wait": {
					rejectFields(params, "wait", ["name", "message", "cwd", "context", "model", "thinkingLevel", "deliverAs", "query", "state", "limit", "offset", "disown", "entryId"]);
					const selected = targets?.map((target) => agents.ownedTarget(target));
					// An empty partial result lets the row show the elapsed time.
					onUpdate?.({ content: [], details: undefined });
					const session = agentSession(current.sessionManager);
					const { end, pending } = await agents.wait(selected, params.timeout ?? 300, signal, () => steerQueued(session?.agent));
					const text = waitText(end, "Agents", `Still running: ${pending.map((agent) => label(agent, ids())).join(", ")}`);
					return {
						content: [{ type: "text", text }],
						details: { pending: pending.map(({ id, name }) => ({ id, name })), ...(end === "timedOut" && { timedOut: true }), ...(end === "interrupted" && { interrupted: true }) },
					};
				}
				case "list": {
					rejectFields(params, "list", ["name", "message", "cwd", "context", "model", "thinkingLevel", "target", "deliverAs", "timeout", "disown", "entryId"]);
					const offset = params.offset ?? 0;
					const limit = params.limit ?? 20;
					if (limit > 200) throw new Error("`limit` must not exceed 200.");
					const all = await visible(self, signal);
					const entries = all.filter((entry) => entry.id !== self.id && (!params.state || entry.state === params.state));
					const items = searchEntries(entries, params.query);
					const page = items.slice(offset, offset + limit);
					const agents = page.map(({ entry: { id, name, ownerId, state } }) => ({ id, name, ownerId, state }));
					if (page.length === 0) return { content: [{ type: "text", text: "No matching Agents." }], details: { total: items.length, agents } };
					const modelOf = (entry: Entry): string | undefined => {
						const live = nodes.get(entry.id)?.model?.() ?? entry.model;
						if (live) return live;
						const saved = savedModel(entry.sessionFile);
						return saved && modelLabel(saved.provider, saved.modelId,
							current.modelRegistry.find(saved.provider, saved.modelId)?.reasoning ? saved.thinkingLevel : undefined);
					};
					const lines = page.map((item) => listLine(item, all.map((entry) => entry.id), modelOf(item.entry)));
					const remaining = items.length - offset - page.length;
					if (remaining > 0) lines.push(`[${remaining} more results. Use offset=${offset + page.length} to continue.]`);
					const text = boundText(lines.join("\n"), "pi-agents-list");
					return { content: [{ type: "text", text: text.text }], details: { total: items.length, agents, ...text.details } };
				}
				case "read": {
					rejectFields(params, "read", ["name", "message", "cwd", "context", "model", "thinkingLevel", "deliverAs", "timeout", "query", "state", "disown"]);
					if (targets?.length !== 1) throw new Error("read requires one target");
					// Lines of an entry have no maximum, as history view's.
					if (params.entryId === undefined && (params.limit ?? 0) > 200) throw new Error("`limit` must not exceed 200.");
					const all = await visible(self, signal);
					const entry = resolveIn(all, targets[0]!);
					const who = label(entry, all.map((each) => each.id));
					// A Session loaded in this process as it is now; otherwise its file.
					const conversation = nodes.get(entry.id)?.conversation?.() ?? storedConversation(entry.sessionFile);
					if (!conversation) throw new Error(`${who} has no stored conversation.`);
					return readConversation({ id: entry.id, label: who, state: entry.state }, conversation, { limit: params.limit, offset: params.offset, entryId: params.entryId });
				}
				case "interrupt": {
					rejectFields(params, "interrupt", ["name", "message", "cwd", "context", "model", "thinkingLevel", "deliverAs", "timeout", "query", "state", "limit", "offset", "disown", "entryId"]);
					if (targets?.length !== 1) throw new Error("interrupt requires one target");
					const agent = agents.ownedTarget(targets[0]!);
					const interrupted = await agents.abort(agent, { silent: true });
					return {
						content: [{ type: "text", text: `Agent ${label(agent.record, ids())} ${interrupted ? "interrupted" : "has no turn or queued inputs"}.` }],
						details: { id: agent.record.id, interrupted },
					};
				}
			}
		},
	})));
}

/**
 * A `wait` first waits for the sends of its Agent that are still resolving their target, as when the host runs the calls
 * of one message in parallel, so that it sees the inputs they send.
 */
function waitingForSends<T extends { execute(...args: any[]): Promise<unknown> }>(requireNode: (current: ExtensionContext) => AgentNode, definition: T): T {
	const sending = new WeakMap<AgentNode, Set<Promise<unknown>>>();
	const execute = definition.execute;
	return {
		...definition,
		async execute(...args: any[]) {
			const [, params, , , current] = args as [string, { action?: string }, unknown, unknown, ExtensionContext];
			const self = requireNode(current);
			const sends = sending.get(self) ?? new Set();
			sending.set(self, sends);
			if (params.action === "wait") await Promise.allSettled([...sends]);
			const run = execute.apply(definition, args);
			if (params.action === "send") {
				sends.add(run);
				run.finally(() => sends.delete(run)).catch(() => {});
			}
			return run;
		},
	};
}
