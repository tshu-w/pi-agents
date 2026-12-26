// The `agent` tool (pi-agents SPEC §2, §6; pd's agent-tool.ts on Roam): spawn, send, list, read, interrupt. A direct
// tool, offered in every conversation (no `scope: "main"`), so an owned Agent spawns its own.

import { posix } from "node:path";
import {
	arr,
	BACKGROUND_CONTEXT,
	bool,
	type Context,
	described,
	int,
	lit,
	num,
	obj,
	oneOf,
	opt,
	type Schema,
	type SessionId,
	str,
	union,
	unknown,
	until,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import {
	type ConversationKey,
	conversationKey,
	type InputAuthor,
	inputAuthor,
	inputDraft,
	THINKING_LEVELS,
} from "@earendil-works/pi-roam/v1/harness";
import {
	type ConversationId,
	chord,
	type EntryId,
	InboxDoc,
	LiveDoc,
	type ToolExecutionApi,
	type ToolExecutionResult,
	type Tx,
} from "@earendil-works/pi-roam/v1/worker";
import { defineTool, type KnownSettings, type OpenHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { bound, continuation, NOTICE_LIMITS } from "./bound.ts";
import { readConversation } from "./read.ts";
import { rootsOf } from "./roots.ts";
import {
	AgentsDoc,
	gateWakes,
	label,
	registering,
	Slot,
	type State,
	Steered,
	shortId,
	slotWakes,
	stateIn,
	Waited,
	type Wake,
	wakeAll,
} from "./state.ts";
import {
	Anchor,
	dropEnded,
	type InputTaskInput,
	type inputTask,
	POLL_MS,
	reconcileLater,
	type Sources,
	slotFree,
	takeSlotBack,
	wake,
} from "./tasks.ts";
import {
	ambiguousProvider,
	description,
	LIST_LIMIT,
	NO_FOLDER,
	nameTaken,
	noteBlock,
	OWNER_NOTE,
	PARAMS,
	REPLY_NOTE,
	ROOT_WRITE,
	rootFirstFailed,
	WAIT_TIMEOUT,
	type WaitEnd,
	waitText,
} from "./text.ts";
import { type Entry, history, listItems, modelLabel, readState, resolve, type Self, selfOf, visible } from "./view.ts";

export const AGENT_TOOL = "agent";

/** A result: its text for the model, its details also as what a code-mode script gets (`OUTPUT`). */
const text = (value: string, details: object): ToolExecutionResult => ({
	output: [{ type: "text", text: value }],
	details: details as never,
	structuredOutput: details as never,
});

/** An Agent as `wait` and `list` name it. */
const Named = obj({ id: str(), name: str() });
/**
 * What a code-mode script gets from `agent`: each action's details (spawn, send, a write, wait, list, read, interrupt),
 * so a script names the Agents it spawned by their `name` or `id`. A direct call's model reads its text alone.
 */
const OUTPUT = union([
	obj({ id: str(), name: str(), queued: opt(bool()) }),
	obj({ id: str(), queued: opt(bool()) }),
	obj({ ids: arr(str()) }),
	obj({ pending: arr(Named), timedOut: opt(lit(true)), interrupted: opt(lit(true)) }),
	obj({
		total: int(),
		agents: arr(obj({ id: str(), name: str(), ownerId: opt(str()), state: str() })),
		fullOutputPath: opt(str()),
	}),
	obj({ id: str(), total: int(), shown: int(), offset: int(), entries: arr(unknown()) }),
	obj({ id: str(), entryId: str() }, { open: true }),
	obj({ id: str(), interrupted: bool() }),
]);

export function rejectFields(params: Record<string, unknown>, action: string, fields: string[]): void {
	const present = fields.filter((field) => params[field] !== undefined);
	if (present.length > 0) throw new Error(`${action} does not accept: ${present.join(", ")}`);
}

/** A string of `values` with a description, as pi-agents' TypeBox `StringEnum` declares it, with its `type`. */
const stringEnum = <const V extends readonly string[]>(values: V, text: string) =>
	described({ type: "string", ...oneOf(...(values as unknown as string[])) } as Schema<V[number]>, text);

const parameters = obj({
	action: stringEnum(["spawn", "send", "wait", "list", "read", "interrupt"] as const, PARAMS.action),
	name: opt(described(str(), PARAMS.name)),
	message: opt(described(str(), PARAMS.message)),
	cwd: opt(described(str(), PARAMS.cwd)),
	context: opt(stringEnum(["fresh", "fork"] as const, PARAMS.context)),
	model: opt(described(str(), PARAMS.model)),
	thinkingLevel: opt(stringEnum(THINKING_LEVELS, PARAMS.thinkingLevel)),
	disown: opt(described(bool(), PARAMS.disown)),
	target: opt(described(union([str(), arr(str())]), PARAMS.target)),
	deliverAs: opt(stringEnum(["followUp", "steer", "write"] as const, PARAMS.deliverAs)),
	timeout: opt(
		described({ ...num(), minimum: WAIT_TIMEOUT.min, maximum: WAIT_TIMEOUT.max } as Schema<number>, PARAMS.timeout),
	),
	query: opt(described(str(), PARAMS.query)),
	state: opt(stringEnum(["running", "waiting", "queued", "idle"] as const, PARAMS.state)),
	limit: opt(described({ ...int(), minimum: 1 } as Schema<number>, PARAMS.limit)),
	offset: opt(described({ ...int(), minimum: 0 } as Schema<number>, PARAMS.offset)),
	entryId: opt(described(str(), PARAMS.entryId)),
});

type Params = {
	action: "spawn" | "send" | "wait" | "list" | "read" | "interrupt";
	name?: string;
	message?: string;
	cwd?: string;
	context?: "fresh" | "fork";
	model?: string;
	thinkingLevel?: (typeof THINKING_LEVELS)[number];
	disown?: boolean;
	target?: string | string[];
	deliverAs?: "followUp" | "steer" | "write";
	timeout?: number;
	query?: string;
	state?: "running" | "waiting" | "queued" | "idle";
	limit?: number;
	offset?: number;
	entryId?: string;
};

/** How long an interrupt may take before it is reported. */
const ABORT_TIMEOUT_MS = 10_000;

/** The `agent` tool over the worker's `sources`, its input tasks `Input`'s. */
export function agentTool(sources: Sources, Input: ReturnType<typeof inputTask>) {
	const { maxConcurrent, maxOutstanding } = sources.limits;
	const slotsBusy = `all ${maxConcurrent} slots are busy`;
	// The root Agents this worker has listed (pi-agents' `rememberRoots`): their ids count for short ids also when a
	// call names one by its full id without listing them again.
	const knownRoots = new Set<string>();
	return defineTool({
		name: AGENT_TOOL,
		direct: true,
		description: description(maxConcurrent, maxOutstanding),
		parameters: parameters as never,
		structuredOutputSchema: OUTPUT as never,
		outputLimits: NOTICE_LIMITS,
		// A `wait` stopped while parked: it waits no more, nor holds its slot away.
		cancel: async (_raw, api, context) => {
			const wakes = await api.commit(async (tx) => {
				const state = await stateIn(tx);
				const wait = state.waits?.[String(api.taskId)];
				delete state.parks[String(api.taskId)];
				if (state.waits) delete state.waits[String(api.taskId)];
				return wait ? slotWakes(state, wait.rootId) : [];
			}, context);
			await wakeAll((change) => api.commit(async (tx) => void (await change(tx)), context), wakes);
		},
		execute: async (raw, api, context) => {
			const params = raw as Params;
			const open = sources.harness.value!;
			// Read after the calls before it in the same reply, as they left the Agents and the registry.
			const waited = params.action !== "spawn" && (await callsBefore(api, context));
			const state = await readState(api, context);
			const self = selfOf(state, String(api.conversationId));
			// After calls before it in the reply, or a spawn earlier in a code-mode script (a nested call, which no tool slot
			// of the reply shows): the caller's own Agents the registry named are in the settings it reads.
			const settings =
				waited || params.action !== "spawn"
					? await settingsShowing(sources, state, self, context)
					: await knownSettings(sources, context);
			const targets =
				params.target === undefined ? undefined : Array.isArray(params.target) ? params.target : [params.target];
			const all = () => visible(api, open, settings, state, self, context);
			const roots = rootsOf(sources.session());
			// Whether this call read the whole roots list: only then is a root Agent's short id unique among them.
			let listedRoots = false;
			/** A root Agent's label: short among the ids seen when this call listed them all, else its full id. */
			const rootLabel = (agent: { id: string; name: string }, ids: readonly string[]) =>
				listedRoots ? label(agent, ids) : `${agent.name} (${agent.id})`;
			// Other sessions are the session's main conversation's to reach: its other top-level ones (an old main) are no
			// root Agent among the sessions.
			const rootOfSession = self.ownerId === undefined && settings.main === conversationKey(api.conversationId);
			/** The tree's Agents, and for a root the other root Agents its session's creator sees (pi-agents' `visible`). */
			const withRoots = async () => {
				const tree = await all();
				if (!rootOfSession) return tree;
				const others = (await roots.list(context)).map(
					(row): Entry => ({
						id: row.session,
						name: row.name,
						conversationId: "",
						state: row.state,
						cwd: row.cwd ?? "",
						...(row.model && {
							model: rootModelLabel(api.models, row.model, row.providerName),
						}),
						root: true,
					}),
				);
				for (const other of others) knownRoots.add(other.id);
				listedRoots = true;
				return [...tree, ...others];
			};
			/**
			 * The entries `targets` resolve among: the tree when it holds each by id; for the session's main conversation, a
			 * full session id goes to the server as is (it checks it), and a name or prefix is looked up in the roots list.
			 */
			const reachable = async (targets: readonly string[]) => {
				const tree = await all();
				if (!rootOfSession || targets.every((target) => tree.some((entry) => entry.id === target))) return tree;
				const direct = targets.every(
					(target) => tree.some((entry) => entry.id === target) || SESSION_ID.test(target),
				);
				return withSessionIds(direct ? tree : await withRoots(), targets);
			};
			// The caller's own session id among the ids it sees, as pi-agents' `visibleIds` holds the caller: root Agents'
			// short ids and prefixes never stand for it too.
			const ownIds = rootOfSession ? [sources.session() as string] : [];
			const idsOf = (entries: readonly Entry[]) => [
				...new Set([...entries.map(({ id }) => id), ...ownIds, ...(rootOfSession ? knownRoots : [])]),
			];
			/** An entry's whole history: the tree's from the session's Durable, a root Agent's from the server. */
			const historyOf = (entry: Entry) =>
				entry.root ? roots.history(entry.id as SessionId, context) : history(open, entry.conversationId, context);
			switch (params.action) {
				case "spawn": {
					rejectFields(params, "spawn", [
						"target",
						"deliverAs",
						"timeout",
						"query",
						"state",
						"limit",
						"offset",
						"entryId",
					]);
					if (!params.name?.trim() || !params.message?.trim()) throw new Error("spawn requires name and message");
					const name = params.name.trim();
					if (params.disown) {
						if (params.context === "fork") throw new Error("Only an owned Agent can fork the caller's context.");
						if (!rootOfSession) throw new Error("Only a root Agent can disown an Agent.");
						const model = await disownedModel(api, params, context);
						const location =
							(await locationOf(api, open, params.cwd, context)) ??
							(await open.location(conversationKey(api.conversationId), context));
						const made = await roots.make(
							{
								name,
								message: params.message,
								model,
								...(location === undefined
									? {}
									: { location: { machine: location.machine, folder: location.folder } }),
								requestId: String(api.taskId),
							},
							context,
						);
						const ids = idsOf(await all());
						if (made.failed !== undefined)
							throw new Error(
								rootFirstFailed(
									rootLabel({ id: made.session, name: made.name }, [...ids, made.session]),
									made.session,
									made.failed.kind,
									made.failed.why,
								),
							);
						return text(
							`Agent ${rootLabel({ id: made.session, name: made.name }, [...ids, made.session])} started.`,
							{ id: made.session, name: made.name },
						);
					}
					const entries = await all();
					const ids = idsOf(entries);
					const { id, queued } = await spawn(
						api,
						open,
						settings,
						sources,
						Input,
						self,
						{ ...params, name },
						context,
					);
					return text(
						`Agent ${label({ id, name }, [...ids, id])} ${queued ? `queued: ${slotsBusy}` : "started"}.`,
						{
							id,
							name,
							queued,
						},
					);
				}
				case "send": {
					rejectFields(params, "send", [
						"name",
						"cwd",
						"context",
						"model",
						"thinkingLevel",
						"timeout",
						"query",
						"state",
						"limit",
						"offset",
						"entryId",
						"disown",
					]);
					const delivery = params.deliverAs ?? "followUp";
					if (!targets?.length || !params.message?.trim()) throw new Error("send requires target and message");
					if (targets.length > 1 && delivery !== "write")
						throw new Error("Only a write can go to several Agents.");
					const entries = await reachable(targets);
					const ids = idsOf(entries);
					const chosen = targets.map((target) => resolve(entries, target, ownIds));
					if (chosen.some((entry) => entry.id === self.id)) throw new Error("An Agent cannot send to itself.");
					// Another session's main agent, through the server (`Roots`).
					if (chosen.some((entry) => entry.root)) {
						if (delivery === "write") throw new Error(ROOT_WRITE);
						const entry = chosen[0]!;
						const sent = await roots.send(
							{
								session: entry.id as SessionId,
								message: params.message,
								deliverAs: delivery,
								requestId: String(api.taskId),
							},
							context,
						);
						// Roam answers no queue state for another session's input: none claimed.
						return text(`Input accepted by ${rootLabel({ id: entry.id, name: entry.name || sent.name }, ids)}.`, {
							id: entry.id,
						});
					}
					const author = authorOf(api, settings, self);
					if (delivery === "write") {
						for (const entry of chosen) await write(api, entry, author, params.message, context);
						return text(`Write accepted by ${chosen.map((entry) => label(entry, ids)).join(", ")}.`, {
							ids: chosen.map(({ id }) => id),
						});
					}
					const entry = chosen[0]!;
					// The root of the tree takes it through the same gate, without a slot or a result.
					if (entry.ownerId === undefined) {
						const busy = await api.commit(async (tx) => {
							const state = await stateIn(tx);
							if ((await dropEnded(tx, state)).size > 0) reconcileLater(open);
							const live = await tx.doc(LiveDoc, Number(entry.conversationId) as ConversationId);
							await acceptInput(tx, state, api, sources, Input, self, entry, delivery, author, params.message!, {
								notify: false,
							});
							return live.run !== undefined;
						}, context);
						return text(
							`Input accepted by ${label(entry, ids)}${busy && delivery === "followUp" ? ", queued: its current turn is in progress" : ""}.`,
							{ id: entry.id, queued: busy && delivery === "followUp" },
						);
					}
					const owner = entry.ownerId === self.id;
					const { queued } = await api.commit(async (tx) => {
						const state = await stateIn(tx);
						if ((await dropEnded(tx, state)).size > 0) reconcileLater(open);
						return acceptInput(tx, state, api, sources, Input, self, entry, delivery, author, params.message!, {
							notify: owner,
						});
					}, context);
					return text(`Input accepted by ${label(entry, ids)}${queued ? `, queued: ${slotsBusy}` : ""}.`, {
						id: entry.id,
						queued,
					});
				}
				case "wait": {
					rejectFields(params, "wait", [
						"name",
						"message",
						"cwd",
						"context",
						"model",
						"thinkingLevel",
						"deliverAs",
						"query",
						"state",
						"limit",
						"offset",
						"entryId",
						"disown",
					]);
					const entries = await all();
					const ids = idsOf(entries);
					const finish = (end: Exclude<WaitEnd, "nothing">, still: string[]) => {
						const pending = still.map((id) => ({ id, name: state.agents[id]?.name ?? "" }));
						return text(
							waitText(end, "Agents", `Still running: ${pending.map((agent) => label(agent, ids)).join(", ")}`),
							{
								pending,
								...(end === "timedOut" && { timedOut: true }),
								...(end === "interrupted" && { interrupted: true }),
							},
						);
					};
					const resumed = api.wake ? (api.checkpoint as WaitCheckpoint | undefined) : undefined;
					if (resumed) return runWait(api, sources, state, self, resumed, finish, context);
					const owned = (targets ?? entries.filter((entry) => entry.ownerId === self.id).map(({ id }) => id)).map(
						(target) => {
							const entry = resolve(entries, target);
							if (entry.ownerId !== self.id) throw new Error(`${label(entry, ids)} is not owned by the caller.`);
							return entry.id;
						},
					);
					const pending = pendingOf(state, [...new Set(owned)], self.id);
					if (pending.length === 0) return text(waitText("nothing", "Agents", ""), { pending: [] });
					const deadline = api.now() + (params.timeout ?? WAIT_TIMEOUT.default) * 1000;
					return runWait(api, sources, state, self, { n: 0, deadline, targets: pending }, finish, context);
				}
				case "list": {
					rejectFields(params, "list", [
						"name",
						"message",
						"cwd",
						"context",
						"model",
						"thinkingLevel",
						"target",
						"deliverAs",
						"timeout",
						"entryId",
						"disown",
					]);
					const offset = params.offset ?? 0;
					const limit = params.limit ?? LIST_LIMIT.default;
					if (limit > LIST_LIMIT.max) throw new Error(`\`limit\` must not exceed ${LIST_LIMIT.max}.`);
					const entries = await withRoots();
					const ids = idsOf(entries);
					const items = await listItems(
						entries.filter((entry) => entry.id !== self.id && (!params.state || entry.state === params.state)),
						params.query,
						historyOf,
					);
					const page = items.slice(offset, offset + limit);
					const agents = page.map(({ entry: { id, name, ownerId, state } }) => ({ id, name, ownerId, state }));
					if (page.length === 0) return text("No matching Agents.", { total: items.length, agents });
					const lines = await Promise.all(page.map((item) => item.line(ids)));
					const remaining = items.length - offset - page.length;
					const bounded = await bound(lines.join("\n"), "pi-agents-list", api.env, context);
					if (bounded.diagnostic) api.diagnostic(bounded.diagnostic);
					if (remaining > 0) api.diagnostic(continuation(remaining, offset + page.length));
					return text(bounded.text, {
						total: items.length,
						agents,
						...(bounded.fullOutputPath && { fullOutputPath: bounded.fullOutputPath }),
					});
				}
				case "read": {
					rejectFields(params, "read", [
						"name",
						"message",
						"cwd",
						"context",
						"model",
						"thinkingLevel",
						"deliverAs",
						"timeout",
						"query",
						"state",
						"disown",
					]);
					if (targets?.length !== 1) throw new Error("read requires one target");
					if (params.entryId === undefined && (params.limit ?? 0) > LIST_LIMIT.max)
						throw new Error(`\`limit\` must not exceed ${LIST_LIMIT.max}.`);
					const entries = await reachable(targets);
					const entry = resolve(entries, targets[0]!, ownIds);
					const who = entry.root
						? rootLabel({ id: entry.id, name: entry.name || entry.id }, idsOf(entries))
						: label(entry, idsOf(entries));
					const branch = await historyOf(entry).catch((error: Error) => {
						throw error.name === "NotFound" ? new Error(`${who} has no stored conversation.`) : error;
					});
					const read = await readConversation(
						{ id: entry.id, label: who, state: entry.state },
						branch,
						{ limit: params.limit, offset: params.offset, entryId: params.entryId },
						api.env,
						context,
					);
					for (const diagnostic of read.diagnostics) api.diagnostic(diagnostic);
					return text(read.text, read.details);
				}
				case "interrupt": {
					rejectFields(params, "interrupt", [
						"name",
						"message",
						"cwd",
						"context",
						"model",
						"thinkingLevel",
						"deliverAs",
						"timeout",
						"query",
						"state",
						"limit",
						"offset",
						"entryId",
						"disown",
					]);
					if (targets?.length !== 1) throw new Error("interrupt requires one target");
					const entries = await all();
					const ids = idsOf(entries);
					const agent = resolve(entries, targets[0]!);
					if (agent.ownerId !== self.id) throw new Error(`${label(agent, ids)} is not owned by the caller.`);
					const interrupted = await interruptAgent(api, open, agent, label(agent, ids), context);
					return text(
						`Agent ${label(agent, ids)} ${interrupted ? "interrupted" : "has no turn or queued inputs"}.`,
						{
							id: agent.id,
							interrupted,
						},
					);
				}
			}
		},
	});
}

/**
 * A root Agent's model as `list` shows it: by the caller's catalog when it has the model (`modelLabel`), else the
 * provider's name from the server with no level (whether the model reasons is not known here).
 */
export function rootModelLabel(
	models: Pick<ToolExecutionApi["models"], "getModel" | "getProvider">,
	model: { provider: string; model: string; thinking: string },
	providerName: string | undefined,
): string {
	if (models.getModel(model.provider, model.model))
		return modelLabel(models, { provider: model.provider, modelId: model.model }, model.thinking);
	return `${providerName ?? model.provider}/${model.model}`;
}

/** A session's id as written (a UUID), not among `entries`: a root Agent the server checks itself. */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** `entries` and, for each target that is a full session id none of them is, a root Agent the server checks. */
function withSessionIds(entries: Entry[], targets: readonly string[]): Entry[] {
	const extra = targets
		.filter((target) => SESSION_ID.test(target) && !entries.some((entry) => entry.id === target))
		.map((id): Entry => ({ id, name: "", conversationId: "", state: "idle", cwd: "", root: true }));
	return extra.length ? [...entries, ...extra] : entries;
}

/** What a parked `wait` keeps: its park count, its deadline, the Agents it waits for, and how it ended (taking its slot back). */
type WaitCheckpoint = {
	n: number;
	deadline: number;
	targets: string[];
	ended?: { end: Exclude<WaitEnd, "nothing">; still: string[] };
};

/** The Agents of `targets` with inputs from `ownerId` that have not ended. */
const pendingOf = (state: State, targets: string[], ownerId: string) =>
	targets.filter((id) =>
		Object.values(state.inputs).some((input) => input.agentId === id && input.ownerId === ownerId),
	);

/**
 * One look of a `wait` (pd's `runWait`): it ends once its Agents' inputs ended, at its deadline, or when a steer other
 * than an awaited Agent's result is queued in the caller's conversation (pi-agents' `steered`); else it parks until an
 * input of the caller's ends (`Waited`), a steer comes (`Steered`) or the deadline. An owned Agent waits without its
 * slot and takes it back before it goes on (pi-agents' `suspend` and `resume`).
 */
async function runWait(
	api: ToolExecutionApi,
	sources: Sources,
	before: State,
	self: Self,
	checkpoint: WaitCheckpoint,
	finish: (end: Exclude<WaitEnd, "nothing">, still: string[]) => ToolExecutionResult,
	context: Context,
) {
	const taskId = String(api.taskId);
	const key = `w${checkpoint.n}`;
	const next = { ...checkpoint, n: checkpoint.n + 1 };
	const max = sources.limits.maxConcurrent;
	const deliver = (wakes: readonly Wake[]) =>
		wakeAll((change) => api.commit(async (tx) => void (await change(tx)), context), wakes);
	if (checkpoint.ended) {
		const back = await api.commit(async (tx) => takeSlotBack(await stateIn(tx), taskId, max, key), context);
		await deliver(back.shared);
		if (back.resume)
			return {
				kind: "sleep" as const,
				signals: [Slot.key(back.resume)],
				until: api.now() + POLL_MS,
				checkpoint: next,
			};
		return finish(checkpoint.ended.end, checkpoint.ended.still);
	}
	// Awaited Agents' results come in as steers; they end the wait only by ending its inputs.
	const awaited = new Set(
		checkpoint.targets.flatMap((id) => {
			const agent = before.agents[id];
			return agent ? [conversationKey(Number(agent.conversationId) as ConversationId)] : [];
		}),
	);
	const looked = await api.commit(async (tx) => {
		// Read in the commit that sets the park's key: a steer queued later wakes that key (`steerWakes`).
		const inbox = await tx.doc(InboxDoc, api.conversationId);
		const steered = inbox.items.some((item) => {
			if (item.mode !== "steer") return false;
			const author = inputAuthor(item.entry as never);
			return !(author?.kind === "subagent" && awaited.has(author.conversation));
		});
		const state = await stateIn(tx);
		const still = pendingOf(state, checkpoint.targets, self.id);
		const end =
			still.length === 0
				? ("ended" as const)
				: api.now() >= checkpoint.deadline
					? ("timedOut" as const)
					: steered
						? ("interrupted" as const)
						: undefined;
		if (end) return { end, still, ...takeSlotBack(state, taskId, max, key) };
		state.waits ??= {};
		const waits = state.waits;
		const fresh = waits[taskId] === undefined;
		waits[taskId] = {
			...(waits[taskId] ?? {
				conversationId: self.conversationId,
				ownerId: self.id,
				rootId: self.rootId,
				targets: checkpoint.targets,
				...(self.ownerId !== undefined && { suspended: true as const }),
			}),
			key,
		};
		state.parks[taskId] = self.conversationId;
		// Its slot is free while it waits: an input queued for one may take it.
		return { wakes: fresh && self.ownerId !== undefined ? slotWakes(state, self.rootId) : [] };
	}, context);
	if (!("end" in looked)) {
		await deliver(looked.wakes);
		return {
			kind: "sleep" as const,
			signals: [Waited.key(key), Steered.key(key)],
			// Looks again every POLL_MS too: a wake lost to a restart costs no more than that.
			until: Math.min(checkpoint.deadline, api.now() + POLL_MS),
			checkpoint: next,
		};
	}
	await deliver(looked.shared);
	if (looked.resume)
		return {
			kind: "sleep" as const,
			signals: [Slot.key(looked.resume)],
			// A wake lost to a restart between an input's end and its signal: it looks again.
			until: api.now() + POLL_MS,
			checkpoint: { ...next, ended: { end: looked.end, still: looked.still } },
		};
	return finish(looked.end, looked.still);
}

/** The session's settings once known (a tool runs only on a worker with a session). */
async function knownSettings(sources: Sources, context: Context): Promise<KnownSettings> {
	return (await until(sources.settings, (now) => now?.known === true, context)) as KnownSettings;
}

/**
 * The session's settings once they name every Agent the caller owns whose `addAgent` answered (`registered`): after
 * a spawn earlier in the same reply, the worker's mirror may show its Agent a moment later. Waits up to
 * `REGISTERED_MS`, then takes the settings as they are.
 */
async function settingsShowing(sources: Sources, state: State, self: Self, context: Context): Promise<KnownSettings> {
	const keys = Object.values(state.agents)
		.filter((agent) => agent.registered && agent.ownerId === self.id)
		.map((agent) => conversationKey(Number(agent.conversationId) as ConversationId));
	const showsAll = (now: typeof sources.settings.value) =>
		now?.known === true && keys.every((key) => now.conversations.get(key)?.name !== undefined);
	if (showsAll(sources.settings.value)) return sources.settings.value as KnownSettings;
	const deadline = AbortSignal.timeout(REGISTERED_MS);
	try {
		return (await until(sources.settings, showsAll, {
			...context,
			abortSignal: AbortSignal.any([deadline, ...(context.abortSignal ? [context.abortSignal] : [])]),
		} as Context)) as KnownSettings;
	} catch (error) {
		const now = sources.settings.value;
		if (!deadline.aborted || context.abortSignal?.aborted || now?.known !== true) throw error;
		return now;
	}
}

/**
 * The `agent` calls before this one in the same reply, which run with it, ended, so that it sees the Agents and inputs
 * they make (pd's `spawnsAndSendsBefore`); whether there were any.
 */
async function callsBefore(api: ToolExecutionApi, context: Context): Promise<boolean> {
	const slots = (await api.snapshot(LiveDoc, api.conversationId, context))?.tools ?? [];
	const mine = slots.findIndex((slot) => slot.callId === api.callId);
	const before = slots
		.slice(0, Math.max(mine, 0))
		.filter((slot) => slot.name === AGENT_TOOL && slot.taskId !== undefined);
	await Promise.allSettled(before.map((slot) => api.waitForTask(slot.taskId!, context)));
	return before.length > 0;
}

/** Who the caller is to the Agent it sends to, as Roam's sender block names it. */
function authorOf(api: ToolExecutionApi, settings: KnownSettings, self: Self): InputAuthor {
	const conversation = conversationKey(api.conversationId);
	return {
		kind: "conversation",
		conversation,
		name: self.name,
		...(conversation === settings.main ? { main: true } : {}),
	};
}

/** A message with its note: the owner's input, which its result answers; another sender's, which it does not. */
const withNote = (body: string, note: string | undefined) =>
	note === undefined ? body : `${body}\n\n${noteBlock(note)}`;

/**
 * Accepts an input to an owned Agent in a commit's table writes: its task waits for a slot of the Agent's tree, enters
 * its conversation as a turn of its own (a follow-up) or the turn under way (a steer), and reports its result to the
 * owner (`notify`). Returns whether it queued for a slot.
 */
function acceptInput(
	tx: Tx,
	state: State,
	api: ToolExecutionApi,
	sources: Sources,
	Input: ReturnType<typeof inputTask>,
	self: Self,
	target: Pick<Entry, "id" | "name" | "conversationId">,
	delivery: "followUp" | "steer",
	author: InputAuthor,
	body: string,
	options: { notify: boolean; ownership?: { kind: "task"; taskId: number } },
) {
	const agent = state.agents[target.id];
	const plain = agent === undefined;
	const rootId = agent?.rootId ?? target.id;
	const outstanding = Object.values(state.inputs).filter((input) => input.rootId === rootId && !input.plain).length;
	if (!plain && outstanding >= sources.limits.maxOutstanding)
		throw new Error(
			`Input rejected: ${sources.limits.maxOutstanding} inputs have not ended. Wait for results or abort an Agent.`,
		);
	const queued = !plain && !slotFree(state, { agentId: target.id, rootId }, sources.limits.maxConcurrent);
	const input: InputTaskInput = {
		agentId: target.id,
		name: target.name,
		conversationId: target.conversationId,
		...(options.notify && { notify: String(api.conversationId) }),
		first: options.ownership !== undefined,
		delivery,
		author,
		text: withNote(body, options.notify ? OWNER_NOTE : REPLY_NOTE),
	};
	return (async () => {
		const taskId = await tx.createTask(
			Input,
			input,
			options.ownership === undefined
				? { ownership: { kind: "conversation" }, conversationId: api.conversationId, background: true }
				: { ownership: { kind: "task", taskId: options.ownership.taskId as never } },
		);
		state.inputs[String(taskId)] = {
			agentId: target.id,
			ownerId: self.id,
			rootId,
			conversationId: target.conversationId,
			state: queued ? "queued" : "running",
			createdAt: api.now(),
			...(!options.notify && { silent: true as const }),
			...(plain && { plain: true as const }),
			...(options.ownership !== undefined && { first: true as const }),
		};
		return { taskId: Number(taskId), queued };
	})();
}

/** Spawns an owned Agent: its conversation, its first input, and its row in the session's registry. */
async function spawn(
	api: ToolExecutionApi,
	open: OpenHarness,
	settings: KnownSettings,
	sources: Sources,
	Input: ReturnType<typeof inputTask>,
	self: Self,
	params: Params & { name: string },
	context: Context,
) {
	const name = params.name;
	for (const own of settings.conversations.values())
		if (own.name === name && own.archived !== true) throw new Error(nameTaken(name));
	const model = await modelChoice(api, params, context);
	const location = await locationOf(api, open, params.cwd, context);
	const made = await api.commit(async (tx) => {
		const state = await stateIn(tx);
		if ((await dropEnded(tx, state)).size > 0) reconcileLater(open);
		const at = params.context === "fork" ? await forkPoint(tx, api.conversationId) : undefined;
		const anchor = await tx.createTask(Anchor, null, {
			ownership: { kind: "conversation" },
			conversationId: api.conversationId,
			background: true,
		});
		const ownership = { ownership: { kind: "task" as const, taskId: anchor } };
		const child =
			at === undefined
				? await tx.createConversation(ownership)
				: await tx.forkConversation(api.conversationId, at, ownership);
		const id = String(child.id);
		state.agents[id] = {
			conversationId: id,
			name,
			ownerId: self.id,
			ownerConversationId: String(api.conversationId),
			rootId: self.rootId,
			anchor: Number(anchor),
			createdAt: api.now(),
		};
		const entry = { id, name, conversationId: id };
		const author = authorOf(api, settings, self);
		const { queued } = await acceptInput(
			tx,
			state,
			api,
			sources,
			Input,
			self,
			entry,
			"followUp",
			author,
			params.message!,
			{
				notify: true,
				ownership: { kind: "task", taskId: Number(anchor) },
			},
		);
		registering.add(Number(anchor));
		return { id, anchor, conversation: child.id, at, queued };
	}, context);
	try {
		await chord(
			(ctx) =>
				withTicks(open.objects!.agent, "spawn")!.addAgent(
					{
						conversation: conversationKey(made.conversation),
						name,
						...(made.at === undefined ? {} : { forkedAt: made.at }),
						...(model === undefined ? {} : { model }),
						...(location === undefined ? {} : { location }),
					},
					ctx,
				),
			context,
		);
		// Answered: kept for good, also should the worker's settings show it late.
		await open.durable.commit(async (tx) => {
			const agent = (await stateIn(tx)).agents[made.id];
			if (agent) agent.registered = true;
		}, BACKGROUND_CONTEXT);
	} catch (error) {
		// Refused by the registry (its check throws before it writes): no Agent; its conversation and first input end
		// with the anchor. In the background: the call's context may be gone.
		const code = (error as { code?: string } | undefined)?.code;
		if (code === "invalid" || code === "forbidden") {
			await open.durable.abortTask(made.anchor, BACKGROUND_CONTEXT).catch(() => undefined);
			await open.durable.commit(async (tx) => {
				const state = await stateIn(tx);
				delete state.agents[made.id];
				for (const [taskId, input] of Object.entries(state.inputs))
					if (input.agentId === made.id) delete state.inputs[taskId];
			}, BACKGROUND_CONTEXT);
			throw error;
		}
		// Unknown (cancelled, a lost answer): kept. Registered after all, the spawn stands; otherwise the orphan sweep of
		// the next harness opening ends it, once the registry is known not to have it.
		if (!(await registeredSoon(sources, made.conversation, name))) throw error;
	} finally {
		registering.delete(Number(made.anchor));
	}
	return { id: made.id, queued: made.queued };
}

/** How long a spawn whose `addAgent` did not answer waits for the registry to show the Agent. */
const REGISTERED_MS = 10_000;

/** Whether the session's settings name conversation `conversation` as Agent `name` within `REGISTERED_MS`. */
async function registeredSoon(sources: Sources, conversation: ConversationId, name: string): Promise<boolean> {
	const key = conversationKey(conversation);
	const deadline = AbortSignal.timeout(REGISTERED_MS);
	try {
		await until(sources.settings, (now) => now?.known === true && now.conversations.get(key)?.name === name, {
			...BACKGROUND_CONTEXT,
			abortSignal: deadline,
		} as Context);
		return true;
	} catch {
		return false;
	}
}

/** Where a fork of `caller` starts: the newest entry before its run's first, as Roam's subagents fork. */
async function forkPoint(tx: Tx, caller: ConversationId): Promise<EntryId | undefined> {
	const first = (await tx.doc(LiveDoc, caller)).run?.first;
	if (first === undefined) return (await tx.latestEntryId(caller)) ?? undefined;
	return (await tx.scanEntries({ conversationId: caller, maxEntryId: (first - 1) as EntryId }, 1)).items[0]?.id;
}

/** A model as `provider/modelId` the worker has, with the level given or the caller's; none when neither is given. */
async function modelChoice(api: ToolExecutionApi, params: Params, context: Context) {
	if (params.model === undefined && params.thinkingLevel === undefined) return undefined;
	const caller = await api.agent(context);
	let ref = caller.model;
	if (params.model !== undefined) {
		const given = modelRef(api.models, params.model);
		if (!given) throw new Error(`Unknown model "${params.model}". Use provider/modelId.`);
		ref = given;
	}
	if (!ref) return undefined;
	return {
		provider: ref.provider as never,
		model: ref.modelId as never,
		thinking: params.thinkingLevel ?? caller.thinkingLevel,
	};
}

/**
 * A disowned Agent's model (pi-agents' `initChildSession`): the one given, else the caller's; its thinking level the
 * one given, else the caller's. A new session has no model of its own otherwise.
 */
export async function disownedModel(api: ToolExecutionApi, params: Params, context: Context) {
	const caller = await api.agent(context);
	let ref = caller.model;
	if (params.model !== undefined) {
		const given = modelRef(api.models, params.model);
		if (!given) throw new Error(`Unknown model "${params.model}". Use provider/modelId.`);
		ref = given;
	}
	if (!ref) throw new Error("Cannot spawn an Agent without a model.");
	return {
		provider: ref.provider as never,
		model: ref.modelId as never,
		thinking: params.thinkingLevel ?? caller.thinkingLevel,
	};
}

/**
 * `provider/modelId` as a model the worker has: the provider by its id, or by its name as `list` shows it (one
 * provider of that name); none when neither has the model.
 */
export function modelRef(
	models: Pick<ToolExecutionApi["models"], "getModel" | "getProviders">,
	text: string,
): { provider: string; modelId: string } | undefined {
	const slash = text.indexOf("/");
	if (slash <= 0) return undefined;
	const [provider, modelId] = [text.slice(0, slash), text.slice(slash + 1)];
	if (models.getModel(provider, modelId)) return { provider, modelId };
	// By name, among the providers of that name that have the model: one, or none taken.
	const named = models.getProviders().filter((each) => each.name === provider && models.getModel(each.id, modelId));
	if (named.length === 1) return { provider: named[0]!.id, modelId };
	if (named.length > 1)
		throw new Error(
			ambiguousProvider(
				provider,
				modelId,
				named.map((each) => each.id),
			),
		);
	return undefined;
}

/** Where an Agent asked to start in `cwd` works: on the caller's machine, relative to its folder; none for the caller's. */
async function locationOf(api: ToolExecutionApi, open: OpenHarness, cwd: string | undefined, context: Context) {
	if (cwd === undefined) return undefined;
	const here = await open.location(conversationKey(api.conversationId), context);
	if (here === undefined) throw new Error(NO_FOLDER);
	const folder = posix.resolve(here.folder, cwd);
	const exists = api.env === undefined ? undefined : await api.env.exists(folder, context);
	if (exists?.ok && !exists.value) throw new Error(`Working directory does not exist: ${folder}`);
	return { machine: here.machine, folder };
}

/** A write to `entry`: into its transcript at once while idle, at its next step while it works; no turn, no result. */
async function write(api: ToolExecutionApi, entry: Entry, author: InputAuthor, body: string, context: Context) {
	const conversation = await api.conversation(Number(entry.conversationId) as ConversationId, context);
	if (!conversation) throw new Error(`${entry.name} has no stored conversation.`);
	const draft = inputDraft(author, body, []);
	await conversation.submit(
		{
			type: "write",
			entry: { ...draft.entry, model: [{ role: "user", content: draft.content, timestamp: api.now() }] } as never,
		},
		context,
	);
}

/**
 * Stops an owned Agent's turn and withdraws its queued inputs, whose results its owner does not get. The intent is
 * stored first (`interrupting`, each input `interrupted`): no input enters meanwhile, and a restart finishes it
 * (`finishInterrupt`, worker.ts). Its own inputs' tasks are aborted, then its conversation (Durable withdraws what is
 * queued there but other agents' kept messages); then inputs may enter again.
 */
export async function interruptAgent(
	api: ToolExecutionApi,
	open: OpenHarness,
	agent: { id: string; conversationId: string },
	named: string,
	context: Context,
) {
	const { busy, queued } = await api.commit(async (tx) => {
		const state = await stateIn(tx);
		const busy = (await tx.doc(LiveDoc, Number(agent.conversationId) as ConversationId)).run !== undefined;
		const inputs = Object.values(state.inputs).filter((input) => input.agentId === agent.id);
		for (const input of inputs) Object.assign(input, { silent: true, interrupted: true });
		const record = state.agents[agent.id];
		// A retry joins the interrupt under way, whose executor ends the inputs it marks too before inputs enter again.
		if (record && record.interrupting === undefined) record.interrupting = crypto.randomUUID();
		return { busy, queued: inputs.length > 0 };
	}, context);
	let timer: NodeJS.Timeout | undefined;
	// Carried out in the background, whatever happens to this call: its timeout ends only the wait.
	const done = finishInterrupt(open, agent.id, BACKGROUND_CONTEXT);
	done.catch(() => undefined);
	const stopped = await Promise.race([
		done.then(() => true),
		new Promise<boolean>((resolve) => {
			timer = setTimeout(resolve, ABORT_TIMEOUT_MS, false);
		}),
	]).finally(() => clearTimeout(timer));
	if (!stopped) throw new Error(`Agent ${named} did not stop within the timeout and may still be running.`);
	return busy || queued;
}

/** The interrupt each Agent's executor carries out in this process: one at a time per Agent. */
const interrupting = new Map<string, Promise<void>>();

/**
 * Carries out the interrupt stored on Agent `agentId` (joining the one under way in this process): its marked inputs
 * end, its conversation stops, inputs may enter again.
 */
export function finishInterrupt(open: OpenHarness, agentId: string, context: Context): Promise<void> {
	// Joining: once the running executor is done (and gone from the map), the mark is looked at again.
	const running = interrupting.get(agentId);
	if (running !== undefined) return running.then(() => finishInterrupt(open, agentId, context));
	const done = carryOut(open, agentId, context).finally(() => interrupting.delete(agentId));
	interrupting.set(agentId, done);
	return done;
}

async function carryOut(open: OpenHarness, agentId: string, context: Context) {
	// Until no mark is left: a retry, or a new interrupt marked while this one ran, is carried out here too, and the
	// mark goes only once every input it marked has ended (inputs a retry marked meanwhile included).
	for (;;) {
		const state = await open.durable.snapshot(AgentsDoc, context);
		const record = state?.agents[agentId];
		if (record?.interrupting === undefined) return;
		const inputs = Object.entries(state!.inputs)
			.filter(([, input]) => input.agentId === agentId && input.interrupted)
			.map(([id]) => Number(id));
		for (const taskId of inputs) await open.durable.abortTask(taskId as never, context).catch(() => undefined);
		await Promise.all(
			inputs.map((taskId) => open.durable.waitForTask(taskId as never, context).catch(() => undefined)),
		);
		await (await open.durable.conversation(Number(record.conversationId) as ConversationId, context))?.abort(context);
		const wakes = await open.durable.commit(async (tx) => {
			const now = await stateIn(tx);
			// Left: marked inputs whose task still lives; an ended one is `reconcile`'s (its message withdrawn first).
			let left = false;
			let ended = false;
			for (const [id, input] of Object.entries(now.inputs)) {
				if (input.agentId !== agentId || !input.interrupted) continue;
				const task = await tx.task(Number(id) as never);
				if (task !== undefined && task.state.status !== "terminal") left = true;
				else ended = true;
			}
			const agent = now.agents[agentId];
			if (agent === undefined || left) return { wakes: undefined, ended };
			delete agent.interrupting;
			return { wakes: gateWakes(now, record.conversationId), ended };
		}, context);
		if (wakes.ended) reconcileLater(open);
		if (wakes.wakes !== undefined) await wake(open, wakes.wakes, context);
		// Looked at again: a mark set meanwhile is carried out by this executor.
	}
}

export { shortId };
export type { ConversationKey };
