import { AsyncLocalStorage } from "node:async_hooks";
import type { CodemodeResult, CodemodeTool } from "@earendil-works/pi-codemode";
import type { AgentToolResult, AgentToolUpdateCallback, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { loadCodemode, loadPiCodemode, loadPiWorkerSource } from "./codemode.ts";
import type { DetachedCallOptions } from "./pi-patches.ts";
import { CANCELLED_BY_OWNER, CANCELLED_BY_USER, OFFLINE_RESULT } from "../agents/registry.ts";

export const PROGRAM_TOOL_NAME = "program";
export const CLEANUP_TIMEOUT_MS = 15_000;

export type ProgramOutcome = "succeeded" | "failed" | "cancelled";

export interface ProgramFiles {
	read: string[];
	written: string[];
	edited: string[];
}

/** A call in codemode's `details.calls`. */
interface CallRecord {
	id: string;
	name: string;
	args: string;
	status: "running" | "ok" | "error" | "cancelled";
	durationMs?: number;
	error?: string;
}

export type CallTracker = (name: string, args: string) => (status: "ok" | "error" | "cancelled", error?: string) => void;

const ARGS_PREVIEW_CHARS = 200;
const ERROR_PREVIEW_CHARS = 500;
const NOTE_NAMES = 10;
const NOTE_NAME_CHARS = 60;

const preview = (text: string, max: number) => text.length > max ? `${text.slice(0, max - 3)}...` : text;

function callNames(calls: CallRecord[], status: boolean): string {
	const shown = calls.slice(0, NOTE_NAMES).map((call) => {
		const name = preview(call.name, NOTE_NAME_CHARS);
		return status ? `${name} (${call.status})` : name;
	});
	return calls.length > NOTE_NAMES ? `${shown.join(", ")}, and ${calls.length - NOTE_NAMES} more` : shown.join(", ");
}

function appendNote(content: AgentToolResult<unknown>["content"], note: string): void {
	const last = content.at(-1);
	if (last?.type === "text") last.text += `\n\n${note}`;
	else content.push({ type: "text", text: note });
}

// With the fields newer Pi releases add.
type Usage = NonNullable<AssistantMessage["usage"]> & { cacheWrite1h?: number; reasoning?: number; imageOutput?: number; cost: { totalFromProvider?: boolean } };

/** What one model's calls of a Program's `models.*` used, as `pi.appendUsage()` takes it. */
export interface ModelUsage {
	provider: string;
	model: string;
	usage: Usage;
}

/** Two usages as one, as Pi's usage totals add them. */
function addUsage(a: Usage, b: Usage): Usage {
	const sum = (key: "cacheWrite1h" | "reasoning" | "imageOutput") => a[key] !== undefined || b[key] !== undefined ? { [key]: (a[key] ?? 0) + (b[key] ?? 0) } : {};
	return {
		input: a.input + b.input,
		output: a.output + b.output,
		cacheRead: a.cacheRead + b.cacheRead,
		cacheWrite: a.cacheWrite + b.cacheWrite,
		...sum("cacheWrite1h"),
		...sum("reasoning"),
		...sum("imageOutput"),
		totalTokens: a.totalTokens + b.totalTokens,
		cost: {
			input: a.cost.input + b.cost.input,
			output: a.cost.output + b.cost.output,
			cacheRead: a.cost.cacheRead + b.cost.cacheRead,
			cacheWrite: a.cost.cacheWrite + b.cost.cacheWrite,
			total: a.cost.total + b.cost.total,
			totalFromProvider: a.cost.totalFromProvider === true && b.cost.totalFromProvider === true,
		},
	} as Usage;
}

export interface ProgramRunResult {
	outcome: ProgramOutcome;
	result: AgentToolResult<unknown> & { isError?: boolean };
	files: ProgramFiles;
	aborted?: boolean;
	abandoned?: boolean;
	toolCalls: Promise<unknown>;
}

export interface ProgramRunOptions {
	timeout?: number;
	globals: (track: CallTracker) => CodemodeTool[];
	prepare: (code: string) => string;
	onUpdate?: AgentToolUpdateCallback<unknown>;
	/**
	 * Whether the Program runs outside a tool call, checked at each call: after its tool call returns,
	 * or from `/program`. Its calls then get their own IDs, since Pi records nested calls only until
	 * the calling tool call returns.
	 */
	detached: () => boolean;
	abort: () => void;
	/** Gets its `models.*` calls' usage by model, which codemode gives its result only as one sum; also of calls that end after it. */
	modelUsage: Map<string, ModelUsage>;
	appendEntry(customType: string, data: unknown): void;
	getToolNamespace(name: string): { name: string } | undefined;
	/** Each tool's prompt guidelines, which scripts get with its declaration (Pi 1.9.0). */
	getToolGuidelines(): Map<string, string[]>;
}

interface SandboxExtras {
	globals: CodemodeTool[];
	prepare: (code: string) => string;
	timeoutMs: number;
	result?: CodemodeResult;
	used: boolean;
	ended(): void;
}

const sandboxExtras = new AsyncLocalStorage<SandboxExtras>();
let sandboxPatch: Promise<void> | undefined;

/**
 * Since Pi 1.3.0, its executor admits a limited number of codemode workers per process (two by default),
 * which background Programs waiting on Agents use up. A Program's worker is admitted on its own terms
 * instead: any number may run, and none starts while this many are still exiting after their scripts ended.
 */
const MAX_EXITING_WORKERS = 2;
const exitingWorkers = new Set<{ exited: boolean }>();
const EXIT_WAIT_MS = 5_000;
const exitWaiters = new Set<() => void>();

function programWorker(codemode: Awaited<ReturnType<typeof loadCodemode>>, wasmPath: string, workerUrl: string | URL | undefined) {
	let worker: { exited: boolean } | undefined;
	let ended = false;
	const options = {
		wasm: codemode.loadQuickJSWasm(wasmPath),
		workerUrl,
		acquireWorker: () => {
			// The script can end while the QuickJS module loads, before its worker starts.
			if (ended) throw new Error("The Program ended before its worker started.");
			if (exitingWorkers.size >= MAX_EXITING_WORKERS) {
				throw new Error(`${exitingWorkers.size} workers of ended Programs are still shutting down. Retry after they exit.`);
			}
			const started = { exited: false };
			worker = started;
			return () => {
				started.exited = true;
				exitingWorkers.delete(started);
				for (const wake of exitWaiters) wake();
			};
		},
	};
	const sandbox = new codemode.CodemodeSandbox(options) as unknown as Record<string, unknown>;
	const launch = sandbox.launch as (...args: unknown[]) => Promise<unknown>;
	let wake: (() => void) | undefined;
	return {
		// acquireWorker() cannot wait, so the launcher waits before it, once the QuickJS module that Pi's launcher
		// awaits first has loaded, and acquireWorker() checks again.
		async launch(...args: unknown[]) {
			// Pi's launcher reports a failure to load it.
			await Promise.resolve(options.wasm).catch(() => {});
			const deadline = Date.now() + EXIT_WAIT_MS;
			while (!ended && exitingWorkers.size >= MAX_EXITING_WORKERS && Date.now() < deadline) {
				await new Promise<void>((resolve) => {
					const timer = setTimeout(() => wake?.(), deadline - Date.now());
					wake = () => {
						clearTimeout(timer);
						exitWaiters.delete(wake!);
						resolve();
					};
					exitWaiters.add(wake);
				});
			}
			wake = undefined;
			return launch(...args);
		},
		ended() {
			ended = true;
			wake?.();
			if (worker && !worker.exited) exitingWorkers.add(worker);
		},
	};
}

const WORKER_LIMIT_ENV = "PI_CODEMODE_MAX_WORKERS";

/**
 * Since Pi 1.4.0, its executor also reserves one of its worker slots before a script starts and holds
 * it until the script ends, so Programs waiting on Agents make later Programs wait. Its limit is raised
 * while `start` calls the executor, which reserves before its first `await`, and restored as soon as the
 * call returns. The Program still holds its slot, which only Programs share unless the host runs scripts
 * through the same executor, as Pi from source or an SDK host does.
 */
function admitAtOnce<T>(start: () => T): T {
	const limit = process.env[WORKER_LIMIT_ENV];
	process.env[WORKER_LIMIT_ENV] = String(Number.MAX_SAFE_INTEGER);
	try {
		return start();
	} finally {
		if (limit === undefined) delete process.env[WORKER_LIMIT_ENV];
		else process.env[WORKER_LIMIT_ENV] = limit;
	}
}

async function patchSandbox(): Promise<void> {
	const [codemode, source] = await Promise.all([loadCodemode(), loadPiWorkerSource()]);
	const wasmPath = source.getQuickJSWasmPath();
	const workerUrl = source.getCodemodeWorkerSpecifier();
	const proto = codemode.CodemodeSandbox.prototype as unknown as Record<string, any>;
	const execute = proto.execute;
	proto.execute = function (this: Record<string, any>, code: string, options: Record<string, unknown> = {}) {
		const current = sandboxExtras.getStore();
		if (!current || current.used) return execute.call(this, code, options);
		current.used = true;
		for (const global of current.globals) this.globalsByName.set(global.name, global);
		const worker = programWorker(codemode, wasmPath, workerUrl);
		this.launch = worker.launch;
		const timeoutMs = Math.min(current.timeoutMs, (options.timeoutMs as number | undefined) ?? this.timeoutMs);
		return execute.call(this, current.prepare(code), { ...options, timeoutMs }).then((result: CodemodeResult) => {
			worker.ended();
			current.result = result;
			current.ended();
			return result;
		}, (error: unknown) => {
			worker.ended();
			current.ended();
			throw error;
		});
	};
}

/**
 * Pi's executor creates and runs one sandbox per script. Its first execution in `extras`' async
 * context gets the extras; later sandboxes there, such as those of Agents the Program created,
 * do not.
 */
async function withSandboxExtras<T>(extras: SandboxExtras, run: () => Promise<T>): Promise<T> {
	await (sandboxPatch ??= patchSandbox());
	return sandboxExtras.run(extras, run);
}

/**
 * Runs one Program. The signal stops it; `ctx` must stay usable until the Program ends,
 * which holds after the `program` tool call returns while the Session is loaded.
 */
export async function executeProgram(
	toolCallId: string,
	source: string,
	signal: AbortSignal,
	ctx: ExtensionToolContext,
	options: ProgramRunOptions,
): Promise<ProgramRunResult> {
	const { executeCodemode } = await loadPiCodemode();
	const files: ProgramFiles = { read: [], written: [], edited: [] };
	const addFile = (name: string, args: unknown) => {
		const path = (args as { path?: unknown } | undefined)?.path;
		const list = name === "read" ? files.read : name === "write" ? files.written : name === "edit" ? files.edited : undefined;
		if (typeof path === "string" && list && !list.includes(path)) list.push(path);
	};
	let detachedCalls = 0;
	const toolCalls: Promise<unknown>[] = [];
	const executeTool = (name: string, args: unknown, callOptions: { signal?: AbortSignal }) => {
		// A call may outlive the tool call if the Program moves to the background: its signal is never the caller's turn's,
		// and `ctx.abort()` aborts the turn only until the move.
		if (!options.detached()) {
			const callerOptions = { ...callOptions, detachedAbort: (abortTurn: () => void) => options.detached() ? options.abort() : abortTurn() } satisfies DetachedCallOptions;
			return ctx.executeTool(name, args, callerOptions as never);
		}
		addFile(name, args);
		const detachedOptions = { ...callOptions, detachedCallerId: `${toolCallId}:${++detachedCalls}`, detachedAbort: options.abort } satisfies DetachedCallOptions;
		return ctx.executeTool(name, args, detachedOptions as never);
	};
	const counted = <T extends { usage?: Usage }>(model: { provider: string; id: string }, result: T): T => {
		if (result.usage) {
			const key = JSON.stringify([model.provider, model.id]);
			const known = options.modelUsage.get(key);
			options.modelUsage.set(key, { provider: model.provider, model: model.id, usage: known ? addUsage(known.usage, result.usage) : result.usage });
		}
		return result;
	};
	const registry = ctx.modelRegistry;
	const programCtx = Object.create(ctx, {
		tools: { get: () => ctx.tools.filter((tool) => tool.name !== PROGRAM_TOOL_NAME) },
		// codemode's `models.*` calls, whose usage it sums across models.
		modelRegistry: {
			value: Object.create(registry, {
				classify: { value: async (model: any, context: any, options: any) => counted(model, await registry.classify(model, context, options)) },
				generateImages: { value: async (model: any, context: any, options: any) => counted(model, await registry.generateImages(model, context, options)) },
			}),
		},
		executeTool: {
			value: (name: string, args: unknown, callOptions: { signal?: AbortSignal } = {}) => {
				const call = executeTool(name, args, callOptions);
				toolCalls.push(call);
				return call;
			},
		},
	}) as ExtensionToolContext;
	const own: Array<{ record: CallRecord; after: number; startedAt: number }> = [];
	let seen: CallRecord[] = [];
	let last: Parameters<AgentToolUpdateCallback<unknown>>[0] = { content: [], details: undefined };
	let scriptEnded = false;
	const merged = (): CallRecord[] => {
		const calls: CallRecord[] = [];
		let next = 0;
		for (const { record, after } of own) {
			while (next < after && next < seen.length) calls.push({ ...seen[next++]! });
			calls.push({ ...record });
		}
		while (next < seen.length) calls.push({ ...seen[next++]! });
		return calls;
	};
	const publish = () => options.onUpdate?.({ ...last, details: { ...(last.details as object | undefined), calls: merged() } });
	const onUpdate: AgentToolUpdateCallback<unknown> = (update) => {
		last = update;
		seen = (update.details as { calls?: CallRecord[] } | undefined)?.calls ?? seen;
		publish();
	};
	const finish = (entry: (typeof own)[number], status: "ok" | "error" | "cancelled", error?: string) => {
		if (entry.record.status !== "running") return;
		entry.record.status = status;
		entry.record.durationMs = performance.now() - entry.startedAt;
		if (error !== undefined) entry.record.error = preview(error, ERROR_PREVIEW_CHARS);
		publish();
	};
	const track: CallTracker = (name, args) => {
		const entry = { record: { id: `${toolCallId}/${name}-${own.length + 1}`, name, args: preview(args, ARGS_PREVIEW_CHARS), status: "running" as const }, after: seen.length, startedAt: performance.now() };
		own.push(entry);
		if (scriptEnded) finish(entry, "cancelled");
		else publish();
		return (status, error) => finish(entry, status, error);
	};
	let cutOff: CallRecord[] = [];
	const extras: SandboxExtras = {
		globals: options.globals(track),
		prepare: options.prepare,
		timeoutMs: options.timeout === undefined ? Number.POSITIVE_INFINITY : options.timeout * 1000,
		used: false,
		ended: () => {
			scriptEnded = true;
			const running = own.filter((entry) => entry.record.status === "running");
			for (const entry of running) finish(entry, "cancelled");
			cutOff = running.map((entry) => entry.record);
		},
	};
	let result: Awaited<ReturnType<typeof executeCodemode>>;
	try {
		result = await withSandboxExtras(extras, () => admitAtOnce(() => executeCodemode(toolCallId, { code: source }, signal, onUpdate, programCtx, {
			models: true,
			appendEntry: options.appendEntry,
			getToolNamespace: options.getToolNamespace,
			getToolGuidelines: options.getToolGuidelines,
		})));
	} finally {
		if (!scriptEnded) extras.ended();
	}
	const aborted = !extras.result?.ok && (extras.result?.error.kind === "aborted" || (!extras.result && signal.aborted));
	let outcome: ProgramOutcome = extras.result?.ok ? "succeeded" : "failed";
	if (aborted) {
		// The reason replaces codemode's `Script aborted: <reason>` line; one not of this package's is the user's.
		const reason = signal.reason instanceof Error ? signal.reason.message : "";
		const ending = [CANCELLED_BY_USER, CANCELLED_BY_OWNER, OFFLINE_RESULT].includes(reason) ? reason : CANCELLED_BY_USER;
		outcome = ending === OFFLINE_RESULT ? "failed" : "cancelled";
		for (const item of result.content) if (item.type === "text") item.text = item.text.replace(/^Script aborted: .*$/m, ending);
	}
	// codemode marks calls cut off by the script ending only in its result, after the last update.
	seen = (result.details as { calls?: CallRecord[] } | undefined)?.calls ?? seen;
	if (own.length > 0) result.details = { ...(result.details as object | undefined), calls: merged() };
	if (outcome !== "succeeded" && own.length > 0) {
		appendNote(result.content, `Agent calls made before the script ended (they are not undone): ${callNames(own.map((entry) => entry.record), true)}`);
	} else if (outcome === "succeeded") {
		const stopped = [...seen.filter((call) => call.status === "cancelled"), ...cutOff];
		if (stopped.length > 0) appendNote(result.content, `Calls still running when the script returned were cancelled; their effects are not undone: ${callNames(stopped, false)}`);
	}
	return { outcome, result, files, ...(aborted && { aborted }), toolCalls: Promise.allSettled(toolCalls) };
}
