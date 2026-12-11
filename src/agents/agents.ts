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
import { validateToolArguments } from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { boundText } from "../output.ts";
import {
	customMessage,
	deliver,
	messageParts,
	addProgramSpend,
	addSpend,
	label,
	liveWork,
	messageText,
	MESSAGE_TYPE,
	nodes,
	OFFLINE_RESULT,
	CANCELLED_BY_OWNER,
	CANCELLED_BY_USER,
	resolveTarget,
	scheduler,
	sender,
	shortId,
	TREE_ENTRY,
	trackTreeWork,
	treeChanged,
	visibleIds,
	type AgentState,
	type Delivery,
	type Sender,
	type Entry,
	type Notice,
	type Spend,
	type TreeMetadata,
} from "./registry.ts";
import { deferred, hold, settlesBy, waitFor, type Deferred, type Held, type WaitEnd } from "./wait.ts";
import { releaseSession } from "../roots/guard.mjs";
import { MCP_EXTENSION_PATH, toolDefinition } from "../programs/pi-patches.ts";
import { defaultSessionDir, sessionDir as rootSessionDir } from "../roots/paths.mjs";
import { readMailbox, updateMailbox } from "../roots/mailbox.ts";

const AGENT_ENTRY = "pi-agents-agent";
const INPUT_ENTRY = "pi-agents-input";
const SHUTDOWN_TIMEOUT_MS = 10_000;
const EXTENSION_PATH = fileURLToPath(new URL("../index.ts", import.meta.url));
export const SUBMIT_RESULT_TOOL_NAME = "submit_result";
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
// The system prompt section in which Pi's MCP extension lists the servers whose tools are not declared.
const MCP_SERVERS_SECTION = "mcp_servers";

/** Each Session's system prompt sections of its latest run, by its Session manager; handlers that run later still edit them. */
const promptSections = new WeakMap<object, Record<string, string>>();

export function notePromptSections(ctx: ExtensionContext, sections: Record<string, string>): void {
	promptSections.set(ctx.sessionManager, sections);
}

export type Outcome = "completed" | "failed" | "cancelled";
/** How a stop ends the inputs it stops: as cancelled, by the user or the owner, or as failed, such as on a timeout or when the caller goes offline. */
export type Ending = { outcome: Outcome; result: string };
const BY_OWNER: Ending = { outcome: "cancelled", result: CANCELLED_BY_OWNER };
type ThinkingLevel = ReturnType<ExtensionAPI["getThinkingLevel"]>;
type Model = NonNullable<ExtensionContext["model"]>;
type QueuedMessage = Parameters<AgentSession["agent"]["steer"]>[0];
type CreateOptions = NonNullable<Parameters<typeof createAgentSession>[0]>;
/** The payload of `agent:spawn`, which listeners may change; SPEC §9. */
type Spawn = {
	id: string;
	spawnerId: string;
	disown: boolean;
	cwd: string | undefined;
	entries: { customType: string; data: unknown }[];
	error?: string;
};

export interface Limits {
	maxConcurrent: number;
	maxOutstanding: number;
}

export interface InputRecord {
	id: string;
	state: "queued" | "running" | Outcome;
	result?: string;
	value?: unknown;
	offline?: boolean;
}

export interface AgentRecord {
	id: string;
	name: string;
	sessionFile: string;
	cwd: string;
	createdAt: string;
	inputs: InputRecord[];
}


function childSessionDirectory(cwd: string, currentCwd: string, currentSessionDir: string, agentDir: string): string {
	const targetDefault = defaultSessionDir(cwd, agentDir);
	if (!currentSessionDir) return path.join(targetDefault, "subagents");
	const current = path.resolve(currentSessionDir);
	const currentDefault = defaultSessionDir(currentCwd, agentDir);
	if (current === currentDefault ||
		(path.basename(current) === "subagents" && path.dirname(current) === currentDefault)) {
		return path.join(targetDefault, "subagents");
	}
	return path.basename(current) === "subagents" ? current : path.join(current, "subagents");
}

function writePreparedSession(sessionManager: SessionManager): string {
	const sessionFile = sessionManager.getSessionFile()!;
	mkdirSync(path.dirname(sessionFile), { recursive: true });
	if (!existsSync(sessionFile)) {
		const entries = [sessionManager.getHeader(), ...sessionManager.getEntries()];
		writeFileSync(sessionFile, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, { flag: "wx" });
	}
	return sessionFile;
}

function persistPreparedSession(sessionManager: SessionManager, cwd: string): SessionManager {
	const sessionFile = writePreparedSession(sessionManager);
	return SessionManager.open(sessionFile, path.dirname(sessionFile), cwd);
}

function resolveProjectTrust(cwd: string, current: ExtensionContext, agentDir: string): boolean {
	const resolvedCwd = path.resolve(cwd);
	if (resolvedCwd === path.resolve(current.cwd)) return current.isProjectTrusted();
	if (!hasTrustRequiringProjectResources(resolvedCwd)) return true;
	const saved = new ProjectTrustStore(agentDir).get(resolvedCwd);
	if (saved !== null) return saved;
	return SettingsManager.create(resolvedCwd, agentDir, { projectTrusted: false }).getDefaultProjectTrust() === "always";
}

function lastAnswer(session: AgentSession, before: number): { outcome: Outcome; result: string } {
	const assistant = [...session.messages].reverse().find((message) => message.role === "assistant");
	if (!assistant || session.getSessionStats().assistantMessages <= before) {
		return { outcome: "failed", result: "The turn ended without an answer." };
	}
	const text = assistant.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
	if (assistant.stopReason === "aborted") return { outcome: "cancelled", result: text };
	if (assistant.stopReason === "error") return { outcome: "failed", result: assistant.errorMessage || "Model request failed" };
	return { outcome: "completed", result: text };
}

