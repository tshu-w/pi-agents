import type { ImageContent, Usage } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Truncation } from "../output.ts";
import type { Programs } from "../programs/programs.ts";
import type { Agents } from "./agents.ts";
import { TreeScheduler } from "./scheduler.ts";

export const MESSAGE_TYPE = "pi-agents";
export const TREE_ENTRY = "pi-agents-tree";

export type AgentState = "running" | "waiting" | "queued" | "idle";
export type Delivery = "followUp" | "steer" | "write";

export interface AgentNode {
	id: string;
	rootId: string;
	scopeId: string;
	ownerId?: string;
	program?: boolean;
	background?: boolean;
	createdAt?: string;
	spent?: Spend;
	name(): string | undefined;
	cwd(): string;
	busy(): boolean;
	extensionsBusy?(): boolean;
	sessionFile(): string | undefined;
	/** Its Session's entries as they are now, and those of its current branch. */
	conversation?(): { entries: any[]; branch: any[] };
	model?(): string | undefined;
	agents: Agents;
	programs?: Programs;
	receive(text: string, delivery: Delivery, messageId?: string, sender?: Sender, notice?: Notice): void;
	stopped?: boolean;
}

export interface Entry {
	id: string;
	name?: string;
	ownerId?: string;
	cwd: string;
	state: AgentState;
	sessionFile?: string;
	createdAt?: string;
	remote?: boolean;
	model?: string;
}

interface Shared {
	scheduler: TreeScheduler;
	nodes: Map<string, AgentNode>;
	listeners?: Set<() => void>;
	work?: Map<symbol, string>;
	rootIds?: string[];
}

const shared = ((globalThis as Record<symbol, unknown>)[Symbol.for("pi-agents:runtime")] ??= {
	scheduler: new TreeScheduler(),
	nodes: new Map(),
}) as Shared;
Object.setPrototypeOf(shared.scheduler, TreeScheduler.prototype);
const listeners = shared.listeners ??= new Set();
const work = shared.work ??= new Map();

export const nodes = shared.nodes;
export const scheduler = shared.scheduler;

