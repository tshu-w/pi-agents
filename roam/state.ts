// What the plugin keeps in the session's Durable: its Agents, the inputs it carries to them, and the tasks parked until
// a steer reaches their conversation; and how Agents are named and addressed (pd's common.ts and format.ts).

import { obj } from "@earendil-works/pi-roam/v1";
import { defineDoc, defineSignal, type Tx } from "@earendil-works/pi-roam/v1/worker";

/**
 * An owned Agent: its conversation, its name (its row's in the session's registry), its owner (an Agent's id, or the
 * root conversation's), the conversation nearest above it, the root of its tree, the task that owns its conversation,
 * and the latest turns whose results its owner got (`notified`), so inputs a turn ended alike share one notification.
 */
export type AgentRecord = {
	conversationId: string;
	name: string;
	ownerId: string;
	ownerConversationId: string;
	rootId: string;
	anchor: number;
	createdAt: number;
	notified?: string[];
	/** `addAgent` answered: the registry has it, whatever the worker's settings show yet. */
	registered?: true;
	/** The id of an `interrupt` under way (finished after a restart): inputs wait until it is done. */
	interrupting?: string;
};

/**
 * An input carried to an Agent that has not ended, keyed by its task: `queued` for a slot of its tree, or `running`
 * (holding its Agent's slot); `gateKey` while a follow-up waits for its Agent's turn to end; `silent` once its owner
 * interrupted it, which gets no result.
 */
export type InputRecord = {
	agentId: string;
	ownerId: string;
	rootId: string;
	conversationId: string;
	state: "queued" | "running";
	createdAt: number;
	slotKey?: string;
	gateKey?: string;
	submissionId?: number;
	/** A spawn's first input: until it enters (or ends), no other input of its Agent does. */
	first?: true;
	silent?: true;
	/** Stopped by its owner's `interrupt`: no result, and the interrupt aborts its task (also after a restart). */
	interrupted?: true;
	/** An input to the root of the tree: no slot, no result, outside the input limit. */
	plain?: true;
};

/**
 * A `wait` call parked, keyed by its task: its caller (conversation, Agent id, tree), the Agents it waits for, the key
 * of its wake; `suspended` while an owned Agent waits without its slot, `resume` the key it waits on to take it back.
 */
export type WaitRecord = {
	conversationId: string;
	ownerId: string;
	rootId: string;
	targets: string[];
	key: string;
	suspended?: true;
	resume?: string;
};

export type State = {
	agents: Record<string, AgentRecord>;
	inputs: Record<string, InputRecord>;
	/** Tasks parked until a steer reaches a conversation: the conversation by task. */
	parks: Record<string, string>;
	/** Parked `wait` calls (absent in a state written before R3). */
	waits?: Record<string, WaitRecord>;
};

export const AgentsDoc = defineDoc<State>({
	kind: "tshuw.agents.state",
	version: 1,
	scope: "session",
	initial: () => ({ agents: {}, inputs: {}, parks: {} }),
	checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
});

/** Wakes an input queued for a slot. */
export const Slot = defineSignal({ name: "tshuw.agents.slot", version: 1, schema: obj({}) });
/** Wakes a follow-up waiting for its Agent's turn to end. */
export const Gate = defineSignal({ name: "tshuw.agents.gate", version: 1, schema: obj({}) });
/** Wakes a `wait` once an input of its caller's Agents ended. */
export const Waited = defineSignal({ name: "tshuw.agents.waited", version: 1, schema: obj({}) });
/** Wakes a task parked until a steer reaches its conversation (pd's `Steered`). */
export const Steered = defineSignal({ name: "tshuw.agents.steered", version: 1, schema: obj({}) });
export const STEER_KEY = "steer";

export const stateIn = (tx: Tx) => tx.doc(AgentsDoc);

/** The anchors this worker process is registering (`addAgent` under way): the orphan sweep leaves them. */
export const registering = new Set<number>();