export function takeQueued(agent: AgentSession["agent"]) {
	// peekQueuedMessages returns one message in one-at-a-time mode; read the queues whole.
	const queues = agent as unknown as Record<"steeringQueue" | "followUpQueue", { messages: QueuedMessage[] }>;
	const steering = queues.steeringQueue.messages.slice();
	const followUps = queues.followUpQueue.messages.slice();
	agent.clearAllQueues();
	const ours = (message: QueuedMessage): message is QueuedMessage & ReturnType<typeof customMessage> =>
		message.role === "custom" && message.customType === MESSAGE_TYPE;
	for (const message of steering) if (!ours(message)) agent.steer(message);
	for (const message of followUps) if (!ours(message)) agent.followUp(message);
	return [...steering, ...followUps].filter(ours);
}

export function steerQueued(agent: AgentSession["agent"] | undefined): boolean {
	if (!agent) return false;
	const queue = (agent as unknown as { steeringQueue: { messages: QueuedMessage[] } }).steeringQueue.messages;
	return queue.some((message) => !(message.role === "custom" && message.customType === MESSAGE_TYPE
		&& (message as { details?: { delivery?: string } }).details?.delivery === "write"));
}

export const RESULT_TAG = "agent-result";

function ended(input: InputRecord): boolean {
	// Sessions of older versions recorded "aborted".
	return input.state !== "queued" && input.state !== "running";
}

interface Input {
	text: string;
	user?: boolean;
	delivery?: "followUp" | "steer";
	sender?: Sender;
	notice?: Notice;
	record?: InputRecord;
	permit?: symbol;
	schema?: unknown;
	submitted?: { value: unknown };
	done?: Deferred;
	silent?: boolean;
	held?: boolean;
}

type Message = Pick<Input, "text" | "user" | "sender" | "notice">;

interface Turn {
	inputs: Input[];
	withheld: InputRecord[];
	pending: Message[];
	abort: AbortController;
	started: boolean;
	slot: boolean;
	since?: number;
	spent: Spend;
	finished: boolean;
	done: Deferred;
	/** How the stop that aborted it ends its inputs. */
	ending?: Ending;
}

/** The answer of a stopped turn: its partial answer, then why it stopped. */
function stopped(turn: Turn, partial: string): Ending {
	const { outcome, result } = turn.ending ?? { outcome: "cancelled", result: "" };
	return { outcome, result: [partial, result].filter(Boolean).join("\n\n") };
}

interface Prepared {
	sessionManager: SessionManager;
	model: Model;
	thinkingLevel: ThinkingLevel;
}

interface Owned {
	record: AgentRecord;
	queue: Input[];
	turn?: Turn;
	session?: AgentSession;
	loading?: Promise<AgentSession>;
	prepared?: Prepared;
	stopped?: boolean;
	persisted?: Map<string, string>;
	running?: Promise<void>;
}

export interface SpawnRequest {
	name: string;
	message: string;
	cwd?: string;
	context?: "fresh" | "fork";
	model?: string;
	thinkingLevel?: ThinkingLevel;
}

export interface WaitOutcome {
	end: WaitEnd;
	pending: AgentRecord[];
}

export class Agents {
	waiting = 0;
	private held: Held[] = [];
	private agents = new Map<string, Owned>();
	private change = deferred();
	private closing = false;

	constructor(
		private pi: ExtensionAPI,
		private self: { id: string; rootId: string; scopeId: string; ownerId?: string; name(): string | undefined },
		private ctx: ExtensionContext,
		private agentDir: string,
		private limits: Limits,
		private extensions: string[],
		private program = false,
	) {}

	setContext(ctx: ExtensionContext): void {
		this.ctx = ctx;
	}

	owned(): Array<Omit<Entry, "ownerId">> {
		return [...this.agents.values()].map((agent) => ({
			id: agent.record.id,
			name: agent.record.name,
			cwd: agent.record.cwd,
			state: this.state(agent),
			sessionFile: agent.record.sessionFile,
			createdAt: agent.record.createdAt,
		}));
	}

	live(): boolean {
		return [...this.agents.values()].some((agent) => agent.turn !== undefined || agent.queue.length > 0);
	}

	counts(id: string): { state: AgentState; pending: number; since?: number; spent?: Spend } | undefined {
		const agent = this.agents.get(id);
		if (!agent) return undefined;
		return { state: this.state(agent), pending: agent.queue.length, since: agent.turn?.since, spent: agent.turn?.spent };
	}

	// Waiting: in a `wait`, or its turn ended while its background work, owned Agents and background Programs, goes on and wakes it when it returns.
	private state(agent: Owned): AgentState {
		if (!agent.turn) {
			const node = nodes.get(agent.record.id);
			return node && liveWork(node) > 0 ? "waiting" : "idle";
		}
		if (!agent.turn.slot) return "queued";
		return (nodes.get(agent.record.id)?.agents.waiting ?? 0) > 0 ? "waiting" : "running";
	}

	conversation(id: string): {
		session?: AgentSession;
		messages: AgentSession["messages"];
		cwd: string;
		model?: { provider: string; modelId: string };
		thinkingLevel?: string;
	} | undefined {
		const agent = this.agents.get(id);
		if (!agent) return undefined;
		const { session, record } = agent;
		if (session) {
			const model = session.model && { provider: session.model.provider, modelId: session.model.id };
			return { session, messages: session.messages, cwd: record.cwd, model, thinkingLevel: session.thinkingLevel };
		}
		const manager = agent.prepared?.sessionManager ??
			(existsSync(record.sessionFile) ? SessionManager.open(record.sessionFile, path.dirname(record.sessionFile), record.cwd) : undefined);
		const context = manager?.buildSessionContext();
		if (manager && !agent.prepared) releaseSession(manager);
		return { messages: context?.messages ?? [], cwd: record.cwd, model: context?.model ?? undefined, thinkingLevel: context?.thinkingLevel };
	}