export function onTreeChange(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function treeChanged(): void {
	for (const listener of listeners) listener();
}

export function trackTreeWork(rootId: string): () => void {
	const token = Symbol(rootId);
	work.set(token, rootId);
	treeChanged();
	return () => {
		if (work.delete(token)) treeChanged();
	};
}

export interface Spend {
	cost: number;
	tokens: number;
	unpriced: boolean;
}

export function addSpend(spend: Spend, usage: Usage): void {
	spend.cost += usage.cost.total;
	spend.tokens += usage.input + usage.output;
	if (usage.cost.total === 0 && usage.input + usage.output + usage.cacheRead + usage.cacheWrite > 0) spend.unpriced = true;
}

export function addProgramSpend(ownerId: string, usage: Usage): void {
	for (let node = shared.nodes.get(ownerId); node; node = node.ownerId === undefined ? undefined : shared.nodes.get(node.ownerId)) {
		if (node.spent) addSpend(node.spent, usage);
	}
}

export function programsOf(node: AgentNode): AgentNode[] {
	return [...shared.nodes.values()]
		.filter((program) => program.program && program.ownerId === node.id)
		.sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
}

export type Task = { entry: Entry; owner: AgentNode; tasks: Task[] } | { program: AgentNode; tasks: Task[] };

export function tasksOf(node: AgentNode): Task[] {
	const tasks: Array<{ at: string; task: Task }> = node.agents.owned().map((entry) => {
		const loaded = shared.nodes.get(entry.id);
		return { at: entry.createdAt ?? "", task: { entry: { ...entry, ownerId: node.id }, owner: node, tasks: loaded ? tasksOf(loaded) : [] } };
	});
	for (const program of programsOf(node)) {
		const under = tasksOf(program);
		if (program.background || under.length > 0) tasks.push({ at: program.createdAt ?? "", task: { program, tasks: under } });
	}
	return tasks.sort((a, b) => a.at.localeCompare(b.at)).map(({ task }) => task);
}

export function taskLive(task: Task): boolean {
	return "program" in task ? task.program.background === true : task.entry.state !== "idle";
}

export function liveWork(node: AgentNode): number {
	const count = (tasks: Task[]): number => tasks.reduce((sum, task) => sum + Number(taskLive(task)) + count(task.tasks), 0);
	return count(tasksOf(node));
}

/** `Program <short ID>`, unique among its caller's running Programs. */
export function programLabel(program: AgentNode): string {
	const owner = program.ownerId === undefined ? undefined : shared.nodes.get(program.ownerId);
	return `Program ${shortId(program.id, owner ? programsOf(owner).map((other) => other.id) : [])}`;
}

/** The shortest prefix of `id`, at least 8 characters, that none of the other `ids` starts with. */
export function shortId(id: string, ids: Iterable<string>): string {
	let length = Math.min(8, id.length);
	for (const other of ids) {
		while (other !== id && length < id.length && other.startsWith(id.slice(0, length))) length++;
	}
	return id.slice(0, length);
}

/** An Agent's name and short ID among `ids`, the IDs of the Agents visible to the reader. */
export function label(agent: { id: string; name?: string }, ids: Iterable<string>): string {
	const id = shortId(agent.id, ids);
	return agent.name ? `${agent.name} (${id})` : id;
}

export function entryLine(entry: Entry, ids: Iterable<string>, model?: string): string {
	return `${label(entry, ids)}  ${entry.state}  ${model ? `${model}  ` : ""}${entry.cwd}`;
}

/** A model as Pi's `--model` takes it: `provider/modelId`, with `:thinkingLevel` for a model that thinks. */
export function modelLabel(provider: string, modelId: string, thinkingLevel?: string): string {
	return `${provider}/${modelId}${thinkingLevel ? `:${thinkingLevel}` : ""}`;
}

export function rememberRoots(ids: string[]): void {
	shared.rootIds = ids;
}

export function visibleIds(scopeId: string, root: boolean): string[] {
	const ids = treeEntries(scopeId).map((entry) => entry.id);
	return root ? [...ids, ...(shared.rootIds ?? [])] : ids;
}

function recipientIds(target: Entry): string[] {
	if (target.ownerId === undefined) return visibleIds(target.id, true);
	const owner = shared.nodes.get(target.ownerId);
	return visibleIds(owner?.program ? target.id : owner?.scopeId ?? target.id, false);
}

export interface TreeMetadata {
	rootId: string;
	ownerId: string;
	scopeId?: string;
}

export function treeMetadata(ctx: ExtensionContext): TreeMetadata | undefined {
	let metadata: TreeMetadata | undefined;
	for (const entry of ctx.sessionManager.getEntries()) {
		if (entry.type === "custom" && entry.customType === TREE_ENTRY) metadata = entry.data as typeof metadata;
	}
	return metadata;
}

export function treeEntries(scopeId: string): Entry[] {
	const root = shared.nodes.get(scopeId);
	if (!root) return [];
	const owned = root.ownerId === undefined ? undefined : shared.nodes.get(root.ownerId)?.agents.owned().find((agent) => agent.id === root.id);
	const entries: Entry[] = root.program ? [] : [owned ? { ...owned, ownerId: root.ownerId } : {
		id: root.id,
		name: root.name(),
		cwd: root.cwd(),
		state: root.busy() ? (root.agents.waiting > 0 ? "waiting" : "running") : treeIdle(root.rootId) ? "idle" : "waiting",
		sessionFile: root.sessionFile(),
	}];
	const visit = (node: AgentNode) => {
		for (const agent of node.agents.owned()) {
			entries.push({ ...agent, ownerId: node.id });
			const loaded = shared.nodes.get(agent.id);
			if (loaded) visit(loaded);
		}
	};
	visit(root);
	return entries;
}

export function resolveTarget(scopeId: string, target: string): Entry {
	return resolveIn(treeEntries(scopeId), target);
}

/** Resolves an ID, a name, or a unique ID prefix among the given visible Agents. */
export function resolveIn(entries: Entry[], target: string): Entry {
	const byId = entries.find((entry) => entry.id === target);
	if (byId) return byId;
	let matches = entries.filter((entry) => entry.name === target);
	if (matches.length === 0) matches = entries.filter((entry) => entry.id.startsWith(target));
	if (matches.length === 0) throw new Error(`No visible Agent matches "${target}". Use list to find Agents.`);
	if (matches.length > 1) {
		const ids = entries.map((entry) => entry.id);
		throw new Error(`"${target}" matches several Agents:\n${matches.map((entry) => entryLine(entry, ids)).join("\n")}\n\nRetry with a longer ID prefix.`);
	}
	return matches[0]!;
}

/** A result a notification carries, as it shows: a Program has no name, and may have a wall time. */
export interface NotifiedResult extends Partial<Truncation> {
	name?: string;
	id: string;
	status: string;
	seconds?: number;
	/** The text kept within Pi's output limits, and the notice naming the file with the rest. */
	body: string;
	notice?: string;
}

/** What a notification carries: its results, and their images. */
export interface Notice {
	results: NotifiedResult[];
	images?: ImageContent[];
}

export function deliver(
	from: { id: string; name?: string } | undefined,
	target: Entry,
	delivery: Delivery,
	body: string,
	notice?: Notice,
): { queued: boolean } {
	const fromOwner = from !== undefined && target.ownerId === from.id;
	const ids = recipientIds(target);
	const text = from === undefined ? body : messageText(from, fromOwner, delivery, body, ids);
	const by = from && sender(from, ids);
	if (target.ownerId === undefined) {
		const node = shared.nodes.get(target.id);
		if (!node) throw new Error(`${label(target, ids)} is offline.`);
		node.receive(text, delivery, undefined, by, notice);
		return { queued: false };
	}
	const owner = shared.nodes.get(target.ownerId);
	if (!owner) throw new Error(`${label(target, ids)} is offline.`);
	return owner.agents.accept(target.id, text, delivery, { fromOwner, notice, sender: by });
}

export const MESSAGE_TAG = "agent-message";
export const OFFLINE_RESULT = "Interrupted because you went offline.";
export const CANCELLED_BY_USER = "Cancelled by the user.";
export const CANCELLED_BY_OWNER = "Cancelled by its owner.";
const REPLY_NOTE = ' note="The sender does not see your answer; use send to reply"';
// The note older messages carry.
const OLD_REPLY_NOTE = ' note="Reply with send"';

/** The sender of a message as its element names it: its name and its short ID among the recipient's visible Agents. */
export interface Sender {
	id: string;
	name?: string;
}

export function sender(from: { id: string; name?: string }, ids: Iterable<string>): Sender {
	return { id: shortId(from.id, ids), ...(from.name === undefined ? {} : { name: from.name }) };
}

/** The element a sender's message opens with, naming the sender as `agent-result` names its Agent. */
function messageOpen({ id, name }: Sender): string {
	return `<${MESSAGE_TAG}${name === undefined ? "" : ` name="${name}"`} id="${id}"`;
}

/** A message in an element naming its sender; an input from a sender other than the owner notes that the sender does not see its answer. */
export function messageText(from: { id: string; name?: string }, fromOwner: boolean, delivery: Delivery, body: string, ids: Iterable<string>): string {
	const note = !fromOwner && delivery !== "write" ? REPLY_NOTE : "";
	return `${messageOpen(sender(from, ids))}${note}>\n${body}\n</${MESSAGE_TAG}>`;
}

export function messageBody(text: string, sender: Sender): string | undefined {
	const open = messageOpen(sender);
	const close = `\n</${MESSAGE_TAG}>`;
	const header = [`${open}>\n`, `${open}${REPLY_NOTE}>\n`, `${open}${OLD_REPLY_NOTE}>\n`].find((start) => text.startsWith(start));
	return header && text.length >= header.length + close.length && text.endsWith(close) ? text.slice(header.length, -close.length) : undefined;
}

/** `notes`: what the text ends with for the model alone, each after a blank line, which clients leave out. */
export function customMessage(text: string, delivery: Delivery, { messageId, user, sender, notice, notes }: { messageId?: string; user?: boolean; sender?: Sender; notice?: Notice; notes?: string[] } = {}) {
	return {
		customType: MESSAGE_TYPE,
		content: notice?.images?.length ? [{ type: "text" as const, text }, ...notice.images] : text,
		display: true,
		details: { delivery, ...(messageId ? { messageId } : {}), ...(user ? { user } : {}), ...(sender ? { sender } : {}), ...(notice ? { results: notice.results } : {}), ...(notes?.length ? { notes } : {}) },
	};
}

export function messageParts({ content, details }: { content: string | Array<{ type: string }>; details: { user?: boolean; sender?: Sender; results?: NotifiedResult[] } }) {
	const parts = typeof content === "string" ? [{ type: "text", text: content }] : content;
	const text = parts.flatMap((part) => part.type === "text" ? [(part as { text: string }).text] : []).join("\n");
	const images = parts.filter((part) => part.type === "image") as ImageContent[];
	const notice = details.results && { results: details.results, ...(images.length ? { images } : {}) };
	return { text, user: details.user, sender: details.sender, ...(notice ? { notice } : {}) };
}

export function receivedMessageIds(ctx: ExtensionContext): string[] {
	return ctx.sessionManager.getEntries().flatMap((entry) =>
		entry.type === "custom_message" && entry.customType === MESSAGE_TYPE && typeof (entry.details as { messageId?: unknown })?.messageId === "string"
			? [(entry.details as { messageId: string }).messageId]
			: []);
}

export function treeIdle(rootId: string): boolean {
	return shared.scheduler.outstanding(rootId) === 0 &&
		![...work.values()].includes(rootId) &&
		![...shared.nodes.values()].some((node) => node.rootId === rootId &&
			(node.agents.live() || (node.ownerId !== undefined && node.extensionsBusy?.())));
}
