// The durable work behind Agents (pd's tasks.ts, on Roam): the task that owns an Agent's conversation, and the task
// that carries one input to an Agent (or to its tree's root) and reports its result to the Agent's owner.
//
// One input, one turn: Roam's run settings join every queued follow-up into one run, and Durable places a queued steer
// and follow-up together at a run's end (docs/roam.md, "One input, one turn"). So a follow-up is never queued in a
// conversation: its task admits it only once the conversation is idle with an empty queue and no other input of the
// plugin's is in flight there, in the commit that looks, and otherwise sleeps at the conversation's gate (woken by
// `onRunEnd` and by the end of the input before it; every 30 s it looks again).

import {
	AssistantEntry,
	BACKGROUND_CONTEXT,
	type Context,
	type NativeWatchable,
	type SessionId,
	until,
} from "@earendil-works/pi-roam/v1";
import {
	type ConversationKey,
	conversationKey,
	type InputAuthor,
	inputDraft,
} from "@earendil-works/pi-roam/v1/harness";
import {
	type ConversationId,
	defineTask,
	InboxDoc,
	LiveDoc,
	type SettledSubmissionRecord,
	SubmissionSettled,
	type Tx,
} from "@earendil-works/pi-roam/v1/worker";
import type { OpenHarness, SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";
import { bound } from "./bound.ts";
import { agentsPlugin } from "./plugin.ts";
import {
	AgentsDoc,
	endedWakes,
	Gate,
	gateWakes,
	type InputRecord,
	registering,
	Slot,
	type State,
	slotWakes,
	stateIn,
	steerWakes,
	textOf,
	type Wake,
	wakeAll,
} from "./state.ts";
import { CANCELLED_BY_USER, NO_ANSWER } from "./text.ts";

/** What the tasks read of the worker: the open harness, the session's settings, the limits. */
export type Sources = {
	readonly harness: NativeWatchable<OpenHarness | undefined>;
	readonly settings: NativeWatchable<SessionSettings | undefined | null>;
	readonly limits: { readonly maxConcurrent: number; readonly maxOutstanding: number };
	/** The worker's session: its root Agent's id among the sessions (`Roots`). */
	readonly session: () => SessionId;
};

/** How long an input waits at a gate or for a slot before it looks again, should no wake reach it. */
export const POLL_MS = 30_000;

const terminal = <R>(result: R) => ({ status: "terminal" as const, outcome: { status: "completed" as const, result } });
const aborted = { status: "terminal" as const, outcome: { status: "aborted" as const } };

/** Delivers `wakes` through the session's Durable, one commit each (`wakeAll`); a closing harness takes none. */
export async function wake(
	open: OpenHarness | undefined,
	wakes: readonly Wake[],
	context: Context = BACKGROUND_CONTEXT,
) {
	if (open === undefined || open.closing || wakes.length === 0) return;
	await wakeAll((change) => open.durable.commit(change, context), wakes).catch(() => undefined);
}

/**
 * Owns one Agent's conversation (as Roam's subagents' anchor): a background task of its owner's conversation that
 * completes at once and stays `completing` while the conversation it owns has work, so the conversation outlives the
 * turn that made it, and its owner's Stop never reaches it.
 */
export const Anchor = defineTask<null, { phase: "done" }, null>({
	name: agentsPlugin.id("anchor"),
	version: 1,
	initial: () => ({ phase: "done" }),
	phases: { done: (_task, runtime, context) => runtime.commit(() => terminal(null), context) },
	abort: (_task, runtime, context) => runtime.commit(() => aborted, context),
});

/**
 * The Agents of a tree that hold slots: those with a running input (the root's inputs take none), but those away in a
 * `wait` (pi-agents' `suspend`).
 */
export function slotHolders(state: State, rootId: string): Set<string> {
	const away = new Set(
		Object.values(state.waits ?? {})
			.filter((wait) => wait.suspended)
			.map((wait) => wait.conversationId),
	);
	return new Set(
		Object.values(state.inputs)
			.filter(
				(input) =>
					input.rootId === rootId && input.state === "running" && !input.plain && !away.has(input.conversationId),
			)
			.map((input) => input.agentId),
	);
}

/**
 * The Agents of a tree back from a wait, or about to be (every input it waits for ended, its wake on the way), that take
 * their slot back: they go before queued inputs (pi-agents' resume queue).
 */
const resuming = (state: State, rootId: string) =>
	new Set(
		Object.values(state.waits ?? {})
			.filter(
				(wait) =>
					wait.rootId === rootId &&
					(wait.resume !== undefined ||
						(wait.suspended &&
							!wait.targets.some((id) =>
								Object.values(state.inputs).some(
									(input) => input.agentId === id && input.ownerId === wait.ownerId,
								),
							))),
			)
			.map((wait) => wait.conversationId),
	).size;

/**
 * Whether an input may start a turn now: its Agent has a running input already, or a slot of its tree is free that no
 * Agent back from a wait takes first.
 */
export function slotFree(state: State, input: Pick<InputRecord, "agentId" | "rootId">, maxConcurrent: number): boolean {
	return (
		Object.values(state.inputs).some((other) => other.agentId === input.agentId && other.state === "running") ||
		slotHolders(state, input.rootId).size + resuming(state, input.rootId) < maxConcurrent
	);
}

/**
 * Takes wait `taskId`'s slot back as it ends, in its commit: none needed for a wait that took none (the root's), nor
 * while another wait of its conversation still holds it away; else a free slot, or the key to wait on for one
 * (`resume`). The waits of its conversation that also wait to come back share the slot it takes: they end too.
 */
export function takeSlotBack(
	state: State,
	taskId: string,
	maxConcurrent: number,
	key: string,
): { resume?: string; shared: Wake[] } {
	state.waits ??= {};
	const waits = state.waits;
	const wait = waits[taskId];
	delete state.parks[taskId];
	if (!wait?.suspended) {
		delete waits[taskId];
		return { shared: [] };
	}
	const others = Object.entries(waits).filter(
		([id, other]) => id !== taskId && other.conversationId === wait.conversationId,
	);
	if (others.some(([, other]) => other.resume === undefined)) {
		delete waits[taskId];
		return { shared: [] };
	}
	if (slotHolders(state, wait.rootId).size >= maxConcurrent) {
		wait.resume = key;
		return { resume: key, shared: [] };
	}
	delete waits[taskId];
	for (const [id] of others) delete waits[id];
	return { shared: others.map(([id, other]): Wake => [id, Slot, other.resume!]) };
}

/** How an input ended: its status as pd's results say it, Roam's outcome for the report's sender, and its text. */
export type Ended = {
	status: "completed" | "failed" | "cancelled";
	outcome: "answered" | "failed" | "stopped";
	body: string;
	/** The turn that ended it: inputs a turn ended alike share one report. */
	turn: string;
};

/**
 * What `settled`, an input to conversation `conversation`, came to, read in `tx`: its run's answer, why it was stopped,
 * or what failed it. Inputs that a failed or stopped run held share its turn while `runFailure` still names them; once
 * a later run cleared it, the input's turn is its own (a report too many rather than one lost).
 */
export async function endedOf(tx: Tx, conversation: ConversationId, settled: SettledSubmissionRecord): Promise<Ended> {
	if (settled.status === "done") {
		const message = (await tx.entry(AssistantEntry, settled.answer!))?.model?.[0];
		return {
			status: "completed",
			outcome: "answered",
			body: textOf(message?.content),
			turn: `done ${settled.answer}`,
		};
	}
	const failure = (await tx.doc(LiveDoc, conversation)).runFailure;
	const turn = failure?.inputs.includes(settled.id)
		? `${settled.reason} ${failure.taskId}`
		: `${settled.reason} input ${settled.id}`;
	if (settled.reason === "aborted" || settled.reason === "withdrawn")
		return { status: "cancelled", outcome: "stopped", body: CANCELLED_BY_USER, turn };
	const detail =
		settled.detail === undefined
			? failure?.inputs.includes(settled.id)
				? failure.detail
				: undefined
			: typeof settled.detail === "string"
				? settled.detail
				: JSON.stringify(settled.detail);
	return { status: "failed", outcome: "failed", body: detail ?? (settled.reason ? settled.reason : NO_ANSWER), turn };
}

export type InputTaskInput = {
	agentId: string;
	/** The Agent's name, as its report names it. */
	name: string;
	conversationId: string;
	/** The owner's conversation, which the result goes to; none for an input that gets no result. */
	notify?: string;
	/** A spawn's first input: it waits until the session's registry has the Agent and the harness applied it. */
	first: boolean;
	delivery: "followUp" | "steer";
	author: InputAuthor;
	text: string;
};

type InputCheckpoint =
	| { phase: "admit"; n: number }
	| { phase: "deliver"; n: number }
	| { phase: "signal"; wakes: [string, "steered" | "gate"][] }
	| { phase: "settled" }
	| ({ phase: "report" } & Ended);

const SETTLED = {
	status: "sleeping" as const,
	signals: [SubmissionSettled.key("settled")],
	checkpoint: { phase: "settled" as const },
};

/** The input tasks' definition over the worker's `sources` (a reload makes it anew with the extension). */
export function inputTask(sources: Sources) {
	const open = () => sources.harness.value;
	return defineTask<InputTaskInput, InputCheckpoint, Ended | null>({
		name: agentsPlugin.id("input"),
		version: 1,
		initial: () => ({ phase: "admit", n: 0 }),
		phases: {
			admit: async (task, runtime, context) => {
				const id = String(task.id);
				let stale = false;
				const { n } = task.state.checkpoint as { n: number };
				if (task.input.first) {
					const created = (await runtime.snapshot(AgentsDoc, context))?.inputs[id]?.createdAt ?? runtime.now();
					const key = conversationKey(Number(task.input.conversationId) as never);
					// Each bound that passes without the registry naming it, decided again in one commit (a registration under
					// way when one passed may have been cancelled since).
					let ms = created + REGISTER_MS - runtime.now();
					while (!(await registered(sources, key, ms, context))) {
						ms = REGISTER_MS;
						// Not named within the bound: it holds its slot no longer. Kept (`addAgent` answered, under way in this
						// process, or named by now: checked in the commit), it waits for the registry without a slot, then takes
						// one as any input; else it was never registered (a spawn cut off before `addAgent` wrote): it goes.
						let anchor: number | undefined;
						let wakes: Wake[] = [];
						let kept = false;
						await runtime.commit(async (tx) => {
							const state = await stateIn(tx);
							const agent = state.agents[task.input.agentId];
							const record = state.inputs[id];
							kept = agent?.registered === true || registering.has(agent?.anchor ?? -1) || isNamed(sources, key);
							if (kept) {
								if (record?.state === "running") {
									record.state = "queued";
									wakes = slotWakes(state, record.rootId);
								}
								return undefined;
							}
							anchor = agent?.anchor;
							const rootId = record?.rootId;
							delete state.agents[task.input.agentId];
							for (const [other, input] of Object.entries(state.inputs))
								if (input.agentId === task.input.agentId) delete state.inputs[other];
							if (rootId !== undefined) wakes = slotWakes(state, rootId);
							return terminal(null);
						}, context);
						await wake(open(), wakes, context);
						if (!kept) {
							if (anchor !== undefined)
								void open()
									?.durable.abortTask(anchor as never, BACKGROUND_CONTEXT)
									.catch(() => undefined);
							return;
						}
					}
				}
				await runtime.commit(async (tx) => {
					const state = await stateIn(tx);
					if ((await dropEnded(tx, state, id)).size > 0) stale = true;
					// A wait that ended without its cancel holds no slot away from this input.
					await dropEndedWaits(tx, state);
					const record = state.inputs[id];
					if (!record) return aborted;
					if (
						!record.plain &&
						record.state === "queued" &&
						!slotFree(state, record, sources.limits.maxConcurrent)
					) {
						record.slotKey = `slot-${n}`;
						return {
							status: "sleeping",
							signals: [Slot.key(record.slotKey)],
							until: runtime.now() + POLL_MS,
							checkpoint: { phase: "admit", n: n + 1 },
						};
					}
					record.state = "running";
					delete record.slotKey;
					return { status: "running", checkpoint: { phase: "deliver", n: 0 } };
				}, context);
				if (stale) reconcileLater(open());
			},
			// Enters the conversation in the commit that looks at it: never before its Agent's first input, nor during an
			// interrupt of it, nor once it is archived; a follow-up only into an idle conversation with nothing queued.
			deliver: async (task, runtime, context) => {
				const id = String(task.id);
				let stale = false;
				const { n } = task.state.checkpoint as { n: number };
				const { conversationId, delivery, author, text } = task.input;
				const conversation = Number(conversationId) as ConversationId;
				const target = await runtime.conversation(conversation, context);
				if (!target) return void (await runtime.commit(() => ({ status: "running", checkpoint: gone() }), context));
				await runtime.commit(async (tx) => {
					const state = await stateIn(tx);
					// A first input that ended unsent (faulted too) holds no one back: forgotten before the barrier is read.
					const ended = await dropEnded(tx, state, id);
					if (ended.size > 0) stale = true;
					const record = state.inputs[id];
					if (!record) return aborted;
					const agent = state.agents[record.agentId];
					const settings = sources.settings.value;
					if (
						agent !== undefined &&
						settings?.known === true &&
						settings.conversations.get(conversationKey(conversation))?.archived === true
					)
						return { status: "running", checkpoint: unsent(id) };
					const firstPending = Object.entries(state.inputs).some(
						([other, input]) =>
							other !== id &&
							input.agentId === record.agentId &&
							input.first &&
							input.submissionId === undefined,
					);
					// An ended input's message may still be queued here: `reconcile` withdraws it first, then wakes the gate.
					const blocked =
						ended.has(conversationId) ||
						agent?.interrupting !== undefined ||
						(!record.first && firstPending) ||
						(delivery === "followUp" && !(await idle(tx, conversation)));
					if (blocked) {
						record.gateKey = `gate-${n}`;
						return {
							status: "sleeping",
							signals: [Gate.key(record.gateKey)],
							until: runtime.now() + POLL_MS,
							checkpoint: { phase: "deliver", n: n + 1 },
						};
					}
					const submission = await target.admit(tx, {
						...inputDraft(author, text, []),
						whenBusy: delivery,
						requestId: `tshuw-agents-input-${id}`,
						notify: { taskId: task.id, key: "settled" },
					});
					record.submissionId = Number(submission);
					delete record.gateKey;
					const wakes: [string, "steered" | "gate"][] = [
						...(delivery === "steer" ? [[conversationId, "steered"] as [string, "steered"]] : []),
						...(record.first ? [[conversationId, "gate"] as [string, "gate"]] : []),
					];
					return wakes.length ? { status: "running", checkpoint: { phase: "signal", wakes } } : SETTLED;
				}, context);
				if (stale) reconcileLater(open());
			},
			// After the admit's commit (`wakeAll`): the calls parked until a steer, and the inputs that waited for the first.
			signal: async (task, runtime, context) => {
				const { wakes } = task.state.checkpoint as { wakes: [string, "steered" | "gate"][] };
				const state = await runtime.snapshot(AgentsDoc, context);
				const all = wakes.flatMap(([conversation, kind]) =>
					kind === "steered" ? steerWakes(state, conversation) : gateWakes(state, conversation),
				);
				await wakeAll((change) => runtime.commit(async (tx) => void (await change(tx)), context), all);
				await runtime.commit(() => SETTLED, context);
			},
			settled: async (task, runtime, context) => {
				const settled = await runtime.readSignal(SubmissionSettled, "settled", context);
				if (settled?.kind !== "value") throw new Error("agents: an input woke without its settlement");
				const conversation = Number(task.input.conversationId) as ConversationId;
				await runtime.commit(
					async (tx) => ({
						status: "running",
						checkpoint: { phase: "report", ...(await endedOf(tx, conversation, settled.value)) },
					}),
					context,
				);
			},
			// The result goes to the owner, unless the owner interrupted the input, or the same turn's result went
			// already; then the input ends, and the inputs waiting for its slot or its conversation look again.
			report: async (task, runtime, context) => {
				const id = String(task.id);
				const { phase: _phase, ...ended } = task.state.checkpoint as { phase: "report" } & Ended;
				const { notify } = task.input;
				const notifies = (state: State | undefined) => {
					const record = state?.inputs[id];
					const agent = record && state?.agents[record.agentId];
					return notify !== undefined && !!record && !record.silent && !agent?.notified?.includes(ended.turn);
				};
				const before = await runtime.snapshot(AgentsDoc, context);
				const element = notifies(before)
					? await bound(ended.body, "pi-agents-notification", await runtime.env(context), context)
					: undefined;
				const owner =
					notify === undefined ? undefined : await runtime.conversation(Number(notify) as never, context);
				const settings = sources.settings.value;
				const archived =
					notify !== undefined &&
					settings?.known === true &&
					settings.conversations.get(conversationKey(Number(notify) as never))?.archived === true;
				let wakes: Wake[] = [];
				await runtime.commit(async (tx) => {
					const state = await stateIn(tx);
					const record = state.inputs[id];
					if (notifies(state) && owner && notify !== undefined) {
						// One that goes now and did not before: this phase again, with its text.
						if (!element) return { status: "running", checkpoint: task.state.checkpoint };
						const agent = state.agents[record!.agentId];
						if (agent) agent.notified = [...(agent.notified ?? []), ended.turn].slice(-16);
						const body = element.note === undefined ? element.text : `${element.text}\n\n${element.note}`;
						const author: InputAuthor = {
							kind: "subagent",
							conversation: conversationKey(Number(task.input.conversationId) as never),
							name: task.input.name,
							outcome: ended.outcome,
						};
						const live = await tx.doc(LiveDoc, Number(notify) as never);
						// A stopped owner, or an archived one, takes it without a turn (pd's `decide`; Roam's reports alike).
						const written = archived || (live.run === undefined && live.runFailure?.reason === "aborted");
						const draft = inputDraft(author, body, []);
						if (written)
							await owner.admit(tx, {
								type: "write",
								entry: {
									...draft.entry,
									model: [{ role: "user", content: draft.content, timestamp: runtime.now() }],
								},
							} as never);
						else await owner.admit(tx, { ...draft, whenBusy: "steer", requestId: `tshuw-agents-result-${id}` });
					}
					delete state.inputs[id];
					if (record) wakes = endedWakes(state, record);
					return terminal(ended);
				}, context);
				await wake(open(), wakes);
			},
		},
		// Aborted by `interrupt`, with its anchor, or with its owner's background work: only this input stops. It is
		// withdrawn while it waits in the conversation's queue; the run that holds it is the interrupt's to stop.
		abort: async (task, runtime, context) => {
			const record = (await runtime.snapshot(AgentsDoc, context))?.inputs[String(task.id)];
			if (record?.submissionId !== undefined)
				await open()
					?.durable.abortSubmission(record.submissionId as never, context, Number(record.conversationId) as never)
					.catch(() => undefined);
			let wakes: Wake[] = [];
			await runtime.commit(async (tx) => {
				const state = await stateIn(tx);
				const removed = state.inputs[String(task.id)];
				delete state.inputs[String(task.id)];
				if (removed) wakes = endedWakes(state, removed);
				return aborted;
			}, context);
			await wake(open(), wakes);
		},
	});
}

/**
 * Forgets the inputs whose task ended otherwise (a phase that threw ends a task `faulted`, which runs no abort), so
 * they hold no slot, no place in the input limit and no gate; and wakes the inputs that waited on them.
 */
export async function reconcile(open: OpenHarness, context: Context) {
	if (open.closing) return;
	// Their messages still queued are withdrawn first: nobody would report them.
	const ended = await open.durable.commit(async (tx) => {
		const state = await stateIn(tx);
		const found: [string, InputRecord][] = [];
		for (const [id, input] of Object.entries(state.inputs)) {
			const record = await tx.task(Number(id) as never);
			if (record === undefined || record.state.status === "terminal") found.push([id, { ...input }]);
		}
		return found;
	}, context);
	// One whose withdrawal failed stays, for the next reconcile.
	const kept = new Set<string>();
	for (const [id, input] of ended)
		if (input.submissionId !== undefined)
			await open.durable
				.abortSubmission(input.submissionId as never, context, Number(input.conversationId) as never)
				.catch(() => kept.add(id));
	const wakes = await open.durable.commit(async (tx) => {
		const state = await stateIn(tx);
		const found: Wake[] = [];
		for (const rootId of await dropEndedWaits(tx, state)) found.push(...slotWakes(state, rootId));
		for (const [id] of ended) {
			const input = state.inputs[id];
			if (input === undefined || kept.has(id)) continue;
			delete state.inputs[id];
			found.push(...endedWakes(state, input));
		}
		return found;
	}, context);
	await wake(open, wakes, context);
}

/**
 * Forgets, in a commit before its first table write, the inputs other than `keep` whose task ended otherwise (a phase
 * that threw ends `faulted` and runs no abort), so they hold no slot and no place in the input limit.
 */
export async function dropEnded(tx: Tx, state: State, keep?: string): Promise<Set<string>> {
	const submitted = new Set<string>();
	for (const [id, input] of Object.entries(state.inputs)) {
		if (id === keep) continue;
		const record = await tx.task(Number(id) as never);
		if (record !== undefined && record.state.status !== "terminal") continue;
		// One with a submission is `reconcile`'s, which withdraws its message first: the caller schedules it.
		if (input.submissionId !== undefined) submitted.add(input.conversationId);
		else delete state.inputs[id];
	}
	return submitted;
}

/**
 * Forgets the waits whose call ended without its `cancel` (a park the harness refused, a call that faulted), so they
 * hold no slot away and reserve none; answers the trees they were in. Reads before the commit's first table write.
 */
export async function dropEndedWaits(tx: Tx, state: State): Promise<Set<string>> {
	const trees = new Set<string>();
	for (const [id, wait] of Object.entries(state.waits ?? {})) {
		const record = await tx.task(Number(id) as never);
		if (record !== undefined && record.state.status !== "terminal") continue;
		delete state.waits![id];
		delete state.parks[id];
		trees.add(wait.rootId);
	}
	return trees;
}

/** Schedules `reconcile` in the background (`dropEnded` found an ended input with a submission). */
export function reconcileLater(open: OpenHarness | undefined) {
	if (open !== undefined) void reconcile(open, BACKGROUND_CONTEXT).catch(() => undefined);
}

/** An input to an Agent archived before it went in: it ends unsent, as a stop, a report of its own. */
const unsent = (id: string): { phase: "report" } & Ended => ({
	phase: "report",
	status: "cancelled",
	outcome: "stopped",
	body: CANCELLED_BY_USER,
	turn: `unsent ${id}`,
});

/** An input whose Agent's conversation is gone: it fails, with the general failure text. */
const gone = (): { phase: "report" } & Ended => ({
	phase: "report",
	status: "failed",
	outcome: "failed",
	body: NO_ANSWER,
	turn: "gone",
});

/**
 * Whether a follow-up may enter `conversation` now, read in `tx`: no run, and nothing queued, unless what is queued
 * stayed after a run that failed or was stopped (Durable keeps kept inputs, a steer of ours among them, for the next
 * input, so waiting for them to go would wait for ever: the follow-up then joins them, as a person's next message would).
 */
export async function idle(tx: Tx, conversation: ConversationId): Promise<boolean> {
	const live = await tx.doc(LiveDoc, conversation);
	if (live.run !== undefined) return false;
	const queued = (await tx.doc(InboxDoc, conversation)).items.some((item) => item.mode !== "write");
	return !queued || live.runFailure !== undefined;
}

/** Whether the session's settings name conversation `key` now. */
const isNamed = (sources: Sources, key: ConversationKey) => {
	const now = sources.settings.value;
	return now?.known === true && now.conversations.get(key)?.name !== undefined;
};

/** How long after its spawn an Agent's first input waits for the session's registry to name it. */
const REGISTER_MS = 60_000;

/**
 * Waits up to `ms` until the session's registry names conversation `key`, then until the harness applied the
 * settings; false when the time ran out first.
 */
async function registered(sources: Sources, key: ConversationKey, ms: number, context: Context): Promise<boolean> {
	const named = (now: SessionSettings | undefined | null) =>
		now?.known === true && now.conversations.get(key)?.name !== undefined;
	if (!named(sources.settings.value)) {
		const deadline = AbortSignal.timeout(Math.max(0, ms));
		const signal = context.abortSignal ? AbortSignal.any([context.abortSignal, deadline]) : deadline;
		try {
			await until(sources.settings, named, { ...context, abortSignal: signal } as Context);
		} catch (error) {
			if (!deadline.aborted || context.abortSignal?.aborted) throw error;
			return false;
		}
	}
	await sources.harness.value!.ready(context);
	return true;
}
