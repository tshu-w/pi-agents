// Who an Agent is, which Agents it sees, and their state (pd's view.ts on Roam). A session has one tree: its root, the
// caller's top-level conversation (named `main`, as Roam names it), and the Agents under it.

import type { Context } from "@earendil-works/pi-roam/v1";
import { conversationKey, INPUT_ENTRY, inputAuthor } from "@earendil-works/pi-roam/v1/harness";
import { AgentDoc, type ConversationId, LiveDoc, type ToolExecutionApi } from "@earendil-works/pi-roam/v1/worker";
import type { KnownSettings, OpenHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { AgentsDoc, emptyState, flatten, label, ownedAgentOf, type State, shortId, textOf } from "./state.ts";
import { ambiguousName } from "./text.ts";

export type AgentState = "running" | "waiting" | "queued" | "idle";
export type Entry = {
	id: string;
	name: string;
	ownerId?: string;
	conversationId: string;
	state: AgentState;
	cwd: string;
	model?: string;
	/** Another session's main agent (`Roots`): its id is the session's. */
	root?: true;
};
/** The caller: its Agent id, its name, its owner, and the root of its tree. */
export type Self = { id: string; name: string; ownerId?: string; rootId: string; conversationId: string };

/** The root's name, as Roam names the main conversation. */
export const ROOT_NAME = "main";

export async function readState(api: Pick<ToolExecutionApi, "snapshot">, context: Context): Promise<State> {
	return (await api.snapshot(AgentsDoc, context)) ?? emptyState();
}

/** The Agent of a conversation: an owned one, or else the root of a tree, its conversation. */
export function selfOf(state: State, conversationId: string): Self {
	const owned = ownedAgentOf(state, conversationId);
	if (owned) return { id: owned[0], ...owned[1], conversationId };
	return { id: conversationId, name: ROOT_NAME, rootId: conversationId, conversationId };
}

/** The Agents the caller sees: its tree's root, then the Agents of its tree not archived in the session's registry. */
export async function visible(
	api: Pick<ToolExecutionApi, "snapshot" | "models">,
	open: OpenHarness,
	settings: KnownSettings,
	state: State,
	self: Self,
	context: Context,
): Promise<Entry[]> {
	const records = [
		{ id: self.rootId, name: ROOT_NAME, conversationId: self.rootId } as {
			id: string;
			name: string;
			ownerId?: string;
			conversationId: string;
		},
	];
	for (const [id, agent] of Object.entries(state.agents)) {
		if (agent.rootId !== self.rootId) continue;
		// Listed once the session's registry has it (its spawn applied), until it is archived.
		const own = settings.conversations.get(conversationKey(Number(agent.conversationId) as ConversationId));
		if (own?.name === undefined || own.archived) continue;
		records.push({ id, name: agent.name, ownerId: agent.ownerId, conversationId: agent.conversationId });
	}
	return Promise.all(
		records.map(async (record) => {
			const id = Number(record.conversationId) as ConversationId;
			const [agent, live, location] = await Promise.all([
				api.snapshot(AgentDoc, id, context),
				api.snapshot(LiveDoc, id, context),
				open.location(conversationKey(id), context),
			]);
			const model = agent?.model && modelLabel(api.models, agent.model, agent.thinkingLevel);
			return {
				...record,
				state: stateOf(state, record.id, live?.run !== undefined),
				cwd: location?.folder ?? agent?.cwd ?? "",
				...(model && { model }),
			} satisfies Entry;
		}),
	);
}

/**
 * An Agent's state: `running` on a run or with a running input (`waiting` while it is in a `wait`); `queued` with inputs waiting for a slot; `waiting`
 * while inputs it sent to its own Agents have not ended (their results come back to it); else `idle`.
 */
export function stateOf(state: State, id: string, busy: boolean): AgentState {
	const inputs = Object.values(state.inputs).filter((input) => input.agentId === id && state.agents[id]);
	if (busy || inputs.some((input) => input.state === "running")) {
		// In a `wait` (pi-agents: a turn whose Agent waits).
		const conversation = state.agents[id]?.conversationId ?? id;
		return Object.values(state.waits ?? {}).some((wait) => wait.conversationId === conversation)
			? "waiting"
			: "running";
	}
	if (inputs.length) return "queued";
	if (Object.values(state.inputs).some((input) => input.ownerId === id && !input.silent)) return "waiting";
	return "idle";
}

/** Resolves an id, a name, or a unique id prefix among the visible Agents. */
export function resolve(entries: Entry[], target: string, others: readonly string[] = []): Entry {
	if (!target) throw new Error(`No visible Agent matches "${target}". Use \`list\` to find Agents.`);
	const byId = entries.find((entry) => entry.id === target);
	if (byId) return byId;
	const named = entries.filter((entry) => entry.name === target);
	if (named.length > 1)
		throw new Error(
			ambiguousName(
				target,
				named.map(({ id }) => id),
			),
		);
	let matches = named;
	if (matches.length === 0) matches = entries.filter((entry) => entry.id.startsWith(target));
	if (matches.length === 0) throw new Error(`No visible Agent matches "${target}". Use \`list\` to find Agents.`);
	// A prefix the caller's own id also starts with names it too (its own session id, not an entry here).
	const also =
		named.length === 0 ? others.filter((id) => id.startsWith(target) && !matches.some((m) => m.id === id)) : [];
	if (matches.length > 1 || also.length > 0) {
		const ids = [...entries.map((entry) => entry.id), ...others];
		throw new Error(
			`"${target}" matches several Agents:\n${matches.map((entry) => entryLine(entry, ids)).join("\n")}${also.map((id) => `\n${shortId(id, ids)}  (the caller)`).join("")}\n\nRetry with a longer ID prefix.`,
		);
	}
	return matches[0]!;
}

export const entryLine = (entry: Entry, ids: Iterable<string>, model?: string) =>
	`${label(entry, ids)}  ${entry.state}  ${model ? `${model}  ` : ""}${entry.cwd}`;

/** An Agent's whole history, oldest first (fork-aware: a fork's history before its fork point is its source's). */
export async function history(open: OpenHarness, conversationId: string, context: Context): Promise<HistoryEntry[]> {
	const conversation = await open.durable.conversation(Number(conversationId) as ConversationId, context);
	if (!conversation) throw Object.assign(new Error("not found"), { name: "NotFound" });
	const items: HistoryEntry[] = [];
	let cursor: Parameters<typeof conversation.entries>[2];
	do {
		const page = await conversation.entries({ order: "ascending" }, 500, cursor, context);
		items.push(...(page.items as unknown as HistoryEntry[]));
		cursor = page.next;
	} while (cursor);
	return items;
}

export type HistoryEntry = {
	id: number;
	kind: string;
	data?: unknown;
	model?: { role: string; content: unknown; timestamp?: number; stopReason?: string }[];
};

/** A person's input: Roam's input entry by a person, or Durable's own user entry. */
export const isUser = (entry: HistoryEntry) =>
	entry.kind === "pi.user" || (entry.kind === INPUT_ENTRY && inputAuthor(entry)?.kind === "person");
/** An input from an Agent, or a report: Roam's input entry by another conversation. */
const isAgentInput = (entry: HistoryEntry) => entry.kind === INPUT_ENTRY && !isUser(entry);

/** The said text of an input, without the sender block Roam puts first. */
export const saidOf = (content: unknown) =>
	Array.isArray(content)
		? textOf(content.filter((block) => !(block?.type === "text" && String(block.text).startsWith("<sender "))))
		: textOf(content);

const formatTime = (time: number) => {
	const date = new Date(time);
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
};
const cut = (text: string) => {
	const flat = flatten(text);
	return flat.length > 120 ? `${flat.slice(0, 120)}…` : flat;
};

type Text = { time: number; text: string; request: boolean };

/** The texts a query matches in a conversation, oldest first: summaries, a person's inputs, and Agents' inputs. */
function texts(entries: HistoryEntry[]): Text[] {
	return entries.flatMap((entry): Text[] => {
		const message = entry.model?.[0];
		const time = message?.timestamp ?? 0;
		if (entry.kind === "pi.compaction") return [{ time, text: textOf(message?.content), request: false }];
		if (isUser(entry) || isAgentInput(entry)) {
			const text = saidOf(message?.content);
			return text ? [{ time, text, request: true }] : [];
		}
		return [];
	});
}

/** A reply's last block other than thinking: a tool call as `name(argument=value, …)`, or text as its last line. */
function activityOf(message: HistoryEntry["model"] extends (infer M)[] | undefined ? M | undefined : never) {
	const content = Array.isArray(message?.content)
		? (message.content as { type: string; [key: string]: unknown }[])
		: [];
	for (const block of [...content].reverse()) {
		if (block.type === "toolCall")
			return `${block.name}(${Object.entries((block.arguments as object) ?? {})
				.map(([key, value]) => `${key}=${JSON.stringify(value)}`)
				.join(", ")})`;
		if (block.type === "text" && String(block.text).trim()) return String(block.text).trim().split("\n").at(-1);
	}
}

function latestActivity(entries: HistoryEntry[]): { time: number; text: string } | undefined {
	for (const entry of [...entries].reverse()) {
		if (entry.kind !== "pi.assistant") continue;
		const text = activityOf(entry.model?.[0]);
		if (text) return { time: entry.model![0]!.timestamp ?? 0, text };
	}
}

/**
 * When idle, an Agent's latest answer; otherwise its latest activity, or its latest request, marked as input, if that
 * is newer.
 */
function preview(entry: Entry, all: HistoryEntry[]): { time: number; excerpt: string } | undefined {
	const last = all.findLast((item) => item.kind === "pi.assistant")?.model?.[0];
	if (entry.state === "idle" && last?.stopReason === "stop" && textOf(last.content).trim())
		return { time: last.timestamp ?? 0, excerpt: cut(textOf(last.content)) };
	const request = texts(all).findLast((text) => text.request);
	const activity = latestActivity(all);
	if (activity && !(request && request.time > activity.time))
		return { time: activity.time, excerpt: cut(activity.text) };
	return request && { time: request.time, excerpt: `input: ${cut(request.text)}` };
}

const detailLine = (detail: { time: number; excerpt: string } | undefined) =>
	detail ? `\n  ${formatTime(detail.time)}  ${detail.excerpt}` : "";

/**
 * The Agents `list` shows, with their lines: without a query, every Agent, with its preview; with one, the Agents whose
 * id, name, cwd, or history matches, latest match first, with its excerpt.
 */
export async function listItems(
	entries: Entry[],
	query: string | undefined,
	read: (entry: Entry) => Promise<HistoryEntry[]>,
): Promise<{ entry: Entry; line: (ids: Iterable<string>) => Promise<string> }[]> {
	const groups = query?.trim()
		? query
				.toLowerCase()
				.split("|")
				.map((group) => group.trim().split(/\s+/).filter(Boolean))
				.filter((group) => group.length)
		: undefined;
	if (!groups)
		return entries.map((entry) => ({
			entry,
			line: async (ids) => `${entryLine(entry, ids, entry.model)}${detailLine(preview(entry, await read(entry)))}`,
		}));
	const match = (text: string) => groups.find((terms) => terms.every((term) => text.toLowerCase().includes(term)));
	const items: { entry: Entry; detail?: { time: number; excerpt: string }; time: number }[] = [];
	for (const entry of entries) {
		let latest: { time: number; excerpt: string } | undefined;
		for (const text of texts(await read(entry))) {
			const terms = match(text.text);
			if (!terms || (latest && text.time < latest.time)) continue;
			const flat = text.text.replace(/\s+/g, " ");
			const index = Math.max(0, flat.toLowerCase().indexOf(terms[0]!));
			const start = Math.max(0, index - 40);
			const end = Math.min(flat.length, index + terms[0]!.length + 80);
			latest = {
				time: text.time,
				excerpt: `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`,
			};
		}
		if (latest) items.push({ entry, detail: latest, time: latest.time });
		else if (match([entry.id, entry.name, entry.cwd].join("\n"))) items.push({ entry, time: 0 });
	}
	items.sort((a, b) => b.time - a.time);
	return items.map(({ entry, detail }) => ({
		entry,
		line: async (ids) => `${entryLine(entry, ids, entry.model)}${detailLine(detail)}`,
	}));
}

/**
 * A model as pi-agents' list shows it, `provider/model:level` (the level only for a reasoning model): the provider by
 * its name (Roam's provider id is its thing's id; the worker's provider is named as people know it).
 */
export function modelLabel(
	models: Pick<ToolExecutionApi["models"], "getModel" | "getProvider">,
	model: { provider: string; modelId: string },
	thinkingLevel: string | undefined,
): string {
	const provider = models.getProvider(model.provider)?.name ?? model.provider;
	const thinks = models.getModel(model.provider, model.modelId)?.reasoning;
	return `${provider}/${model.modelId}${thinks && thinkingLevel ? `:${thinkingLevel}` : ""}`;
}