export const emptyState = (): State => ({ agents: {}, inputs: {}, parks: {} });

/** A signal to deliver: the task, the signal, its key. */
export type Wake = readonly [taskId: string, token: typeof Slot, key: string];

/**
 * Delivers `wakes`, one commit each: `tx.signal` reads its task's table, which Durable refuses after a commit's first
 * table write, also another signal's (as Roam's subagents signal, one commit per signal). A signal waits for its task to
 * sleep on it, so a wake delivered before the task sleeps is not lost.
 */
export async function wakeAll(
	commit: (change: (tx: Tx) => Promise<undefined>) => Promise<unknown>,
	wakes: readonly Wake[],
) {
	for (const [taskId, token, key] of wakes)
		await commit(async (tx) => {
			await tx.signal(Number(taskId) as never, token, key, {});
			return undefined;
		});
}

/** The tasks parked until a steer reaches `conversationId` (pd's `Steered`). */
export const steerWakes = (state: State | undefined, conversationId: string): Wake[] =>
	Object.entries(state?.parks ?? {})
		.filter(([, conversation]) => conversation === conversationId)
		// A wait parks on a key of its own each time (a woken key is spent); other parked calls on `STEER_KEY`.
		.map(([taskId]) => [taskId, Steered, state?.waits?.[taskId]?.key ?? STEER_KEY]);

/** The inputs of a tree queued for a slot, and its waits that ended and take their slot back. */
export const slotWakes = (state: State | undefined, rootId: string): Wake[] => [
	...Object.entries(state?.waits ?? {})
		.filter(([, wait]) => wait.rootId === rootId && wait.resume !== undefined)
		.map(([taskId, wait]): Wake => [taskId, Slot, wait.resume!]),
	...Object.entries(state?.inputs ?? {})
		.filter(([, input]) => input.rootId === rootId && input.state === "queued" && input.slotKey)
		.map(([taskId, input]): Wake => [taskId, Slot, input.slotKey!]),
];

/** The parked waits of Agent (or root) `ownerId`: one of its inputs ended. */
export const waitWakes = (state: State | undefined, ownerId: string): Wake[] =>
	Object.entries(state?.waits ?? {})
		.filter(([, wait]) => wait.ownerId === ownerId && wait.resume === undefined)
		.map(([taskId, wait]) => [taskId, Waited, wait.key]);

/** What an ended input wakes: its tree's slot waiters, its conversation's gate, and its owner's waits. */
export const endedWakes = (
	state: State | undefined,
	input: Pick<InputRecord, "rootId" | "conversationId" | "ownerId">,
) => [...slotWakes(state, input.rootId), ...gateWakes(state, input.conversationId), ...waitWakes(state, input.ownerId)];

/** The inputs waiting at the gate of `conversationId` (its turn, its first input, an interrupt). */
export const gateWakes = (state: State | undefined, conversationId: string): Wake[] =>
	Object.entries(state?.inputs ?? {})
		.filter(([, input]) => input.conversationId === conversationId && input.gateKey !== undefined)
		.map(([taskId, input]) => [taskId, Gate, input.gateKey!]);

import { shortId } from "../core/ids.ts";

export { shortId };

export function label(agent: { id: string; name?: string }, ids: Iterable<string>): string {
	const id = shortId(agent.id, ids);
	return agent.name ? `${agent.name} (${id})` : id;
}

/** The owned Agent a conversation is, with its id; none for a root conversation. */
export const ownedAgentOf = (state: State, conversationId: string) =>
	Object.entries(state.agents).find(([, agent]) => agent.conversationId === conversationId);

/** The text blocks of a message's content, a line apart. */
export const textOf = (content: unknown): string =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? content.flatMap((block) => (block?.type === "text" ? [block.text as string] : [])).join("\n")
			: "";

export const flatten = (text: string) => text.replace(/\s+/g, " ").trim();