	prompt(id: string, text: string, delivery: "followUp" | "steer"): void {
		this.add(this.agent(id), { text, user: true, delivery, permit: this.reserve() }, delivery);
	}

	userQueue(id: string, withdraw = false): Array<{ text: string; delivery: "followUp" | "steer" }> {
		const agent = this.agents.get(id);
		if (!agent) return [];
		const turn = agent.turn;
		const queued = [...turn && !turn.started ? turn.inputs : [], ...agent.queue].filter((input) => input.user);
		const pending = turn?.pending.filter((message) => message.user) ?? [];
		const session = turn?.started ? agent.session?.agent : undefined;
		const queue = session && (session as unknown as { steeringQueue: { messages: QueuedMessage[] } }).steeringQueue.messages.slice();
		const user = (message: QueuedMessage) => message.role === "custom" && message.customType === MESSAGE_TYPE
			&& Boolean((message as { details?: { user?: boolean } }).details?.user);
		const steering = queue?.filter(user) ?? [];
		const joined = [...pending.map(({ text }) => text), ...steering.map((message) => messageParts(message as Parameters<typeof messageParts>[0]).text)];
		if (withdraw && queued.length + joined.length > 0) {
			const ending = [...queued];
			for (const text of joined) {
				const input = turn!.inputs.find((input) => input.user && input.text === text && !ending.includes(input));
				if (input) ending.push(input);
			}
			if (turn) turn.inputs = turn.inputs.filter((input) => !ending.includes(input));
			agent.queue = agent.queue.filter((input) => !input.user);
			if (turn) turn.pending = turn.pending.filter((message) => !message.user);
			if (session && steering.length > 0) {
				session.clearSteeringQueue();
				for (const message of queue!) if (!user(message)) session.steer(message);
			}
			this.end(agent, ending, "cancelled", "");
			if (turn && !turn.started && turn.inputs.length === 0) turn.abort.abort();
			this.changed();
		}
		const inputs = [
			...queued.map(({ text, delivery }) => ({ text, delivery: delivery! })),
			...joined.map((text) => ({ text, delivery: "steer" as const })),
		];
		return [...inputs.filter(({ delivery }) => delivery === "steer"), ...inputs.filter(({ delivery }) => delivery === "followUp")];
	}

	open(id: string): Promise<AgentSession> {
		return this.load(this.agent(id));
	}

	async abortAgent(id: string): Promise<boolean> {
		const agent = this.agents.get(id);
		return agent ? this.abort(agent, { ending: { outcome: "cancelled", result: CANCELLED_BY_USER } }) : false;
	}

	ownedTarget(target: string): Owned {
		const entry = resolveTarget(this.self.scopeId, target);
		const agent = this.agents.get(entry.id);
		if (!agent) throw new Error(`${label(entry, this.ids())} is not owned by the caller.`);
		return agent;
	}

	ids(): string[] {
		return visibleIds(this.self.scopeId, this.self.ownerId === undefined);
	}

	spawn(request: SpawnRequest): { record: AgentRecord; queued: boolean } {
		if (this.closing) throw new Error("The caller is offline.");
		const permit = this.reserve();
		let agent: Owned;
		try {
			agent = this.create(request);
		} catch (error) {
			scheduler.releaseOutstanding(this.self.rootId, permit);
			throw error;
		}
		const self = { id: this.self.id, name: this.self.name() };
		const text = messageText(self, true, "followUp", request.message, this.ids());
		const queued = this.enqueue(agent, { text, sender: sender(self, this.ids()), permit, record: this.newRecord(agent) });
		return { record: agent.record, queued };
	}

	create(request: Omit<SpawnRequest, "message">, id?: string): Owned {
		if (this.closing) throw new Error("The caller is offline.");
		const name = request.name.trim();
		const existing = [...this.agents.values()].find((agent) => agent.record.name === name);
		if (existing) throw new Error(`Name "${name}" is already used by ${shortId(existing.record.id, this.ids())}.`);
		const prepared = this.prepare(request, name, id);
		const agent: Owned = {
			record: {
				id: prepared.sessionManager.getSessionId(),
				name,
				sessionFile: prepared.sessionManager.getSessionFile()!,
				cwd: prepared.sessionManager.getCwd(),
				createdAt: new Date().toISOString(),
				inputs: [],
			},
			queue: [],
			prepared,
		};
		this.agents.set(agent.record.id, agent);
		return agent;
	}

