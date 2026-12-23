import {
	createAgentSession,
	createCodemodeExtension,
	createToolSearchExtension,
	DefaultResourceLoader,
	hasTrustRequiringProjectResources,
	ProjectTrustStore,
	SessionManager,
	SettingsManager,
	type AgentSession,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionError,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { validateToolArguments, type AssistantMessage } from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { MESSAGE_USER_TOOL_NAME } from "../main-agent.ts";
import { boundText } from "../output.ts";
import { MCP_EXTENSION_PATH, toolDefinition } from "../programs/pi-patches.ts";
import { releaseSession } from "../roots/guard.mjs";
import { readMailbox, updateMailbox } from "../roots/mailbox.ts";
import { defaultSessionDir, sessionDir as rootSessionDir } from "../roots/paths.mjs";
import { takeQueued } from "../roots/rpc-patches.ts";
import {
	addProgramSpend, addSpend, CANCELLED_BY_OWNER, CANCELLED_BY_USER, customMessage, deliver, label, liveWork,
	MESSAGE_TYPE, messageParts, messageText, nodes, OFFLINE_RESULT, resolveTarget, scheduler, sender, shortId,
	trackTreeWork, TREE_ENTRY, treeChanged, visibleIds,
	type AgentState, type Delivery, type Entry, type Notice, type Sender, type Spend, type TreeMetadata,
} from "./registry.ts";
import { deferred, hold, settlesBy, throwSettled, waitFor, type Deferred, type Held, type WaitEnd } from "./wait.ts";

const AGENT_ENTRY = "pi-agents-agent";
const INPUT_ENTRY = "pi-agents-input";
const SHUTDOWN_TIMEOUT_MS = 10_000;
const EXTENSION_PATH = fileURLToPath(new URL("../index.ts", import.meta.url));
const MCP_SERVERS_SECTION = "mcp_servers";
export const SUBMIT_RESULT_TOOL_NAME = "submit_result";
export const RESULT_TAG = "agent-result";
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

const promptSections = new WeakMap<object, Record<string, string>>();
export const notePromptSections = (ctx: ExtensionContext, sections: Record<string, string>) => void promptSections.set(ctx.sessionManager, sections);

export type Outcome = "completed" | "failed" | "cancelled";
export type Ending = { outcome: Outcome; result: string };
export interface Limits { maxConcurrent: number; maxOutstanding: number; }
export interface InputRecord { id: string; state: "queued" | "running" | Outcome; result?: string; value?: unknown; offline?: boolean; }
export interface AgentRecord { id: string; name: string; sessionFile: string; cwd: string; createdAt: string; inputs: InputRecord[]; }
export interface SpawnRequest { name: string; message: string; cwd?: string; context?: "fresh" | "fork"; model?: string; thinkingLevel?: ThinkingLevel; }
export interface WaitOutcome { end: WaitEnd; pending: AgentRecord[]; }

const BY_OWNER: Ending = { outcome: "cancelled", result: CANCELLED_BY_OWNER };
type ThinkingLevel = ReturnType<ExtensionAPI["getThinkingLevel"]>;
type Model = NonNullable<ExtensionContext["model"]>;
type CreateOptions = NonNullable<Parameters<typeof createAgentSession>[0]>;
type Spawn = { id: string; spawnerId: string; disown: boolean; cwd: string | undefined; entries: { customType: string; data: unknown }[]; error?: string; };
interface Input { text: string; user?: boolean; delivery?: "followUp" | "steer"; sender?: Sender; notice?: Notice; record?: InputRecord; permit?: symbol; schema?: unknown; submitted?: { value: unknown }; done?: Deferred; silent?: boolean; held?: boolean; }
type Message = Pick<Input, "text" | "user" | "sender" | "notice">;
interface Turn { inputs: Input[]; withheld: InputRecord[]; pending: Message[]; abort: AbortController; started: boolean; slot: boolean; since?: number; spent: Spend; finished: boolean; done: Deferred; ending?: Ending; withdraw?(): void; }
interface Prepared { sessionManager: SessionManager; model: Model; thinkingLevel: ThinkingLevel; }
interface Owned { record: AgentRecord; queue: Input[]; turn?: Turn; session?: AgentSession; unsolicited?: Promise<void>; unsolicitedRun?: boolean; loading?: Promise<AgentSession>; prepared?: Prepared; stopped?: boolean; persisted?: Map<string, string>; running?: Promise<void>; }

const ended = (input: InputRecord) => input.state !== "queued" && input.state !== "running";
const stopped = (turn: Turn, partial: string): Ending => {
	const { outcome, result } = turn.ending ?? { outcome: "cancelled", result: "" };
	return { outcome, result: [partial, result].filter(Boolean).join("\n\n") };
};

function childSessionDirectory(cwd: string, currentCwd: string, currentSessionDir: string, agentDir: string): string {
	const targetDefault = defaultSessionDir(cwd, agentDir);
	if (!currentSessionDir) return path.join(targetDefault, "subagents");
	const cur = path.resolve(currentSessionDir), curDef = defaultSessionDir(currentCwd, agentDir);
	if (cur === curDef || (path.basename(cur) === "subagents" && path.dirname(cur) === curDef)) return path.join(targetDefault, "subagents");
	return path.basename(cur) === "subagents" ? cur : path.join(cur, "subagents");
}

function writePreparedSession(sm: SessionManager): string {
	const file = sm.getSessionFile()!;
	mkdirSync(path.dirname(file), { recursive: true });
	if (!existsSync(file)) writeFileSync(file, `${[sm.getHeader(), ...sm.getEntries()].map(e => JSON.stringify(e)).join("\n")}\n`, { flag: "wx" });
	return file;
}

function resolveProjectTrust(cwd: string, current: ExtensionContext, agentDir: string): boolean {
	const resolved = path.resolve(cwd);
	if (resolved === path.resolve(current.cwd)) return current.isProjectTrusted();
	if (!hasTrustRequiringProjectResources(resolved)) return true;
	const saved = new ProjectTrustStore(agentDir).get(resolved);
	return saved ?? SettingsManager.create(resolved, agentDir, { projectTrusted: false }).getDefaultProjectTrust() === "always";
}

/** Drops queued results of awaited background commands a stopped turn owns, as pi-exec marks them (details.awaited, id). */
function dropResults(agent: AgentSession["agent"], owned: (id: string) => boolean): void {
	const queue = (agent as unknown as { steeringQueue: { messages: any[] } }).steeringQueue;
	queue.messages = queue.messages.filter(m => !(m.role === "custom" && m.details?.awaited === true && typeof m.details.id === "string" && owned(m.details.id)));
}

function lastAnswer(session: AgentSession, before: number): Ending {
	const asst = [...session.messages].reverse().find(m => m.role === "assistant");
	if (!asst || session.getSessionStats().assistantMessages <= before) return { outcome: "failed", result: "The turn ended without an answer." };
	const text = asst.content.flatMap(p => p.type === "text" ? [p.text] : []).join("\n");
	if (asst.stopReason === "aborted") return { outcome: "cancelled", result: text };
	if (asst.stopReason === "error") return { outcome: "failed", result: asst.errorMessage || "Model request failed" };
	return { outcome: "completed", result: text };
}

function formatResultNotice(name: string, id: string, status: string, body: string) {
	const { kept, notice, details } = boundText(body, "pi-agents-notification");
	return {
		text: `<${RESULT_TAG} name="${name}" id="${id}" status="${status}">\n${kept}\n</${RESULT_TAG}>${notice ? `\n\n${notice}` : ""}`,
		result: { name, id, status, body: kept, ...(notice && { notice }), ...details },
	};
}

export class Agents {
	waiting = 0;
	private held: Held[] = [];
	private agents = new Map<string, Owned>();
	private change = deferred();
	private closing = false;
	private pi: ExtensionAPI;
	private self: { id: string; rootId: string; scopeId: string; ownerId?: string; name(): string | undefined };
	private ctx: ExtensionContext;
	private agentDir: string;
	private limits: Limits;
	private extensions: string[];
	private program: boolean;

	constructor(pi: ExtensionAPI, self: { id: string; rootId: string; scopeId: string; ownerId?: string; name(): string | undefined }, ctx: ExtensionContext, agentDir: string, limits: Limits, extensions: string[], program = false) {
		this.pi = pi; this.self = self; this.ctx = ctx; this.agentDir = agentDir; this.limits = limits; this.extensions = extensions; this.program = program;
	}

	setContext(ctx: ExtensionContext): void { this.ctx = ctx; }
	ids(): string[] { return visibleIds(this.self.scopeId, this.self.ownerId === undefined); }
	// A run no input started counts until it has reported.
	live(): boolean { return [...this.agents.values()].some(a => a.turn !== undefined || a.queue.length > 0 || a.unsolicitedRun === true || a.unsolicited !== undefined); }
	liveCount(): number {
		let n = 0;
		for (const a of this.agents.values()) {
			const loaded = nodes.get(a.record.id), sub = loaded ? liveWork(loaded) : 0;
			if (a.turn !== undefined || sub > 0) n += 1 + sub;
		}
		return n;
	}
	open(id: string): Promise<AgentSession> { return this.load(this.agent(id)); }
	prompt(id: string, text: string, delivery: "followUp" | "steer"): void { this.add(this.agent(id), { text, user: true, delivery, permit: this.reserve() }, delivery); }
	async abortAgent(id: string): Promise<boolean> { const a = this.agents.get(id); return a ? this.abort(a, { ending: { outcome: "cancelled", result: CANCELLED_BY_USER } }) : false; }

	owned(): Array<Omit<Entry, "ownerId">> {
		return [...this.agents.values()].map(a => ({ id: a.record.id, name: a.record.name, cwd: a.record.cwd, state: this.state(a), sessionFile: a.record.sessionFile, createdAt: a.record.createdAt }));
	}

	counts(id: string): { state: AgentState; pending: number; since?: number; spent?: Spend } | undefined {
		const a = this.agents.get(id);
		return a && { state: this.state(a), pending: a.queue.length, since: a.turn?.since, spent: a.turn?.spent };
	}

	private state(agent: Owned): AgentState {
		if (!agent.turn) { const n = nodes.get(agent.record.id); return agent.session?.isStreaming ? "running" : n && liveWork(n) > 0 ? "waiting" : "idle"; }
		if (!agent.turn.slot) return "queued";
		return (nodes.get(agent.record.id)?.agents.waiting ?? 0) > 0 ? "waiting" : "running";
	}

	conversation(id: string) {
		const a = this.agents.get(id);
		if (!a) return undefined;
		if (a.session) return { session: a.session, messages: a.session.messages, cwd: a.record.cwd, model: a.session.model && { provider: a.session.model.provider, modelId: a.session.model.id }, thinkingLevel: a.session.thinkingLevel };
		const sm = a.prepared?.sessionManager ?? (existsSync(a.record.sessionFile) ? SessionManager.open(a.record.sessionFile, path.dirname(a.record.sessionFile), a.record.cwd) : undefined);
		const ctx = sm?.buildSessionContext();
		if (sm && !a.prepared) releaseSession(sm);
		return { messages: ctx?.messages ?? [], cwd: a.record.cwd, model: ctx?.model ?? undefined, thinkingLevel: ctx?.thinkingLevel };
	}

	userQueue(id: string, withdraw = false): Array<{ text: string; delivery: "followUp" | "steer" }> {
		const agent = this.agents.get(id);
		if (!agent) return [];
		const turn = agent.turn;
		const queued = [...(turn && !turn.started ? turn.inputs : []), ...agent.queue].filter(i => i.user);
		const pending = turn?.pending.filter(m => m.user) ?? [];
		const session = turn?.started ? agent.session?.agent : undefined;
		const queue = session && (session as unknown as { steeringQueue: { messages: any[] } }).steeringQueue.messages.slice();
		const isUser = (m: any) => m.role === "custom" && m.customType === MESSAGE_TYPE && Boolean(m.details?.user);
		const steering = queue?.filter(isUser) ?? [];
		const joined = [...pending.map(m => m.text), ...steering.map(m => messageParts(m).text)];
		if (withdraw && queued.length + joined.length > 0) {
			const ending = [...queued];
			for (const text of joined) {
				const input = turn!.inputs.find(i => i.user && i.text === text && !ending.includes(i));
				if (input) ending.push(input);
			}
			if (turn) { turn.inputs = turn.inputs.filter(i => !ending.includes(i)); turn.pending = turn.pending.filter(m => !m.user); }
			agent.queue = agent.queue.filter(i => !i.user);
			if (session && steering.length > 0) {
				session.clearSteeringQueue();
				for (const m of queue!) if (!isUser(m)) session.steer(m);
			}
			this.end(agent, ending, "cancelled", "");
			if (turn && !turn.started && !turn.inputs.length) turn.abort.abort();
			this.changed();
		}
		const inputs = [...queued.map(({ text, delivery }) => ({ text, delivery: delivery! })), ...joined.map(text => ({ text, delivery: "steer" as const }))];
		return [...inputs.filter(i => i.delivery === "steer"), ...inputs.filter(i => i.delivery === "followUp")];
	}

	ownedTarget(target: string): Owned {
		const entry = resolveTarget(this.self.scopeId, target), agent = this.agents.get(entry.id);
		if (!agent) throw new Error(`${label(entry, this.ids())} is not owned by the caller.`);
		return agent;
	}

	spawn(request: SpawnRequest): { record: AgentRecord; queued: boolean } {
		if (this.closing) throw new Error("The caller is offline.");
		const permit = this.reserve();
		let agent: Owned;
		try { agent = this.create(request); }
		catch (e) { scheduler.releaseOutstanding(this.self.rootId, permit); throw e; }
		const self = { id: this.self.id, name: this.self.name() }, ids = this.ids();
		return { record: agent.record, queued: this.enqueue(agent, { text: messageText(self, true, "followUp", request.message, ids), sender: sender(self, ids), permit, record: this.newRecord(agent) }) };
	}

	create(request: Omit<SpawnRequest, "message">, id?: string): Owned {
		if (this.closing) throw new Error("The caller is offline.");
		const name = request.name.trim();
		const existing = [...this.agents.values()].find(a => a.record.name === name);
		if (existing) throw new Error(`Name "${name}" is already used by ${shortId(existing.record.id, this.ids())}.`);
		const prepared = this.prepare(request, name, id);
		const agent: Owned = {
			record: { id: prepared.sessionManager.getSessionId(), name, sessionFile: prepared.sessionManager.getSessionFile()!, cwd: prepared.sessionManager.getCwd(), createdAt: new Date().toISOString(), inputs: [] },
			queue: [], prepared,
		};
		this.agents.set(agent.record.id, agent);
		return agent;
	}

	async request(id: string, text: string, delivery: "followUp" | "steer", from: Sender, schema?: unknown, timeoutMs?: number): Promise<{ record: InputRecord; timedOut: boolean }> {
		const agent = this.agent(id);
		const input: Input = { text, sender: from, permit: this.reserve(), record: this.newRecord(agent), done: deferred(), ...(schema !== undefined && { schema }) };
		this.add(agent, input, delivery);
		let stopping: Promise<void> | undefined;
		const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
			stopping = this.cancel(agent, input, { outcome: "failed", result: `Timed out after ${timeoutMs / 1000} seconds.` });
			stopping.catch(() => {});
		}, timeoutMs);
		try { await input.done!.promise; } finally { clearTimeout(timer); }
		await stopping;
		return { record: input.record!, timedOut: stopping !== undefined && input.record!.state === "failed" };
	}

	submit(id: string, value: unknown): void {
		const input = this.agents.get(id)?.turn?.inputs.find(c => c.schema !== undefined);
		if (!input) throw new Error("No current input asks for a result.");
		const args = validateToolArguments(
			{ name: SUBMIT_RESULT_TOOL_NAME, description: "", parameters: { type: "object", properties: { value: input.schema }, required: ["value"] } as never },
			{ type: "toolCall", id: "", name: SUBMIT_RESULT_TOOL_NAME, arguments: { value } as never },
		) as { value: unknown };
		input.submitted = { value: args.value };
	}

	accept(id: string, text: string, delivery: Delivery, { fromOwner, notice, sender: s }: { fromOwner: boolean; notice?: Notice; sender?: Sender }): { queued: boolean } {
		const agent = this.agent(id);
		if (agent.stopped && !fromOwner) delivery = "write";
		if (delivery === "write") {
			const msg = customMessage(text, "write", { sender: s, notice }), session = agent.session;
			if (session?.isStreaming) session.agent.steer({ role: "custom", ...msg, timestamp: Date.now() });
			else if (session) void session.sendCustomMessage(msg, { triggerTurn: false });
			else void this.load(agent).then(l => l.sendCustomMessage(msg, { triggerTurn: false }), e => console.warn(`[pi-agents] write to ${agent.record.id} failed: ${e instanceof Error ? e.message : String(e)}`));
			return { queued: false };
		}
		return { queued: this.add(agent, { text, sender: s, notice, permit: notice ? undefined : this.reserve(), record: fromOwner && !notice ? this.newRecord(agent) : undefined }, delivery) };
	}

	async wait(targets: Owned[] | undefined, timeoutSeconds: number, signal?: AbortSignal, steered?: () => boolean): Promise<WaitOutcome> {
		const unique = [...new Set(targets ?? [...this.agents.values()])].filter(a => a.record.inputs.some(i => !ended(i)));
		if (!unique.length) return { end: "nothing", pending: [] };
		return this.whileSuspended(() => waitFor(
			{ waits: this.held, change: () => this.change.promise, closing: () => this.closing, notify: (t, n) => this.notify(t, n) },
			unique.map(a => a.record.id), () => unique.filter(a => a.record.inputs.some(i => !ended(i))).map(a => a.record), timeoutSeconds, signal, steered,
		), signal, true);
	}

	async abort(agent: Owned, { silent = false, deadline = Date.now() + SHUTDOWN_TIMEOUT_MS, ending = BY_OWNER }: { silent?: boolean; deadline?: number; ending?: Ending } = {}): Promise<boolean> {
		const turn = agent.turn;
		if (!turn && !agent.queue.length) return false;
		if (silent) {
			const inputs = [...agent.queue, ...(turn?.inputs ?? [])];
			for (const i of inputs) i.silent = true;
			this.settle(inputs.flatMap(i => i.record ? [i.record] : []));
		}
		this.end(agent, agent.queue.splice(0), ending.outcome, ending.result, { withhold: turn?.withheld });
		this.changed();
		if (turn) await this.stop(agent, turn, deadline, ending);
		return true;
	}

	private async cancel(agent: Owned, input: Input, ending: Ending): Promise<void> {
		const i = agent.queue.indexOf(input);
		if (i !== -1) { agent.queue.splice(i, 1); this.end(agent, [input], ending.outcome, ending.result); this.changed(); }
		else if (agent.turn?.inputs.includes(input)) await this.stop(agent, agent.turn, Date.now() + SHUTDOWN_TIMEOUT_MS, ending);
	}

	private async stop(agent: Owned, turn: Turn, deadline: number, ending: Ending): Promise<void> {
		agent.stopped = true;
		turn.ending ??= ending;
		turn.abort.abort();
		// Commands the turn awaited stop with it, before their results can reach a later input.
		turn.withdraw?.();
		const stopping = (async () => {
			if (turn.started && agent.session) { agent.session.abortCompaction(); agent.session.abortRetry(); await agent.session.abort(); }
			await turn.done.promise;
		})();
		if (!await settlesBy(stopping, deadline)) {
			this.finish(agent, turn, turn.ending);
			throw new Error(`Agent ${label(agent.record, this.ids())} did not stop within the timeout and may still be running.`);
		}
	}

	restore(ctx: ExtensionContext): void {
		const records = new Map<string, AgentRecord>();
		for (const e of ctx.sessionManager.getEntries()) {
			if (e.type !== "custom") continue;
			if (e.customType === AGENT_ENTRY) {
				const d = e.data as Omit<AgentRecord, "inputs"> & { inputs?: InputRecord[] };
				records.set(d.id, { ...d, inputs: d.inputs ?? records.get(d.id)?.inputs ?? [] });
			} else if (e.customType === INPUT_ENTRY) {
				const { agentId, ...input } = e.data as InputRecord & { agentId: string }, inputs = records.get(agentId)?.inputs;
				if (!inputs) continue;
				const idx = inputs.findIndex(c => c.id === input.id);
				idx === -1 ? inputs.push(input) : (inputs[idx] = input);
			}
		}
		for (const record of records.values()) {
			const agent: Owned = { record, queue: [], persisted: new Map(record.inputs.map(i => [i.id, JSON.stringify(i)])) };
			this.agents.set(record.id, agent);
			if (!record.inputs.some(i => !ended(i))) continue;
			for (const i of record.inputs) if (!ended(i)) { i.state = "failed"; i.result = "The process exited before this input ended."; i.offline = true; }
			this.persist(agent);
		}
	}

	reportOffline(): void {
		if (this.program) return;
		const inputs = readMailbox(this.self.id).outbox;
		if (!inputs.length) return;
		const ids = this.ids();
		const notices = inputs.map(({ id, agentId, name }) => {
			const short = shortId(agentId, ids), input = this.agents.get(agentId)?.record.inputs.find(c => c.id === id);
			return !input || input.offline
				? { text: `<${RESULT_TAG} name="${name}" id="${short}" status="failed">\n${OFFLINE_RESULT}\n</${RESULT_TAG}>`, result: { name, id: short, status: "failed", body: OFFLINE_RESULT } }
				: formatResultNotice(name, short, input.state, input.result ?? "");
		});
		this.pi.sendMessage(customMessage(notices.map(n => n.text).join("\n\n"), "write", { notice: { results: notices.map(n => n.result) } }), { deliverAs: "steer" });
		updateMailbox(this.self.id, m => { m.outbox = []; });
	}

	async shutdown(): Promise<void> {
		this.closing = true;
		const deadline = Date.now() + SHUTDOWN_TIMEOUT_MS, agents = [...this.agents.values()];
		const aborted = await Promise.allSettled(agents.map(a => this.abort(a, { deadline, ending: { outcome: "failed", result: OFFLINE_RESULT } })));
		const close = async (a: Owned, s: AgentSession) => {
			try {
				if (!await settlesBy(s.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }), deadline)) {
					throw new Error(`Agent ${label(a.record, this.ids())} did not shut down within the timeout and may still be running.`);
				}
			} finally { s.dispose(); a.session = undefined; }
		};
		const closed = await Promise.allSettled(agents.map(async a => {
			const loading = a.loading;
			if (!a.session && loading && !await settlesBy(loading, deadline)) {
				void loading.then(late => close(a, late).catch(() => {}), () => { if (a.prepared) releaseSession(a.prepared.sessionManager); });
				throw new Error(`Agent ${label(a.record, this.ids())} did not shut down within the timeout and may still be running.`);
			}
			const session = a.session ?? await loading?.catch(() => undefined);
			if (session) await close(a, session);
			else if (a.prepared) releaseSession(a.prepared.sessionManager);
		}));
		throwSettled([...aborted, ...closed]);
	}

	private enqueue(agent: Owned, input: Input): boolean {
		const queued = !agent.turn && !scheduler.hasCapacity(this.self.rootId, this.limits.maxConcurrent);
		agent.queue.push(input);
		this.persist(agent); this.changed(); this.pump(agent);
		return queued;
	}

	private add(agent: Owned, input: Input, delivery: "followUp" | "steer"): boolean {
		if (input.user && agent.turn?.abort.signal.aborted) { input.held = true; agent.queue.push(input); this.changed(); return false; }
		agent.stopped = false;
		if (delivery !== "steer" || !agent.turn || agent.turn.abort.signal.aborted) return this.enqueue(agent, input);
		const turn = agent.turn;
		turn.inputs.push(input);
		if (input.record && turn.started) input.record.state = "running";
		this.persist(agent); this.changed();
		if (turn.started) {
			if (agent.session?.isStreaming) agent.session.agent.steer({ role: "custom", ...customMessage(input.text, "steer", { user: input.user, sender: input.sender, notice: input.notice }), timestamp: Date.now() });
			else turn.pending.push({ text: input.text, user: input.user, sender: input.sender, notice: input.notice });
		}
		return false;
	}

	private pump(agent: Owned): void {
		if (agent.turn || agent.running || this.closing) return;
		const head = agent.queue.find(i => !i.held);
		if (!head) return;
		const steers = agent.queue.filter(i => i.held && i.delivery === "steer");
		agent.queue = agent.queue.filter(i => i !== head && !steers.includes(i));
		for (const i of agent.queue) i.held = false;
		const turn: Turn = { inputs: [head, ...steers], withheld: [], pending: [], abort: new AbortController(), started: false, slot: false, spent: { cost: 0, tokens: 0, unpriced: false }, finished: false, done: deferred() };
		agent.turn = turn;
		agent.running = this.runTurn(agent, turn).finally(() => { agent.running = undefined; this.pump(agent); });
	}

	private async runTurn(agent: Owned, turn: Turn): Promise<void> {
		let answer: Ending = { outcome: "cancelled", result: "" };
		try {
			await scheduler.acquireQueued(this.self.rootId, agent.record.id, this.limits.maxConcurrent, turn.abort.signal);
			turn.slot = true; turn.since = Date.now();
			const session = await this.load(agent);
			// A run no input started, as one a background command's result starts, ends and reports before this input goes in;
			// stopping this input does not wait for it.
			const aborting = new Promise<void>(resolve => turn.abort.signal.addEventListener("abort", () => resolve(), { once: true }));
			if (session.isStreaming) await Promise.race([session.waitForIdle(), aborting]);
			await Promise.race([agent.unsolicited, aborting]);
			turn.abort.signal.throwIfAborted();
			const before = session.getSessionStats().assistantMessages;
			turn.started = true;
			for (const i of turn.inputs) if (i.record) i.record.state = "running";
			this.persist(agent); this.changed();
			let batch: Message[] = turn.inputs.map(({ text, user, sender: s, notice }) => ({ text, user, sender: s, notice }));
			let reminded = false;
			// The turn goes on while a command it awaits runs in the background, one it started: the command's result starts the
			// Agent's next run. Commands an earlier, stopped turn left running are not this turn's.
			const awaitedNow = () => nodes.get(agent.record.id)?.extensionsAwaited?.() ?? [], earlier = new Set(awaitedNow());
			const mine = new Set<string>(), awaited = () => { const now = awaitedNow().filter(id => !earlier.has(id)); for (const id of now) mine.add(id); return now.length > 0; };
			// A stop withdraws the commands at once, and drops results of theirs that came in meanwhile.
			turn.withdraw = () => {
				// Also those moved there meanwhile, while the model still answers.
				for (const id of awaitedNow()) if (!earlier.has(id)) mine.add(id);
				if (mine.size) nodes.get(agent.record.id)?.stopAwaited?.([...mine]);
				dropResults(session.agent, id => mine.has(id) || !earlier.has(id));
			};
			for (;;) {
			while (batch.length && !turn.abort.signal.aborted) {
				for (const { text, ...rest } of batch.slice(0, -1)) await session.sendCustomMessage(customMessage(text, "steer", rest), { triggerTurn: false });
				const { text, ...rest } = batch.at(-1)!;
				await session.sendCustomMessage(customMessage(text, "steer", rest), { triggerTurn: true });
				await session.waitForIdle();
				const leftover = takeQueued(session.agent);
				for (const m of leftover) if (m.details.delivery === "write") await session.sendCustomMessage(m, { triggerTurn: false });
				batch = [...turn.pending.splice(0), ...leftover.flatMap(m => m.details.delivery === "write" ? [] : [messageParts(m)])];
				if (!batch.length && !reminded && turn.inputs.some(i => i.schema !== undefined && !i.submitted) && lastAnswer(session, before).outcome === "completed") {
					reminded = true;
					batch = [{ text: `You have not called \`${SUBMIT_RESULT_TOOL_NAME}\` yet. Call it with a \`value\` that matches the JSON Schema.` }];
				}
			}
			if (turn.abort.signal.aborted || !awaited()) { if (turn.abort.signal.aborted) turn.withdraw?.(); break; }
			// A steer meanwhile goes in at once; the turn then waits on.
			while (!turn.abort.signal.aborted && !session.isStreaming && awaited() && !turn.pending.length) await delay(200, undefined, { signal: turn.abort.signal }).catch(() => {});
			if (turn.abort.signal.aborted) { turn.withdraw?.(); break; }
			if (session.isStreaming) await session.waitForIdle();
			const leftover = takeQueued(session.agent);
			for (const m of leftover) if (m.details.delivery === "write") await session.sendCustomMessage(m, { triggerTurn: false });
			batch = [...turn.pending.splice(0), ...leftover.flatMap(m => m.details.delivery === "write" ? [] : [messageParts(m)])];
			}
			const last = lastAnswer(session, before);
			answer = !turn.abort.signal.aborted ? last : stopped(turn, last.outcome === "failed" ? "" : last.result);
		} catch (e) {
			answer = !turn.abort.signal.aborted ? { outcome: "failed", result: e instanceof Error ? e.message : String(e) } : stopped(turn, "");
		} finally { this.finish(agent, turn, answer); }
	}

	private finish(agent: Owned, turn: Turn, answer: Ending = { outcome: "cancelled", result: "" }): void {
		if (turn.finished) return;
		turn.finished = true;
		if (turn.slot) scheduler.release(this.self.rootId, agent.record.id);
		agent.turn = undefined;
		this.end(agent, turn.inputs, answer.outcome, answer.result, { withheld: turn.withheld });
		turn.done.resolve();
		this.changed();
		this.pump(agent);
	}

	private end(agent: Owned, inputs: Input[], outcome: Outcome, result: string, { withhold, withheld = [] }: { withhold?: InputRecord[]; withheld?: InputRecord[] } = {}): void {
		const notices: InputRecord[] = [], silenced: InputRecord[] = [];
		let dirty = false;
		for (const i of inputs) {
			if (i.permit) { scheduler.releaseOutstanding(this.self.rootId, i.permit); i.permit = undefined; }
			const r = i.record;
			if (!r || ended(r)) continue;
			dirty = true; r.state = outcome; r.result = result;
			if (this.closing) r.offline = true;
			if (i.schema !== undefined && outcome !== "cancelled") {
				if (i.submitted) { r.state = "completed"; r.value = i.submitted.value; }
				else if (outcome === "completed") { r.state = "failed"; r.result = `The turn ended without calling ${SUBMIT_RESULT_TOOL_NAME}.`; }
			}
			i.done?.resolve();
			(i.silent ? silenced : notices).push(r);
		}
		if (dirty) this.persist(agent);
		this.settle(silenced);
		if (withhold) { withhold.push(...notices); return; }
		const answers = new Map<string, InputRecord[]>();
		for (const r of [...notices, ...withheld]) {
			const k = JSON.stringify([r.state, r.result]);
			(answers.get(k) ?? answers.set(k, []).get(k)!).push(r);
		}
		for (const records of answers.values()) this.notifyLater(agent, records);
	}

	private reportUnsolicited(agent: Owned, messages: readonly { role: string }[]): void {
		if (this.program) return;
		const asst = [...messages].reverse().find((m): m is AssistantMessage => m.role === "assistant");
		if (!asst) return;
		const text = asst.content.flatMap(p => p.type === "text" ? [p.text] : []).join("\n");
		const state = asst.stopReason === "aborted" ? "cancelled" : asst.stopReason === "error" ? "failed" : "completed";
		const { text: notice, result } = formatResultNotice(agent.record.name, shortId(agent.record.id, this.ids()), state, state === "failed" ? asst.errorMessage || "Model request failed" : text);
		if (!hold(this.held, agent.record.id, { text: notice, result, settle: () => {} })) this.notify(notice, { results: [result] });
	}

	private notifyLater(agent: Owned, records: InputRecord[]): void {
		if (this.program) return;
		const record = records[0]!, release = trackTreeWork(this.self.rootId);
		queueMicrotask(() => {
			try {
				if (this.closing) return;
				const { text, result } = formatResultNotice(agent.record.name, shortId(agent.record.id, this.ids()), record.state, record.result ?? "");
				const settle = () => this.settle(records);
				if (!hold(this.held, agent.record.id, { text, result, settle }) && this.notify(text, { results: [result] })) settle();
			} finally { release(); }
		});
	}

	notify(text: string, notice: Notice): boolean {
		try {
			deliver(undefined, { id: this.self.id, name: this.self.name(), ownerId: this.self.ownerId, cwd: "", state: "running" }, "steer", text, notice);
			return true;
		} catch (e) { console.warn(`[pi-agents] notification failed: ${e instanceof Error ? e.message : String(e)}`); return false; }
	}

	async whileSuspended<T>(work: () => Promise<T>, signal?: AbortSignal, waiting = false): Promise<T> {
		const suspended = this.self.ownerId !== undefined && scheduler.suspend(this.self.rootId, this.self.id);
		if (waiting) { this.waiting++; treeChanged(); }
		try { return await work(); }
		finally {
			if (waiting) { this.waiting--; treeChanged(); }
			if (suspended) await scheduler.resume(this.self.rootId, this.self.id, this.limits.maxConcurrent, signal);
		}
	}

	private agent(id: string): Owned {
		const a = this.agents.get(id);
		if (!a) throw new Error(`Agent ${id} is not owned by ${this.self.id}.`);
		if (this.closing) throw new Error(`Agent ${label(a.record, this.ids())} is offline.`);
		return a;
	}

	private newRecord(agent: Owned): InputRecord {
		const r: InputRecord = { id: `${agent.record.id}:${agent.record.inputs.length + 1}`, state: "queued" };
		agent.record.inputs.push(r);
		if (!this.program) updateMailbox(this.self.id, m => { m.outbox.push({ id: r.id, agentId: agent.record.id, name: agent.record.name }); });
		return r;
	}

	private settle(records: InputRecord[]): void {
		if (this.program || !records.length) return;
		const ids = new Set(records.map(r => r.id));
		updateMailbox(this.self.id, m => {
			const kept = m.outbox.filter(i => !ids.has(i.id));
			if (kept.length === m.outbox.length) return false;
			m.outbox = kept;
		});
	}

	private reserve(): symbol {
		const permit = scheduler.reserveOutstanding(this.self.rootId, this.limits.maxOutstanding);
		if (!permit) throw new Error(`Input rejected: ${this.limits.maxOutstanding} inputs have not ended. Wait for results or abort an Agent.`);
		return permit;
	}

	private persist(agent: Owned): void {
		if (this.program || (this.closing && !agent.record.inputs.some(i => !ended(i)))) return;
		if (!agent.persisted) {
			const { inputs: _, ...metadata } = agent.record;
			this.pi.appendEntry(AGENT_ENTRY, metadata);
			agent.persisted = new Map();
		}
		for (const i of agent.record.inputs) {
			const json = JSON.stringify(i);
			if (agent.persisted.get(i.id) === json) continue;
			this.pi.appendEntry(INPUT_ENTRY, { agentId: agent.record.id, ...i });
			agent.persisted.set(i.id, json);
		}
	}

	private changed(): void { const prev = this.change; this.change = deferred(); prev.resolve(); treeChanged(); }

	private initChildSession(request: Omit<SpawnRequest, "message">, name: string, disown: boolean, id?: string) {
		const ctx = this.ctx;
		let model = ctx.model;
		if (request.model !== undefined) {
			const sep = request.model.indexOf("/");
			model = sep > 0 ? ctx.modelRegistry.find(request.model.slice(0, sep), request.model.slice(sep + 1)) : undefined;
			if (!model) throw new Error(`Unknown model "${request.model}". Use provider/modelId.`);
		}
		if (!model) throw new Error("Cannot spawn an Agent without a model.");
		const thinkingLevel = request.thinkingLevel ?? this.pi.getThinkingLevel();
		const child: Spawn = { id: id ?? randomUUID(), spawnerId: ctx.sessionManager.getSessionId(), disown, cwd: request.cwd, entries: [] };
		this.pi.events.emit("agent:spawn", child);
		if (child.error) throw new Error(child.error);
		const cwd = path.resolve(ctx.cwd, child.cwd ?? ".");
		let dir: string;
		if (disown) {
			const configured = path.resolve(rootSessionDir());
			dir = configured === path.resolve(this.agentDir, "sessions") ? defaultSessionDir(cwd, this.agentDir) : configured;
		} else {
			dir = childSessionDirectory(cwd, ctx.cwd, ctx.sessionManager.getSessionDir(), this.agentDir);
		}
		const sm = SessionManager.create(cwd, dir, disown ? { id: child.id } : { id: child.id, parentSession: ctx.sessionManager.getSessionFile() });
		return { sm, cwd, model, thinkingLevel, entries: child.entries };
	}

	disown(request: Omit<SpawnRequest, "message" | "context">): { id: string; name: string } {
		const name = request.name.trim();
		const { sm, model, thinkingLevel, entries } = this.initChildSession(request, name, true);
		try {
			sm.appendSessionInfo(name); sm.appendModelChange(model.provider, model.id); sm.appendThinkingLevelChange(thinkingLevel);
			for (const e of entries) sm.appendCustomEntry(e.customType, e.data);
			writePreparedSession(sm);
			return { id: sm.getSessionId(), name };
		} finally { releaseSession(sm); }
	}

	private prepare(request: Omit<SpawnRequest, "message">, name: string, id?: string): Prepared {
		const { sm, cwd, model, thinkingLevel, entries } = this.initChildSession(request, name, false, id);
		try {
			const scopeId = this.program ? sm.getSessionId() : this.self.scopeId;
			sm.appendCustomEntry(TREE_ENTRY, { rootId: this.self.rootId, ownerId: this.self.id, scopeId } satisfies TreeMetadata);
			sm.appendSessionInfo(name); sm.appendModelChange(model.provider, model.id); sm.appendThinkingLevelChange(thinkingLevel);
			for (const e of entries) sm.appendCustomEntry(e.customType, e.data);
			if (request.context === "fork") {
				const msgs = (this.ctx.sessionManager as SessionManager).buildSessionContext().messages;
				const last = msgs.at(-1);
				for (const m of last?.role === "assistant" && last.content.some(p => p.type === "toolCall") ? msgs.slice(0, -1) : msgs) {
					sm.appendMessage(structuredClone(m) as Parameters<SessionManager["appendMessage"]>[0]);
				}
			}
			const file = writePreparedSession(sm);
			return { sessionManager: SessionManager.open(file, path.dirname(file), cwd), model, thinkingLevel };
		} finally { releaseSession(sm); }
	}

	private load(agent: Owned): Promise<AgentSession> {
		if (agent.session) return Promise.resolve(agent.session);
		return agent.loading ??= this.createSession(agent).then(s => { agent.session = s; agent.prepared = undefined; return s; }).finally(() => { agent.loading = undefined; });
	}

	private async createSession(agent: Owned): Promise<AgentSession> {
		const ctx = this.ctx, { cwd, sessionFile } = agent.record;
		const settingsManager = SettingsManager.create(cwd, this.agentDir, { projectTrusted: resolveProjectTrust(cwd, ctx, this.agentDir) });
		const mcpTools = () => this.pi.getAllTools().filter(t => t.sourceInfo.path === MCP_EXTENSION_PATH && t.exposure !== "hidden").map(t => toolDefinition(this.ctx.sessionManager, t.name)!);
		const ownerMcp = (child: ExtensionAPI) => {
			const registered = new Map<string, ToolDefinition>();
			const sync = () => {
				const cur = new Map(mcpTools().map(d => [d.name, d]));
				for (const [n, d] of registered) if (!cur.has(n)) cur.set(n, d.exposure === "hidden" ? d : { ...d, exposure: "hidden" });
				for (const [n, d] of cur) if (registered.get(n) !== d) { registered.set(n, d); child.registerTool(d); }
			};
			sync();
			child.on("mcp_servers_change", () => {});
			child.on("before_agent_start", ev => {
				const wasDirect = new Set([...registered.values()].filter(t => t.exposure === "direct").map(t => t.name));
				sync();
				const owner = this.pi.getActiveTools(), direct = new Set(mcpTools().filter(t => t.exposure === "direct").map(t => t.name)), active = child.getActiveTools();
				const next = [...active.filter(n => direct.has(n) ? owner.includes(n) : !wasDirect.has(n)), ...[...direct].filter(n => owner.includes(n) && !active.includes(n))];
				if (next.length !== active.length || next.some(n => !active.includes(n))) child.setActiveTools(next);
				const section = promptSections.get(this.ctx.sessionManager)?.[MCP_SERVERS_SECTION];
				if (section) ev.systemPromptOptions.sections[MCP_SERVERS_SECTION] = section;
				else delete ev.systemPromptOptions.sections[MCP_SERVERS_SECTION];
			});
		};
		const resourceLoader = new DefaultResourceLoader({
			cwd, agentDir: this.agentDir, settingsManager, noExtensions: true,
			extensionFactories: [
				{ name: "codemode", builtin: true, factory: createCodemodeExtension() },
				{ name: "tool_search", builtin: true, factory: createToolSearchExtension() },
				{ name: "mcp", builtin: true, factory: ownerMcp },
			],
			additionalExtensionPaths: [MCP_EXTENSION_PATH, EXTENSION_PATH, "builtin:codemode", "builtin:tool_search", ...this.extensions],
		});
		await resourceLoader.reload();
		// Steers that wait for its next model call go in together, whatever the user's setting: in memory alone, after the
		// reload that reads the settings files.
		settingsManager.applyOverrides({ steeringMode: "all" });
		// Its prompt cache is kept warm while it runs and not after: once its turn ends, no one may answer it again. The
		// setting is global alone, read through this method where Pi has it; "off" stays off.
		const warming = settingsManager.getCacheWarmingMode?.bind(settingsManager);
		if (warming) settingsManager.getCacheWarmingMode = () => warming() === "off" ? "off" : "streaming";
		const loadErrors = resourceLoader.getExtensions().errors;
		if (loadErrors.length) throw new Error(`Extension loading failed: ${loadErrors.map(e => `${e.path}: ${e.error}`).join("; ")}`);
		if (!agent.prepared && !existsSync(sessionFile)) throw new Error(`Session file is missing: ${sessionFile}`);
		const sessionManager = agent.prepared?.sessionManager ?? SessionManager.open(sessionFile, path.dirname(sessionFile), cwd);
		const active = [...this.pi.getActiveTools().filter(n => n !== SUBMIT_RESULT_TOOL_NAME && n !== MESSAGE_USER_TOOL_NAME), ...(this.program ? [SUBMIT_RESULT_TOOL_NAME] : [])];
		const { session, modelFallbackMessage } = await createAgentSession({
			cwd, agentDir: this.agentDir, modelRuntime: (ctx.modelRegistry as unknown as { runtime: CreateOptions["modelRuntime"] }).runtime,
			settingsManager, resourceLoader, sessionManager, model: agent.prepared?.model, thinkingLevel: agent.prepared?.thinkingLevel,
			tools: [...active, ...mcpTools().map(t => t.name), "mcp__*"],
			sessionStartEvent: { type: "session_start", reason: agent.prepared ? "new" : "resume" },
		});
		session.setActiveToolsByName(active);
		if (!session.model) { session.dispose(); throw new Error(modelFallbackMessage ?? "No model available."); }
		session.subscribe(ev => {
			const pi = this.pi as { appendUsage?(r: object): void };
			if (ev.type === "entry_appended" && ev.entry.type === "usage" && (ev.entry.kind === "subagent" || ev.entry.kind === "program")) {
				pi.appendUsage?.({ kind: ev.entry.kind, provider: ev.entry.provider, model: ev.entry.model, usage: ev.entry.usage });
			}
			// A run no input of the turn waits for, as one a background command's result starts after the input ended,
			// reports its answer to the owner, so that it is not left in this Session.
			// A run that starts before any input went in is no input's; it is reported once it settles, retries included.
			if (ev.type === "agent_start" && !agent.turn?.started && !agent.unsolicited) agent.unsolicitedRun = true;
			if (ev.type === "agent_end" && agent.unsolicitedRun && !this.closing && !agent.unsolicited) {
				agent.unsolicitedRun = false;
				agent.unsolicited = session.waitForIdle().then(() => { if (!this.closing) this.reportUnsolicited(agent, session.messages); }).finally(() => { agent.unsolicited = undefined; agent.unsolicitedRun = false; });
			}
			if (ev.type !== "message_end" || ev.message.role !== "assistant") return;
			if (agent.turn?.started) addSpend(agent.turn.spent, ev.message.usage);
			addProgramSpend(this.self.id, ev.message.usage);
			pi.appendUsage?.({ kind: "subagent", provider: ev.message.provider, model: ev.message.model, usage: ev.message.usage });
		});
		const errors: ExtensionError[] = [];
		let started = false;
		const unsupported = async (): Promise<never> => { throw new Error("Session control is not supported in owned Agents."); };
		try {
			await session.bindExtensions({
				mode: "print",
				onError: e => started ? this.ctx.ui.notify(`Agent ${label(agent.record, this.ids())}: ${e.extensionPath} (${e.event}): ${e.error}`, "error") : errors.push(e),
				commandContextActions: { waitForIdle: () => session.waitForIdle(), newSession: unsupported, switchSession: unsupported, fork: unsupported, navigateTree: unsupported, reload: unsupported },
			});
			if (errors.length) throw new Error(`Extension initialization failed: ${errors.map(e => `${e.extensionPath} (${e.event}): ${e.error}`).join("; ")}`);
			started = true;
		} catch (e) {
			try { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); } finally { session.dispose(); }
			throw e;
		}
		return session;
	}
}
