import type { ImageContent, Usage } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Truncation } from "../output.ts";
import type { Programs } from "../programs/programs.ts";
import type { Agents } from "./agents.ts";
import { randomBytes } from "node:crypto";
import { TreeScheduler } from "./scheduler.ts";
import { shortId } from "../../core/ids.ts";
export { shortId };

export const MESSAGE_TYPE = "pi-agents";
export const TREE_ENTRY = "pi-agents-tree";
export const MESSAGE_TAG = "agent-message";
export const OFFLINE_RESULT = "Interrupted because you went offline.";
export const CANCELLED_BY_USER = "Cancelled by the user.";
export const CANCELLED_BY_OWNER = "Cancelled by its owner.";
const REPLY_NOTE = ' note="The sender does not see your answer; use `send` to reply"';
const OWNER_NOTE = ' note="The sender receives your final answer; do not also send it"';
// Notes inputs carried before, which Sessions keep.
const OLD_REPLY_NOTES = [' note="Reply with send"', ' note="The sender does not see your answer; use send to reply"'];

export type AgentState = "running" | "waiting" | "queued" | "idle";
export type Delivery = "followUp" | "steer" | "write";
export interface Spend { cost: number; tokens: number; unpriced: boolean; }
/** `id` is the short ID shown; `fullId`, kept for a root's messages, tells senders apart once others share that prefix. */
export interface Sender { id: string; name?: string; fullId?: string; }
export interface TreeMetadata { rootId: string; ownerId: string; scopeId?: string; }
export interface NotifiedResult extends Partial<Truncation> { name?: string; id: string; status: string; seconds?: number; body: string; notice?: string; }
export interface Notice { results: NotifiedResult[]; images?: ImageContent[]; }
export type Task = { entry: Entry; owner: AgentNode; tasks: Task[] } | { program: AgentNode; tasks: Task[] };

export interface AgentNode {
	id: string; rootId: string; scopeId: string; ownerId?: string;
	program?: boolean; background?: boolean; createdAt?: string; spent?: Spend; stopped?: boolean;
	name(): string | undefined; cwd(): string; busy(): boolean; extensionsBusy?(): boolean;
	/** Whether reports wait for the root's next turn boundary, as a steer would: a `wait` ends for them. */
	heldReports?(): boolean;
	/** The root's turn was stopped: reports held for it arrive as writes, whatever input comes meanwhile. */
	reportsStopped?(): void;
	/** Work extensions run that the model awaits, as commands pi-exec moved to the background past their time limit, by ID. */
	extensionsAwaited?(): string[];
	/** Stops awaited work by ID, without its result starting a run: the input that awaited it was stopped. */
	stopAwaited?(ids: string[]): void;
	sessionFile(): string | undefined; conversation?(): { entries: any[]; branch: any[] }; model?(): string | undefined;
	agents: Agents; programs?: Programs;
	receive(text: string, delivery: Delivery, messageId?: string | string[], sender?: Sender, notice?: Notice): void;
}

export interface Entry {
	id: string; name?: string; ownerId?: string; cwd: string; state: AgentState;
	sessionFile?: string; createdAt?: string; remote?: boolean; model?: string;
}

interface Shared { scheduler: TreeScheduler; nodes: Map<string, AgentNode>; listeners?: Set<() => void>; work?: Map<symbol, string>; rootIds?: string[]; }

const shared = ((globalThis as Record<symbol, unknown>)[Symbol.for("pi-agents:runtime")] ??= {
	scheduler: new TreeScheduler(), nodes: new Map(),
}) as Shared;
Object.setPrototypeOf(shared.scheduler, TreeScheduler.prototype);
const listeners = shared.listeners ??= new Set();
const work = shared.work ??= new Map();

export const nodes = shared.nodes;
export const scheduler = shared.scheduler;
export const onTreeChange = (fn: () => void) => (listeners.add(fn), () => listeners.delete(fn));
export const treeChanged = () => { for (const fn of listeners) fn(); };
export const rememberRoots = (ids: string[]) => { shared.rootIds = ids; };
export const taskLive = (task: Task): boolean => "program" in task ? task.program.background === true : task.entry.state !== "idle";
export const modelLabel = (provider: string, modelId: string, thinking?: string) => `${provider}/${modelId}${thinking ? `:${thinking}` : ""}`;