	async request(id: string, text: string, delivery: "followUp" | "steer", from: Sender, schema?: unknown, timeoutMs?: number): Promise<{ record: InputRecord; timedOut: boolean }> {
		const agent = this.agent(id);
		const input: Input = { text, sender: from, permit: this.reserve(), record: this.newRecord(agent), done: deferred() };
		if (schema !== undefined) input.schema = schema;
		this.add(agent, input, delivery);
		let stopping: Promise<void> | undefined;
		const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
			stopping = this.cancel(agent, input, { outcome: "failed", result: `Timed out after ${timeoutMs / 1000} seconds.` });
			stopping.catch(() => {});
		}, timeoutMs);
		try {
			await input.done!.promise;
		} finally {
			clearTimeout(timer);
		}
		await stopping;
		return { record: input.record!, timedOut: stopping !== undefined && input.record!.state === "failed" };
	}

	submit(id: string, value: unknown): void {
		const input = this.agents.get(id)?.turn?.inputs.find((candidate) => candidate.schema !== undefined);
		if (!input) throw new Error("No current input asks for a result.");
		const args = validateToolArguments(
			{ name: SUBMIT_RESULT_TOOL_NAME, description: "", parameters: { type: "object", properties: { value: input.schema }, required: ["value"] } as never },
			{ type: "toolCall", id: "", name: SUBMIT_RESULT_TOOL_NAME, arguments: { value } as never },
		) as { value: unknown };
		input.submitted = { value: args.value };
	}

	accept(id: string, text: string, delivery: Delivery, options: { fromOwner: boolean; notice?: Notice; sender?: Sender }): { queued: boolean } {
		const agent = this.agent(id);
		if (agent.stopped && !options.fromOwner) delivery = "write";
		if (delivery === "write") {
			this.write(agent, text, options.sender, options.notice);
			return { queued: false };
		}
		const permit = options.notice ? undefined : this.reserve();
		const input: Input = { text, sender: options.sender, notice: options.notice, permit, record: options.fromOwner && !options.notice ? this.newRecord(agent) : undefined };
		return { queued: this.add(agent, input, delivery) };
	}

	async wait(targets: Owned[] | undefined, timeoutSeconds: number, signal?: AbortSignal, steered?: () => boolean): Promise<WaitOutcome> {
		const unique = [...new Set(targets ?? [...this.agents.values()])].filter((agent) => this.pending(agent));
		if (unique.length === 0) return { end: "nothing", pending: [] };
		const suspended = this.self.ownerId !== undefined && scheduler.suspend(this.self.rootId, this.self.id);
		this.markWaiting(1);
		try {
			return await waitFor(
				{ waits: this.held, change: () => this.change.promise, closing: () => this.closing, notify: (text, notice) => this.notify(text, notice) },
				unique.map((agent) => agent.record.id),
				() => unique.filter((agent) => this.pending(agent)).map((agent) => agent.record),
				timeoutSeconds,
				signal,
				steered,
			);
		} finally {
			this.markWaiting(-1);
			if (suspended) await scheduler.resume(this.self.rootId, this.self.id, this.limits.maxConcurrent, signal);
		}
	}

	async abort(agent: Owned, { silent = false, deadline = Date.now() + SHUTDOWN_TIMEOUT_MS, ending = BY_OWNER }: { silent?: boolean; deadline?: number; ending?: Ending } = {}): Promise<boolean> {
		const turn = agent.turn;
		if (!turn && agent.queue.length === 0) return false;
		if (silent) {
			const inputs = [...agent.queue, ...(turn?.inputs ?? [])];
			for (const input of inputs) input.silent = true;
			this.settle(inputs.flatMap((input) => input.record ? [input.record] : []));
		}
		this.end(agent, agent.queue.splice(0), ending.outcome, ending.result, { withhold: turn?.withheld });
		this.changed();
		if (turn) await this.stop(agent, turn, deadline, ending);
		return true;
	}

	private async cancel(agent: Owned, input: Input, ending: Ending): Promise<void> {
		const index = agent.queue.indexOf(input);
		if (index !== -1) {
			agent.queue.splice(index, 1);
			this.end(agent, [input], ending.outcome, ending.result);
			this.changed();
		} else if (agent.turn?.inputs.includes(input)) {
			await this.stop(agent, agent.turn, Date.now() + SHUTDOWN_TIMEOUT_MS, ending);
		}
	}

	private async stop(agent: Owned, turn: Turn, deadline: number, ending: Ending): Promise<void> {
		agent.stopped = true;
		turn.ending ??= ending;
		turn.abort.abort();
		const stopping = (async () => {
			if (turn.started && agent.session) {
				agent.session.abortCompaction();
				agent.session.abortRetry();
				await agent.session.abort();
			}
			await turn.done.promise;
		})();
		if (!await settlesBy(stopping, deadline)) {
			this.finish(agent, turn, turn.ending);
			throw new Error(`Agent ${label(agent.record, this.ids())} did not stop within the timeout and may still be running.`);
		}
	}

	restore(ctx: ExtensionContext): void {
		const records = new Map<string, AgentRecord>();
		for (const entry of ctx.sessionManager.getEntries()) {
			if (entry.type !== "custom") continue;
			if (entry.customType === AGENT_ENTRY) {
				const data = entry.data as Omit<AgentRecord, "inputs"> & { inputs?: InputRecord[] };
				records.set(data.id, { ...data, inputs: data.inputs ?? records.get(data.id)?.inputs ?? [] });
			} else if (entry.customType === INPUT_ENTRY) {
				const { agentId, ...input } = entry.data as InputRecord & { agentId: string };
				const inputs = records.get(agentId)?.inputs;
				if (!inputs) continue;
				const index = inputs.findIndex((candidate) => candidate.id === input.id);
				if (index === -1) inputs.push(input);
				else inputs[index] = input;
			}
		}
		for (const record of records.values()) {
			const agent: Owned = { record, queue: [], persisted: new Map(record.inputs.map((input) => [input.id, JSON.stringify(input)])) };
			this.agents.set(record.id, agent);
			if (!record.inputs.some((input) => !ended(input))) continue;
			for (const input of record.inputs) {
				if (ended(input)) continue;
				input.state = "failed";
				input.result = "The process exited before this input ended.";
				input.offline = true;
			}
			this.persist(agent);
		}
	}

	reportOffline(): void {
		if (this.program) return;
		const inputs = readMailbox(this.self.id).outbox;
		if (inputs.length === 0) return;
		const ids = this.ids();
		const notices = inputs.map(({ id, agentId, name }) => {
			const short = shortId(agentId, ids);
			const input = this.agents.get(agentId)?.record.inputs.find((candidate) => candidate.id === id);
			if (!input || input.offline) {
				return { text: `<${RESULT_TAG} name="${name}" id="${short}" status="failed">\n${OFFLINE_RESULT}\n</${RESULT_TAG}>`, result: { name, id: short, status: "failed", body: OFFLINE_RESULT } };
			}
			const { kept, notice, details } = boundText(input.result ?? "", "pi-agents-notification");
			return {
				text: `<${RESULT_TAG} name="${name}" id="${short}" status="${input.state}">\n${kept}\n</${RESULT_TAG}>${notice ? `\n\n${notice}` : ""}`,
				result: { name, id: short, status: input.state, body: kept, ...(notice && { notice }), ...details },
			};
		});
		this.pi.sendMessage(customMessage(notices.map(({ text }) => text).join("\n\n"), "write", { notice: { results: notices.map(({ result }) => result) } }), { deliverAs: "steer" });
		updateMailbox(this.self.id, (mailbox) => { mailbox.outbox = []; });
	}

	async shutdown(): Promise<void> {
		this.closing = true;
		const deadline = Date.now() + SHUTDOWN_TIMEOUT_MS;
		const agents = [...this.agents.values()];
		const aborted = await Promise.allSettled(agents.map((agent) => this.abort(agent, { deadline, ending: { outcome: "failed", result: OFFLINE_RESULT } })));
		const close = async (agent: Owned, session: AgentSession) => {
			try {
				if (!await settlesBy(session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }), deadline)) {
					throw new Error(`Agent ${label(agent.record, this.ids())} did not shut down within the timeout and may still be running.`);
				}
			} finally {
				session.dispose();
				agent.session = undefined;
			}
		};
		const closed = await Promise.allSettled(agents.map(async (agent) => {
			const loading = agent.loading;
			if (!agent.session && loading && !await settlesBy(loading, deadline)) {
				void loading.then((late) => close(agent, late).catch(() => {}), () => {
					if (agent.prepared) releaseSession(agent.prepared.sessionManager);
				});
				throw new Error(`Agent ${label(agent.record, this.ids())} did not shut down within the timeout and may still be running.`);
			}
			const session = agent.session ?? await loading?.catch(() => undefined);
			if (session) await close(agent, session);
			else if (agent.prepared) releaseSession(agent.prepared.sessionManager);
		}));
		const errors = [...aborted, ...closed].flatMap((result) => result.status === "rejected" ? [result.reason] : []);
		if (errors.length > 0) throw new Error(errors.map((error) => error instanceof Error ? error.message : String(error)).join("\n"));
	}

	private write(agent: Owned, text: string, from?: Sender, notice?: Notice): void {
		const message = customMessage(text, "write", { sender: from, notice });
		const session = agent.session;
		if (session?.isStreaming) {
			session.agent.steer({ role: "custom", ...message, timestamp: Date.now() });
			return;
		}
		if (session) {
			void session.sendCustomMessage(message, { triggerTurn: false });
			return;
		}
		void this.load(agent).then(
			(loaded) => loaded.sendCustomMessage(message, { triggerTurn: false }),
			(error) => console.warn(`[pi-agents] write to ${agent.record.id} failed: ${error instanceof Error ? error.message : String(error)}`),
		);
	}

	private enqueue(agent: Owned, input: Input): boolean {
		const queued = !agent.turn && !scheduler.hasCapacity(this.self.rootId, this.limits.maxConcurrent);
		agent.queue.push(input);
		this.persist(agent);
		this.changed();
		this.pump(agent);
		return queued;
	}

	private add(agent: Owned, input: Input, delivery: "followUp" | "steer"): boolean {
		if (input.user && agent.turn?.abort.signal.aborted) {
			input.held = true;
			agent.queue.push(input);
			this.changed();
			return false;
		}
		agent.stopped = false;
		if (delivery !== "steer" || !agent.turn || agent.turn.abort.signal.aborted) return this.enqueue(agent, input);
		this.join(agent, agent.turn, input);
		return false;
	}

	private join(agent: Owned, turn: Turn, input: Input): void {
		turn.inputs.push(input);
		if (input.record && turn.started) input.record.state = "running";
		this.persist(agent);
		this.changed();
		if (!turn.started) return;
		if (agent.session?.isStreaming) {
			agent.session.agent.steer({ role: "custom", ...customMessage(input.text, "steer", { user: input.user, sender: input.sender, notice: input.notice }), timestamp: Date.now() });
		} else {
			turn.pending.push({ text: input.text, user: input.user, sender: input.sender, notice: input.notice });
		}
	}

	private pump(agent: Owned): void {
		if (agent.turn || agent.running || this.closing) return;
		const head = agent.queue.find((input) => !input.held);
		if (!head) return;
		const steers = agent.queue.filter((input) => input.held && input.delivery === "steer");
		agent.queue = agent.queue.filter((input) => input !== head && !steers.includes(input));
		for (const input of agent.queue) input.held = false;
		const turn: Turn = { inputs: [head, ...steers], withheld: [], pending: [], abort: new AbortController(), started: false, slot: false, spent: { cost: 0, tokens: 0, unpriced: false }, finished: false, done: deferred() };
		agent.turn = turn;
		agent.running = this.runTurn(agent, turn).finally(() => {
			agent.running = undefined;
			this.pump(agent);
		});
	}

	private async runTurn(agent: Owned, turn: Turn): Promise<void> {
		let answer: Ending = { outcome: "cancelled", result: "" };
		try {
			await scheduler.acquireQueued(this.self.rootId, agent.record.id, this.limits.maxConcurrent, turn.abort.signal);
			turn.slot = true;
			turn.since = Date.now();
			const session = await this.load(agent);
			turn.abort.signal.throwIfAborted();
			const before = session.getSessionStats().assistantMessages;
			turn.started = true;
			for (const input of turn.inputs) if (input.record) input.record.state = "running";
			this.persist(agent);
			this.changed();
			let batch: Message[] = turn.inputs.map(({ text, user, sender, notice }) => ({ text, user, sender, notice }));
			let reminded = false;
			while (batch.length > 0 && !turn.abort.signal.aborted) {
				for (const { text, ...rest } of batch.slice(0, -1)) await session.sendCustomMessage(customMessage(text, "steer", rest), { triggerTurn: false });
				const { text, ...rest } = batch.at(-1)!;
				await session.sendCustomMessage(customMessage(text, "steer", rest), { triggerTurn: true });
				await session.waitForIdle();
				const leftover = takeQueued(session.agent);
				for (const message of leftover) {
					if (message.details.delivery === "write") await session.sendCustomMessage(message, { triggerTurn: false });
				}
				batch = [
					...turn.pending.splice(0),
					...leftover.flatMap((message) => message.details.delivery === "write" ? [] : [messageParts(message)]),
				];
				if (batch.length === 0 && !reminded && turn.inputs.some((input) => input.schema !== undefined && !input.submitted) && lastAnswer(session, before).outcome === "completed") {
					reminded = true;
					batch = [{ text: `You have not called \`${SUBMIT_RESULT_TOOL_NAME}\` yet. Call it with a \`value\` that matches the JSON Schema.` }];
				}
			}
			const last = lastAnswer(session, before);
			answer = !turn.abort.signal.aborted ? last : stopped(turn, last.outcome === "failed" ? "" : last.result);
		} catch (error) {
			answer = !turn.abort.signal.aborted ? { outcome: "failed", result: error instanceof Error ? error.message : String(error) } : stopped(turn, "");
		} finally {
			this.finish(agent, turn, answer);
		}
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
		const notices: InputRecord[] = [];
		const silenced: InputRecord[] = [];
		let changed = false;
		for (const input of inputs) {
			if (input.permit) scheduler.releaseOutstanding(this.self.rootId, input.permit);
			input.permit = undefined;
			const record = input.record;
			if (!record || ended(record)) continue;
			changed = true;
			record.state = outcome;
			record.result = result;
			if (this.closing) record.offline = true;
			if (input.schema !== undefined && outcome !== "cancelled") {
				if (input.submitted) {
					record.state = "completed";
					record.value = input.submitted.value;
				} else if (outcome === "completed") {
					record.state = "failed";
					record.result = `The turn ended without calling ${SUBMIT_RESULT_TOOL_NAME}.`;
				}
			}
			input.done?.resolve();
			(input.silent ? silenced : notices).push(record);
		}
		if (changed) this.persist(agent);
		this.settle(silenced);
		if (withhold) {
			withhold.push(...notices);
			return;
		}
		const answers = new Map<string, InputRecord[]>();
		for (const record of [...notices, ...withheld]) {
			const key = JSON.stringify([record.state, record.result]);
			answers.set(key, [...answers.get(key) ?? [], record]);
		}
		for (const records of answers.values()) this.notifyLater(agent, records);
	}

	private notifyLater(agent: Owned, records: InputRecord[]): void {
		if (this.program) return;
		const record = records[0]!;
		const release = trackTreeWork(this.self.rootId);
		queueMicrotask(() => {
			try {
				if (this.closing) return;
				const { kept, notice, details } = boundText(record.result ?? "", "pi-agents-notification");
				const id = shortId(agent.record.id, this.ids());
				const text = `<${RESULT_TAG} name="${agent.record.name}" id="${id}" status="${record.state}">\n${kept}\n</${RESULT_TAG}>${notice ? `\n\n${notice}` : ""}`;
				const result = { name: agent.record.name, id, status: record.state, body: kept, ...(notice && { notice }), ...details };
				const settle = () => this.settle(records);
				if (!hold(this.held, agent.record.id, { text, result, settle }) && this.notify(text, { results: [result] })) settle();
			} finally {
				release();
			}
		});
	}

	notify(text: string, notice: Notice): boolean {
		try {
			deliver(undefined, { id: this.self.id, name: this.self.name(), ownerId: this.self.ownerId, cwd: "", state: "running" }, "steer", text, notice);
			return true;
		} catch (error) {
			console.warn(`[pi-agents] notification failed: ${error instanceof Error ? error.message : String(error)}`);
			return false;
		}
	}

	async whileSuspended<T>(work: () => Promise<T>, signal?: AbortSignal, waiting = false): Promise<T> {
		const suspended = this.self.ownerId !== undefined && scheduler.suspend(this.self.rootId, this.self.id);
		if (waiting) this.markWaiting(1);
		try {
			return await work();
		} finally {
			if (waiting) this.markWaiting(-1);
			if (suspended) await scheduler.resume(this.self.rootId, this.self.id, this.limits.maxConcurrent, signal);
		}
	}

	private markWaiting(delta: number): void {
		this.waiting += delta;
		treeChanged();
	}

	private agent(id: string): Owned {
		const agent = this.agents.get(id);
		if (!agent) throw new Error(`Agent ${id} is not owned by ${this.self.id}.`);
		if (this.closing) throw new Error(`Agent ${label(agent.record, this.ids())} is offline.`);
		return agent;
	}

	private pending(agent: Owned): boolean {
		return agent.record.inputs.some((input) => !ended(input));
	}

	private newRecord(agent: Owned): InputRecord {
		const record: InputRecord = { id: `${agent.record.id}:${agent.record.inputs.length + 1}`, state: "queued" };
		agent.record.inputs.push(record);
		if (!this.program) updateMailbox(this.self.id, (mailbox) => { mailbox.outbox.push({ id: record.id, agentId: agent.record.id, name: agent.record.name }); });
		return record;
	}

	private settle(records: InputRecord[]): void {
		if (this.program || records.length === 0) return;
		updateMailbox(this.self.id, (mailbox) => {
			const kept = mailbox.outbox.filter((input) => !records.some((record) => record.id === input.id));
			if (kept.length === mailbox.outbox.length) return false;
			mailbox.outbox = kept;
		});
	}

	private reserve(): symbol {
		const permit = scheduler.reserveOutstanding(this.self.rootId, this.limits.maxOutstanding);
		if (!permit) throw new Error(`Input rejected: ${this.limits.maxOutstanding} inputs have not ended. Wait for results or abort an Agent.`);
		return permit;
	}

	private persist(agent: Owned): void {
		if (this.program) return;
		if (this.closing && !agent.record.inputs.some((input) => !ended(input))) return;
		if (!agent.persisted) {
			const { inputs: _, ...metadata } = agent.record;
			this.pi.appendEntry(AGENT_ENTRY, metadata);
			agent.persisted = new Map();
		}
		for (const input of agent.record.inputs) {
			const json = JSON.stringify(input);
			if (agent.persisted.get(input.id) === json) continue;
			this.pi.appendEntry(INPUT_ENTRY, { agentId: agent.record.id, ...input });
			agent.persisted.set(input.id, json);
		}
	}

	private changed(): void {
		const previous = this.change;
		this.change = deferred();
		previous.resolve();
		treeChanged();
	}

	disown(request: Omit<SpawnRequest, "message" | "context">): { id: string; name: string } {
		const ctx = this.ctx;
		const name = request.name.trim();
		const { model, thinkingLevel } = this.resolveModel(request);
		const child = this.announce(randomUUID(), true, request.cwd);
		const cwd = path.resolve(ctx.cwd, child.cwd ?? ".");
		// Where Pi keeps the cwd's Sessions without `--session-dir`, which the daemon searches.
		const configured = path.resolve(rootSessionDir());
		const sessionDir = configured === path.resolve(this.agentDir, "sessions") ? defaultSessionDir(cwd, this.agentDir) : configured;
		const sessionManager = SessionManager.create(cwd, sessionDir, { id: child.id });
		sessionManager.appendSessionInfo(name);
		sessionManager.appendModelChange(model.provider, model.id);
		sessionManager.appendThinkingLevelChange(thinkingLevel);
		for (const entry of child.entries) sessionManager.appendCustomEntry(entry.customType, entry.data);
		try {
			writePreparedSession(sessionManager);
		} finally {
			releaseSession(sessionManager);
		}
		return { id: sessionManager.getSessionId(), name };
	}

	/** Tells other extensions about a child Session before it is created; a listener can add entries to it, change its `cwd`, or refuse it. */
	private announce(id: string, disown: boolean, cwd: string | undefined): Spawn {
		const child: Spawn = { id, spawnerId: this.ctx.sessionManager.getSessionId(), disown, cwd, entries: [] };
		// Event bus handlers run synchronously and their exceptions are only logged, so a listener refuses through `error`.
		this.pi.events.emit("agent:spawn", child);
		if (child.error) throw new Error(child.error);
		return child;
	}

	private resolveModel(request: Pick<SpawnRequest, "model" | "thinkingLevel">): Pick<Prepared, "model" | "thinkingLevel"> {
		const ctx = this.ctx;
		let model = ctx.model;
		if (request.model !== undefined) {
			const separator = request.model.indexOf("/");
			model = separator > 0
				? ctx.modelRegistry.find(request.model.slice(0, separator), request.model.slice(separator + 1))
				: undefined;
			if (!model) throw new Error(`Unknown model "${request.model}". Use provider/modelId.`);
		}
		if (!model) throw new Error("Cannot spawn an Agent without a model.");
		return { model, thinkingLevel: request.thinkingLevel ?? this.pi.getThinkingLevel() };
	}

	private prepare(request: Omit<SpawnRequest, "message">, name: string, id?: string): Prepared {
		const ctx = this.ctx;
		const { model, thinkingLevel } = this.resolveModel(request);
		const child = this.announce(id ?? randomUUID(), false, request.cwd);
		const cwd = path.resolve(ctx.cwd, child.cwd ?? ".");
		const sessionManager = SessionManager.create(cwd, childSessionDirectory(cwd, ctx.cwd, ctx.sessionManager.getSessionDir(), this.agentDir), {
			id: child.id,
			parentSession: ctx.sessionManager.getSessionFile(),
		});
		try {
			const scopeId = this.program ? sessionManager.getSessionId() : this.self.scopeId;
			sessionManager.appendCustomEntry(TREE_ENTRY, { rootId: this.self.rootId, ownerId: this.self.id, scopeId } satisfies TreeMetadata);
			sessionManager.appendSessionInfo(name);
			sessionManager.appendModelChange(model.provider, model.id);
			sessionManager.appendThinkingLevelChange(thinkingLevel);
			for (const entry of child.entries) sessionManager.appendCustomEntry(entry.customType, entry.data);
			if (request.context === "fork") {
				// Tools run after Pi persists the assistant message that called them; fork before it
				// so the child never inherits a tool call without its result.
				const messages = (ctx.sessionManager as SessionManager).buildSessionContext().messages;
				const last = messages.at(-1);
				const forked = last?.role === "assistant" && last.content.some((part) => part.type === "toolCall") ? messages.slice(0, -1) : messages;
				for (const message of forked) sessionManager.appendMessage(structuredClone(message) as Parameters<SessionManager["appendMessage"]>[0]);
			}
			return { sessionManager: persistPreparedSession(sessionManager, cwd), model, thinkingLevel };
		} finally {
			releaseSession(sessionManager);
		}
	}

	private load(agent: Owned): Promise<AgentSession> {
		if (agent.session) return Promise.resolve(agent.session);
		agent.loading ??= this.createSession(agent).then((session) => {
			agent.session = session;
			agent.prepared = undefined;
			return session;
		}).finally(() => { agent.loading = undefined; });
		return agent.loading;
	}

	private async createSession(agent: Owned): Promise<AgentSession> {
		const ctx = this.ctx;
		const { cwd, sessionFile } = agent.record;
		const settingsManager = SettingsManager.create(cwd, this.agentDir, { projectTrusted: resolveProjectTrust(cwd, ctx, this.agentDir) });
		const mcpTools = () => this.pi.getAllTools()
			.filter((tool) => tool.sourceInfo.path === MCP_EXTENSION_PATH && tool.exposure !== "hidden")
			.map((tool) => toolDefinition(this.ctx.sessionManager, tool.name)!);
		const ownerMcp = (child: ExtensionAPI) => {
			const registered = new Map<string, ToolDefinition>();
			const sync = () => {
				const current = new Map(mcpTools().map((definition) => [definition.name, definition]));
				// Pi cannot unregister a tool; as the owner's MCP extension does, one the owner no longer has becomes hidden.
				for (const [name, definition] of registered) {
					if (!current.has(name)) current.set(name, definition.exposure === "hidden" ? definition : { ...definition, exposure: "hidden" });
				}
				for (const [name, definition] of current) {
					if (registered.get(name) === definition) continue;
					registered.set(name, definition);
					child.registerTool(definition);
				}
			};
			sync();
			child.on("mcp_servers_change", () => {});
			child.on("before_agent_start", (event) => {
				const wasDirect = new Set([...registered.values()].filter((tool) => tool.exposure === "direct").map((tool) => tool.name));
				sync();
				// Direct MCP tools follow the owner. A tool that stopped being direct must not keep its old declaration.
				const owner = this.pi.getActiveTools();
				const definitions = mcpTools();
				const direct = new Set(definitions.filter((tool) => tool.exposure === "direct").map((tool) => tool.name));
				const active = child.getActiveTools();
				const next = [...active.filter((name) => direct.has(name) ? owner.includes(name) : !wasDirect.has(name)), ...[...direct].filter((name) => owner.includes(name) && !active.includes(name))];
				if (next.length !== active.length || next.some((name) => !active.includes(name))) child.setActiveTools(next);
				// Pi copied these options before this hook; the freshly registered tools must update that copy too.
				for (const definition of registered.values()) {
					event.systemPromptOptions.toolSnippets[definition.name] = definition.promptSnippet?.trim() ?? "";
					event.systemPromptOptions.toolGuidelines[definition.name] = definition.promptGuidelines ?? [];
				}
				const section = promptSections.get(this.ctx.sessionManager)?.[MCP_SERVERS_SECTION];
				if (section) event.systemPromptOptions.sections[MCP_SERVERS_SECTION] = section;
				else delete event.systemPromptOptions.sections[MCP_SERVERS_SECTION];
			});
		};
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir: this.agentDir,
			settingsManager,
			noExtensions: true,
			extensionFactories: [
				{ name: "codemode", builtin: true, factory: createCodemodeExtension() },
				{ name: "tool_search", builtin: true, factory: createToolSearchExtension() },
				// It stands in for the built-in MCP extension, so the Agents this Agent owns find these tools as MCP tools too.
				{ name: "mcp", builtin: true, factory: ownerMcp },
			],
			// The owner's MCP tools first, which it syncs before a prompt, so that the `program` section pi-agents writes then lists them.
			additionalExtensionPaths: [MCP_EXTENSION_PATH, EXTENSION_PATH, "builtin:codemode", "builtin:tool_search", ...this.extensions],
		});
		await resourceLoader.reload();
		const loadErrors = resourceLoader.getExtensions().errors;
		if (loadErrors.length > 0) throw new Error(`Extension loading failed: ${loadErrors.map((error) => `${error.path}: ${error.error}`).join("; ")}`);
		if (!agent.prepared && !existsSync(sessionFile)) throw new Error(`Session file is missing: ${sessionFile}`);
		const sessionManager = agent.prepared?.sessionManager ?? SessionManager.open(sessionFile, path.dirname(sessionFile), cwd);
		const active = [
			...this.pi.getActiveTools().filter((name) => name !== SUBMIT_RESULT_TOOL_NAME),
			...(this.program ? [SUBMIT_RESULT_TOOL_NAME] : []),
		];
		const { session, modelFallbackMessage } = await createAgentSession({
			cwd,
			agentDir: this.agentDir,
			// Share the owner's model runtime so extension-registered providers and auth carry over.
			modelRuntime: (ctx.modelRegistry as unknown as { runtime: CreateOptions["modelRuntime"] }).runtime,
			settingsManager,
			resourceLoader,
			sessionManager,
			model: agent.prepared?.model,
			thinkingLevel: agent.prepared?.thinkingLevel,
			// Naming an MCP tool allows only the MCP tools named, so all of them are, and only the owner's active tools stay active.
			tools: [...active, ...mcpTools().map((tool) => tool.name), "mcp__*"],
			sessionStartEvent: { type: "session_start", reason: agent.prepared ? "new" : "resume" },
		});
		session.setActiveToolsByName(active);
		if (!session.model) {
			session.dispose();
			throw new Error(modelFallbackMessage ?? "No model available.");
		}
		session.subscribe((event) => {
			const pi = this.pi as { appendUsage?(record: object): void };
			if (event.type === "entry_appended" && event.entry.type === "usage" && (event.entry.kind === "subagent" || event.entry.kind === "program")) {
				const { kind, provider, model, usage } = event.entry;
				pi.appendUsage?.({ kind, provider, model, usage });
			}
			if (event.type !== "message_end" || event.message.role !== "assistant") return;
			if (agent.turn?.started) addSpend(agent.turn.spent, event.message.usage);
			addProgramSpend(this.self.id, event.message.usage);
			const { provider, model, usage } = event.message;
			pi.appendUsage?.({ kind: "subagent", provider, model, usage });
		});
		const errors: ExtensionError[] = [];
		let started = false;
		const unsupported = async (): Promise<never> => { throw new Error("Session control is not supported in owned Agents."); };
		try {
			await session.bindExtensions({
				mode: "print",
				// Errors after startup, as in a handler during a turn, do not fail the turn; the owner's user is told of them.
				onError: (error) => started
					? this.ctx.ui.notify(`Agent ${label(agent.record, this.ids())}: ${error.extensionPath} (${error.event}): ${error.error}`, "error")
					: errors.push(error),
				commandContextActions: {
					waitForIdle: () => session.waitForIdle(),
					newSession: unsupported,
					switchSession: unsupported,
					fork: unsupported,
					navigateTree: unsupported,
					reload: unsupported,
				},
			});
			if (errors.length > 0) {
				throw new Error(`Extension initialization failed: ${errors.map((error) => `${error.extensionPath} (${error.event}): ${error.error}`).join("; ")}`);
			}
			started = true;
		} catch (error) {
			try { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); }
			finally { session.dispose(); }
			throw error;
		}
		return session;
	}
}