export function localTime(at: number): string {
	const d = new Date(at), p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function trackTreeWork(rootId: string): () => void {
	const token = Symbol(rootId);
	work.set(token, rootId);
	treeChanged();
	return () => { if (work.delete(token)) treeChanged(); };
}

export function addSpend(spend: Spend, usage: Usage): void {
	spend.cost += usage.cost.total;
	spend.tokens += usage.input + usage.output;
	if (usage.cost.total === 0 && usage.input + usage.output + usage.cacheRead + usage.cacheWrite > 0) spend.unpriced = true;
}

export function addProgramSpend(ownerId: string, usage: Usage): void {
	for (let n = nodes.get(ownerId); n; n = n.ownerId === undefined ? undefined : nodes.get(n.ownerId)) if (n.spent) addSpend(n.spent, usage);
}

export const programsOf = (node: AgentNode): AgentNode[] =>
	[...nodes.values()].filter(p => p.program && p.ownerId === node.id).sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));

export function tasksOf(node: AgentNode): Task[] {
	const tasks: Array<{ at: string; task: Task }> = node.agents.owned().map(entry => {
		const loaded = nodes.get(entry.id);
		return { at: entry.createdAt ?? "", task: { entry: { ...entry, ownerId: node.id }, owner: node, tasks: loaded ? tasksOf(loaded) : [] } };
	});
	for (const program of programsOf(node)) {
		const under = tasksOf(program);
		if (program.background || under.length) tasks.push({ at: program.createdAt ?? "", task: { program, tasks: under } });
	}
	return tasks.sort((a, b) => a.at.localeCompare(b.at)).map(t => t.task);
}

export function liveWork(node: AgentNode): number {
	let n = node.agents.liveCount();
	for (const p of nodes.values()) if (p.program && p.ownerId === node.id) n += Number(p.background === true) + liveWork(p);
	return n;
}

/** A UUIDv7, as Pi gives its Sessions: clients such as the ChatGPT app date a Session by the time in its ID. */
export function uuidv7(): string {
	const bytes = randomBytes(16);
	bytes.writeUIntBE(Date.now(), 0, 6);
	bytes[6] = 0x70 | (bytes[6]! & 0x0f); bytes[8] = 0x80 | (bytes[8]! & 0x3f);
	const hex = bytes.toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export const programLabel = (p: AgentNode): string => {
	const owner = p.ownerId === undefined ? undefined : nodes.get(p.ownerId);
	return `Program ${shortId(p.id, owner ? programsOf(owner).map(o => o.id) : [])}`;
};

export const label = (agent: { id: string; name?: string }, ids: Iterable<string>) => {
	const id = shortId(agent.id, ids);
	return agent.name ? `${agent.name} (${id})` : id;
};

export const entryLine = (e: Entry, ids: Iterable<string>, model?: string) => `${label(e, ids)}  ${e.state}  ${model ? `${model}  ` : ""}${e.cwd}`;

export function visibleIds(scopeId: string, root: boolean): string[] {
	const ids = treeEntries(scopeId).map(e => e.id);
	return root ? [...ids, ...(shared.rootIds ?? [])] : ids;
}

export function treeMetadata(ctx: ExtensionContext): TreeMetadata | undefined {
	let meta: TreeMetadata | undefined;
	for (const e of ctx.sessionManager.getEntries()) if (e.type === "custom" && e.customType === TREE_ENTRY) meta = e.data as TreeMetadata;
	return meta;
}

export function treeEntries(scopeId: string): Entry[] {
	const root = nodes.get(scopeId);
	if (!root) return [];
	const owned = root.ownerId === undefined ? undefined : nodes.get(root.ownerId)?.agents.owned().find(a => a.id === root.id);
	const entries: Entry[] = root.program ? [] : [owned ? { ...owned, ownerId: root.ownerId } : {
		id: root.id, name: root.name(), cwd: root.cwd(),
		state: root.busy() ? (root.agents.waiting > 0 ? "waiting" : "running") : treeIdle(root.rootId) ? "idle" : "waiting",
		sessionFile: root.sessionFile(),
	}];
	const visit = (n: AgentNode) => {
		for (const a of n.agents.owned()) {
			entries.push({ ...a, ownerId: n.id });
			const loaded = nodes.get(a.id);
			if (loaded) visit(loaded);
		}
	};
	visit(root);
	return entries;
}

export const resolveTarget = (scopeId: string, target: string) => resolveIn(treeEntries(scopeId), target);

export function resolveIn(entries: Entry[], target: string): Entry {
	const byId = entries.find(e => e.id === target);
	if (byId) return byId;
	let matches = entries.filter(e => e.name === target);
	if (!matches.length) matches = entries.filter(e => e.id.startsWith(target));
	if (!matches.length) throw new Error(`No visible Agent matches "${target}". Use \`list\` to find Agents.`);
	if (matches.length > 1) {
		const ids = entries.map(e => e.id);
		throw new Error(`"${target}" matches several Agents:\n${matches.map(e => entryLine(e, ids)).join("\n")}\n\nRetry with a longer ID prefix.`);
	}
	return matches[0]!;
}

export const sender = (from: { id: string; name?: string }, ids: Iterable<string>): Sender =>
	({ id: shortId(from.id, ids), ...(from.name !== undefined && { name: from.name }) });

const messageOpen = ({ id, name }: Sender) => `<${MESSAGE_TAG}${name === undefined ? "" : ` name="${name}"`} id="${id}"`;

/** `fromOwner` is false, true, or "value" for an input whose result is the value it submits, not its final answer. */
export const messageText = (from: { id: string; name?: string }, fromOwner: boolean | "value", delivery: Delivery, body: string, ids: Iterable<string>) =>
	`${messageOpen(sender(from, ids))}${delivery === "write" || fromOwner === "value" ? "" : fromOwner ? OWNER_NOTE : REPLY_NOTE}>\n${body}\n</${MESSAGE_TAG}>`;

export function messageBody(text: string, s: Sender): string | undefined {
	const open = messageOpen(s), close = `\n</${MESSAGE_TAG}>`;
	const header = [`${open}>\n`, `${open}${OWNER_NOTE}>\n`, `${open}${REPLY_NOTE}>\n`, ...OLD_REPLY_NOTES.map(note => `${open}${note}>\n`)].find(h => text.startsWith(h));
	return header && text.length >= header.length + close.length && text.endsWith(close) ? text.slice(header.length, -close.length) : undefined;
}

export function deliver(from: { id: string; name?: string } | undefined, target: Entry, delivery: Delivery, body: string, notice?: Notice): { queued: boolean } {
	const fromOwner = from !== undefined && target.ownerId === from.id;
	const owner = target.ownerId === undefined ? undefined : nodes.get(target.ownerId);
	const ids = target.ownerId === undefined ? visibleIds(target.id, true) : visibleIds(owner?.program ? target.id : owner?.scopeId ?? target.id, false);
	const text = from === undefined ? body : messageText(from, fromOwner, delivery, body, ids);
	const by = from && sender(from, ids);
	if (target.ownerId === undefined) {
		const node = nodes.get(target.id);
		if (!node) throw new Error(`${label(target, ids)} is offline.`);
		node.receive(text, delivery, undefined, by && { ...by, fullId: from!.id }, notice);
		return { queued: false };
	}
	if (!owner) throw new Error(`${label(target, ids)} is offline.`);
	return owner.agents.accept(target.id, text, delivery, { fromOwner, notice, sender: by });
}

/** `messageId`: the root message it delivers, or several delivered together as one. */
export const customMessage = (text: string, delivery: Delivery, { messageId, user, sender: s, notice, notes }: { messageId?: string | string[]; user?: boolean; sender?: Sender; notice?: Notice; notes?: string[] } = {}) => ({
	customType: MESSAGE_TYPE,
	content: notice?.images?.length ? [{ type: "text" as const, text }, ...notice.images] : text,
	display: true,
	details: { delivery, ...(typeof messageId === "string" && { messageId }), ...(Array.isArray(messageId) && { messageIds: messageId }), ...(user && { user }), ...(s && { sender: s }), ...(notice && { results: notice.results }), ...(notes?.length && { notes }) },
});

export function messageParts({ content, details }: { content: string | Array<{ type: string }>; details: { user?: boolean; sender?: Sender; results?: NotifiedResult[] } }) {
	const parts = typeof content === "string" ? [{ type: "text", text: content }] : content;
	const text = parts.flatMap(p => p.type === "text" ? [(p as { text: string }).text] : []).join("\n");
	const images = parts.filter(p => p.type === "image") as ImageContent[];
	const notice = details.results && { results: details.results, ...(images.length && { images }) };
	return { text, user: details.user, sender: details.sender, ...(notice && { notice }) };
}

/** The root messages a custom message delivered. */
export const deliveredIds = (details: unknown): string[] => {
	const d = details as { messageId?: unknown; messageIds?: unknown } | undefined;
	return typeof d?.messageId === "string" ? [d.messageId] : Array.isArray(d?.messageIds) ? d.messageIds.filter((id): id is string => typeof id === "string") : [];
};

export const receivedMessageIds = (ctx: ExtensionContext): string[] =>
	ctx.sessionManager.getEntries().flatMap(e => e.type === "custom_message" && e.customType === MESSAGE_TYPE ? deliveredIds(e.details) : []);

export function treeIdle(rootId: string): boolean {
	if (scheduler.outstanding(rootId) !== 0) return false;
	for (const r of work.values()) if (r === rootId) return false;
	for (const n of nodes.values()) if (n.rootId === rootId && (n.agents.live() || (n.ownerId !== undefined && n.extensionsBusy?.()))) return false;
	return true;
}
