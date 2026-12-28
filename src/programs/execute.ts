import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { CodemodeResult, CodemodeTool } from "@earendil-works/pi-codemode";
import type { AgentToolResult, AgentToolUpdateCallback, ExtensionAPI, ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Agents, SUBMIT_RESULT_TOOL_NAME, THINKING_LEVELS, type Limits } from "../agents/agents.ts";
import { CANCELLED_BY_OWNER, CANCELLED_BY_USER, label, messageText, nodes, OFFLINE_RESULT, sender, treeChanged, visibleIds, type AgentNode } from "../agents/registry.ts";
import { settlesBy } from "../agents/wait.ts";
import { loadCodemode, loadPiCodemode, loadPiWorkerSource } from "./codemode.ts";
import type { DetachedCallOptions } from "./pi-patches.ts";

export const PROGRAM_TOOL_NAME = "program";
export const CLEANUP_TIMEOUT_MS = 15_000;
export type ProgramOutcome = "succeeded" | "failed" | "cancelled";
export interface ProgramFiles { read: string[]; written: string[]; edited: string[]; }
export type CallTracker = (name: string, args: string) => (status: "ok" | "error" | "cancelled", error?: string) => void;
interface CallRecord { id: string; name: string; args: string; status: "running" | "ok" | "error" | "cancelled"; durationMs?: number; error?: string; }
type Usage = NonNullable<AssistantMessage["usage"]> & { cacheWrite1h?: number; reasoning?: number; imageOutput?: number; cost: { totalFromProvider?: boolean } };
export interface ModelUsage { provider: string; model: string; usage: Usage; }
export interface ProgramRunResult { outcome: ProgramOutcome; result: AgentToolResult<unknown> & { isError?: boolean }; files: ProgramFiles; aborted?: boolean; abandoned?: boolean; toolCalls: Promise<unknown>; }
export interface ProgramRunOptions {
	timeout?: number; globals: (track: CallTracker) => CodemodeTool[]; prepare: (code: string) => string; onUpdate?: AgentToolUpdateCallback<unknown>;
	detached: () => boolean; abort: () => void; modelUsage: Map<string, ModelUsage>;
	appendEntry(customType: string, data: unknown): void; getToolNamespace(name: string): { name: string } | undefined; getToolGuidelines(): Map<string, string[]>;
	getPendingNamespaces?(): readonly unknown[];
}
interface AgentOptions { name?: string; cwd?: string; context?: "fresh" | "fork"; model?: string; thinkingLevel?: string; }
interface SendOptions { deliverAs?: "followUp" | "steer" | "write"; schema?: unknown; timeout?: number; }
interface SandboxExtras { globals: CodemodeTool[]; prepare: (code: string) => string; timeoutMs: number; result?: CodemodeResult; used: boolean; ended(): void; }

const preview = (t: string, max: number) => t.length > max ? `${t.slice(0, max - 3)}...` : t;
const callNames = (calls: CallRecord[], status: boolean) => {
	const shown = calls.slice(0, 10).map(c => { const n = preview(c.name, 60); return status ? `${n} (${c.status})` : n; });
	return calls.length > 10 ? `${shown.join(", ")}, and ${calls.length - 10} more` : shown.join(", ");
};
const appendNote = (content: AgentToolResult<unknown>["content"], note: string) => {
	const last = content.at(-1);
	if (last?.type === "text") last.text += `\n\n${note}`; else content.push({ type: "text", text: note });
};

function addUsage(a: Usage, b: Usage): Usage {
	const opt = (k: "cacheWrite1h" | "reasoning" | "imageOutput") => a[k] !== undefined || b[k] !== undefined ? { [k]: (a[k] ?? 0) + (b[k] ?? 0) } : {};
	return {
		input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite,
		...opt("cacheWrite1h"), ...opt("reasoning"), ...opt("imageOutput"), totalTokens: a.totalTokens + b.totalTokens,
		cost: {
			input: a.cost.input + b.cost.input, output: a.cost.output + b.cost.output, cacheRead: a.cost.cacheRead + b.cost.cacheRead,
			cacheWrite: a.cost.cacheWrite + b.cost.cacheWrite, total: a.cost.total + b.cost.total, totalFromProvider: a.cost.totalFromProvider === true && b.cost.totalFromProvider === true,
		},
	} as Usage;
}

export function withAgentPrefix(code: string): string {
	// UUIDv7s, as Pi gives its Sessions, of the time each Agent is made; the serial in the random tail keeps one script's
	// Agents of the same millisecond apart. The clock is taken from globalThis as the prefix runs, before the script's
	// own declarations, which may be named Date or Math.
	const bytes = randomBytes(10);
	bytes[2] = 0x80 | (bytes[2]! & 0x3f);
	const hex = bytes.toString("hex"), randA = hex.slice(1, 4), randB = hex.slice(4, 8), tail = bytes.readUIntBE(4, 6);
	return [
		"const agent = ((create, send, interrupt) => {",
		"const names = new Set(); let count = 0; let serial = 0;",
		"const now = globalThis.Date.now.bind(globalThis.Date), hex = (value, length) => value.toString(16).padStart(length, '0');",
		`const newId = () => { const time = now(); return \`\${hex((time - time % 2 ** 16) / 2 ** 16, 8)}-\${hex(time % 2 ** 16, 4)}-7${randA}-${randB}-\${hex((${tail} + ++serial) % 2 ** 48, 12)}\`; };`,
		"return (options = {}) => { let name = options.name; if (name === undefined) { do name = `agent-${++count}`; while (names.has(name)); } names.add(name); const id = newId(); create(id, name, options).catch(() => {});",
		"return Object.freeze({ id, name, send: (message, sendOptions) => send(id, message, sendOptions), interrupt: () => interrupt(id) }); };",
		"})(__agent.create, __agent.send, __agent.interrupt);",
	].join(" ") + code;
}

export function programScope(
	id: string, caller: AgentNode, pi: ExtensionAPI, ctx: ExtensionContext,
	options: { agentDir: string; limits: Limits; extensions: string[]; background: boolean },
) {
	const self = { id, rootId: caller.rootId, scopeId: id, ownerId: caller.id, name: () => "program" };
	const agents = new Agents(pi, self, ctx, options.agentDir, options.limits, options.extensions, true);
	nodes.set(id, {
		...self, program: true, background: options.background, createdAt: new Date().toISOString(), spent: { cost: 0, tokens: 0, unpriced: false },
		agents, cwd: () => ctx.cwd, busy: () => true, sessionFile: () => undefined, receive: () => { throw new Error("A Program does not receive messages."); },
	});
	treeChanged();
	const from = { id, name: "program" };
	const created = new Map<string, Promise<void>>(), names = new Map<string, string>();
	const ready = (aid: string) => created.get(aid) ?? Promise.reject(new Error(`Unknown Agent ${aid}`));
	const globals = (track: CallTracker): CodemodeTool[] => [
		{
			name: "__agent.create", spread: true,
			execute: args => {
				const [aid, name, rawOpts] = args as [string, string, AgentOptions | undefined];
				const opts = rawOpts ?? {};
				names.set(aid, name);
				const p = (async () => {
					const { cwd, context, model, thinkingLevel } = opts;
					if (typeof name !== "string" || !name.trim()) throw new Error("`name` must be a non-empty string for `agent()`.");
					if (cwd !== undefined && typeof cwd !== "string") throw new Error("`cwd` must be a string for `agent()`.");
					if (context !== undefined && context !== "fresh" && context !== "fork") throw new Error("`context` must be `fresh` or `fork` for `agent()`.");
					if (model !== undefined && typeof model !== "string") throw new Error("`model` must be provider/modelId for `agent()`.");
					if (thinkingLevel !== undefined && !(THINKING_LEVELS as readonly unknown[]).includes(thinkingLevel)) throw new Error(`\`thinkingLevel\` must be one of ${THINKING_LEVELS.slice(0, -1).map(l => `\`${l}\``).join(", ")}, or \`${THINKING_LEVELS.at(-1)}\` for \`agent()\`.`);
					agents.create({ name, cwd, context, model, thinkingLevel: thinkingLevel as (typeof THINKING_LEVELS)[number] | undefined }, aid);
				})();
				created.set(aid, p); return p;
			},
		},
		{
			name: "__agent.send", spread: true,
			execute: async args => {
				const [aid, message, rawOpts] = args as [string, string, SendOptions | undefined];
				const opts = rawOpts ?? {};
				const end = track(`agent ${names.get(aid) ?? aid}`, JSON.stringify(message) ?? "");
				try {
					await ready(aid);
					const delivery = opts.deliverAs ?? "followUp", { schema, timeout } = opts;
					if (typeof message !== "string" || !message.trim()) throw new Error("`message` must be a non-empty string for `send()`.");
					if (!["followUp", "steer", "write"].includes(delivery)) throw new Error("`deliverAs` must be `followUp`, `steer`, or `write` for `send()`.");
					if (schema !== undefined) {
						if (delivery !== "followUp") throw new Error("`schema` is only valid when `deliverAs` is `followUp`.");
						if (typeof schema !== "boolean" && (typeof schema !== "object" || schema === null || Array.isArray(schema))) throw new Error("`schema` must be a JSON Schema object or boolean for `send()`.");
					}
					if (timeout !== undefined) {
						if (delivery !== "followUp") throw new Error("`timeout` is only valid when `deliverAs` is `followUp`.");
						if (typeof timeout !== "number" || !(timeout > 0) || !Number.isFinite(timeout)) throw new Error("`timeout` must be a positive number of seconds for `send()`.");
					}
					const agent = agents.ownedTarget(aid).record, ids = visibleIds(aid, false);
					const body = schema === undefined ? message : `${message}\n\nWhen done, call \`${SUBMIT_RESULT_TOOL_NAME}\` with a \`value\` that matches this JSON Schema:\n${JSON.stringify(schema)}`;
					const text = messageText(from, schema === undefined || "value", delivery, body, ids);
					if (delivery === "write") { agents.accept(aid, text, "write", { fromOwner: true, sender: sender(from, ids) }); end("ok"); return undefined; }
					const { record, timedOut } = await agents.request(aid, text, delivery, sender(from, ids), schema, timeout === undefined ? undefined : timeout * 1000);
					if (record.state === "completed") { end("ok"); return schema === undefined ? record.result : record.value; }
					if (timedOut) throw new Error(`Agent ${label(agent, agents.ids())} timed out after ${timeout} seconds.`);
					if (record.state === "failed") throw new Error(`Agent ${label(agent, agents.ids())} failed: ${record.result}`);
					throw Object.assign(new Error(`Agent ${label(agent, agents.ids())} was cancelled.`), { cancelled: true });
				} catch (e) { end((e as { cancelled?: boolean }).cancelled ? "cancelled" : "error", e instanceof Error ? e.message : String(e)); throw e; }
			},
		},
		{ name: "__agent.interrupt", spread: true, execute: async args => { const [aid] = args as [string]; await ready(aid); await agents.abort(agents.ownedTarget(aid)); } },
	];
	return {
		globals,
		close: async () => {
			try { if (!await settlesBy(agents.shutdown(), Date.now() + CLEANUP_TIMEOUT_MS)) throw new Error("The Program's Agents did not stop within the timeout and may still be running."); }
			finally { nodes.delete(id); treeChanged(); }
		},
	};
}

const sandboxExtras = new AsyncLocalStorage<SandboxExtras>();
const exitingWorkers = new Set<{ exited: boolean }>(), exitWaiters = new Set<() => void>();
let sandboxPatch: Promise<void> | undefined;

function programWorker(codemode: Awaited<ReturnType<typeof loadCodemode>>, wasmPath: string, workerUrl: string | URL | undefined) {
	let worker: { exited: boolean } | undefined, ended = false, wake: (() => void) | undefined;
	const options = {
		wasm: codemode.loadQuickJSWasm(wasmPath), workerUrl,
		acquireWorker: () => {
			if (ended) throw new Error("The Program ended before its worker started.");
			if (exitingWorkers.size >= 2) throw new Error(`${exitingWorkers.size} workers of ended Programs are still shutting down. Retry after they exit.`);
			const started = { exited: false }; worker = started;
			return () => { started.exited = true; exitingWorkers.delete(started); for (const w of exitWaiters) w(); };
		},
	};
	const launch = (new codemode.CodemodeSandbox(options) as unknown as { launch: (...a: unknown[]) => Promise<unknown> }).launch;
	return {
		async launch(...args: unknown[]) {
			await Promise.resolve(options.wasm).catch(() => {});
			const deadline = Date.now() + 5000;
			while (!ended && exitingWorkers.size >= 2 && Date.now() < deadline) {
				await new Promise<void>(res => {
					const t = setTimeout(() => wake?.(), deadline - Date.now());
					wake = () => { clearTimeout(t); exitWaiters.delete(wake!); res(); };
					exitWaiters.add(wake);
				});
			}
			wake = undefined; return launch(...args);
		},
		ended() { ended = true; wake?.(); if (worker && !worker.exited) exitingWorkers.add(worker); },
	};
}

async function patchSandbox(): Promise<void> {
	const [codemode, source] = await Promise.all([loadCodemode(), loadPiWorkerSource()]);
	const wasmPath = source.getQuickJSWasmPath(), workerUrl = source.getCodemodeWorkerSpecifier();
	const proto = codemode.CodemodeSandbox.prototype as unknown as Record<string, any>, orig = proto.execute;
	proto.execute = function (this: Record<string, any>, code: string, options: Record<string, unknown> = {}) {
		const cur = sandboxExtras.getStore();
		if (!cur || cur.used) return orig.call(this, code, options);
		cur.used = true;
		for (const g of cur.globals) this.globalsByName.set(g.name, g);
		const worker = programWorker(codemode, wasmPath, workerUrl);
		this.launch = worker.launch;
		const timeoutMs = Math.min(cur.timeoutMs, (options.timeoutMs as number | undefined) ?? this.timeoutMs);
		return orig.call(this, cur.prepare(code), { ...options, timeoutMs }).then(
			(r: CodemodeResult) => { worker.ended(); cur.result = r; cur.ended(); return r; },
			(e: unknown) => { worker.ended(); cur.ended(); throw e; },
		);
	};
}

export async function executeProgram(toolCallId: string, source: string, signal: AbortSignal, ctx: ExtensionToolContext, options: ProgramRunOptions): Promise<ProgramRunResult> {
	const { executeCodemode } = await loadPiCodemode();
	const files: ProgramFiles = { read: [], written: [], edited: [] }, toolCalls: Promise<unknown>[] = [];
	let detachedCalls = 0;
	const counted = <T extends { usage?: Usage }>(m: { provider: string; id: string }, r: T): T => {
		if (r.usage) {
			const k = JSON.stringify([m.provider, m.id]), prev = options.modelUsage.get(k);
			options.modelUsage.set(k, { provider: m.provider, model: m.id, usage: prev ? addUsage(prev.usage, r.usage) : r.usage });
		}
		return r;
	};
	const reg = ctx.modelRegistry;
	const programCtx = Object.create(ctx, {
		tools: { get: () => ctx.tools.filter(t => t.name !== PROGRAM_TOOL_NAME) },
		modelRegistry: { value: Object.create(reg, {
			classify: { value: async (m: any, c: any, o: any) => counted(m, await reg.classify(m, c, o)) },
			generateImages: { value: async (m: any, c: any, o: any) => counted(m, await reg.generateImages(m, c, o)) },
		}) },
		executeTool: {
			value: (name: string, args: unknown, callOpts: { signal?: AbortSignal } = {}) => {
				let call: Promise<unknown>;
				if (!options.detached()) {
					call = ctx.executeTool(name, args, { ...callOpts, detachedAbort: (abortTurn: () => void) => options.detached() ? options.abort() : abortTurn() } satisfies DetachedCallOptions as never);
				} else {
					const p = (args as { path?: unknown } | undefined)?.path;
					const list = name === "read" ? files.read : name === "write" ? files.written : name === "edit" ? files.edited : undefined;
					if (typeof p === "string" && list && !list.includes(p)) list.push(p);
					call = ctx.executeTool(name, args, { ...callOpts, detachedCallerId: `${toolCallId}:${++detachedCalls}`, detachedAbort: options.abort } satisfies DetachedCallOptions as never);
				}
				toolCalls.push(call); return call;
			},
		},
	}) as ExtensionToolContext;

	const own: Array<{ record: CallRecord; after: number; startedAt: number }> = [];
	let seen: CallRecord[] = [], last: Parameters<AgentToolUpdateCallback<unknown>>[0] = { content: [], details: undefined }, scriptEnded = false, cutOff: CallRecord[] = [];
	const merged = () => {
		const calls: CallRecord[] = [];
		let next = 0;
		for (const { record, after } of own) { while (next < after && next < seen.length) calls.push({ ...seen[next++]! }); calls.push({ ...record }); }
		while (next < seen.length) calls.push({ ...seen[next++]! });
		return calls;
	};
	const publish = () => options.onUpdate?.({ ...last, details: { ...(last.details as object | undefined), calls: merged() } });
	const finish = (entry: (typeof own)[number], status: "ok" | "error" | "cancelled", err?: string) => {
		if (entry.record.status !== "running") return;
		entry.record.status = status; entry.record.durationMs = performance.now() - entry.startedAt;
		if (err !== undefined) entry.record.error = preview(err, 500);
		publish();
	};
	const track: CallTracker = (name, args) => {
		const entry = { record: { id: `${toolCallId}/${name}-${own.length + 1}`, name, args: preview(args, 200), status: "running" as const }, after: seen.length, startedAt: performance.now() };
		own.push(entry);
		scriptEnded ? finish(entry, "cancelled") : publish();
		return (status, err) => finish(entry, status, err);
	};
	const extras: SandboxExtras = {
		globals: options.globals(track), prepare: options.prepare, timeoutMs: options.timeout === undefined ? Infinity : options.timeout * 1000, used: false,
		ended: () => { scriptEnded = true; const running = own.filter(e => e.record.status === "running"); for (const e of running) finish(e, "cancelled"); cutOff = running.map(e => e.record); },
	};
	await (sandboxPatch ??= patchSandbox());
	let result: Awaited<ReturnType<typeof executeCodemode>>;
	try {
		result = await sandboxExtras.run(extras, () => {
			const prev = process.env.PI_CODEMODE_MAX_WORKERS;
			process.env.PI_CODEMODE_MAX_WORKERS = String(Number.MAX_SAFE_INTEGER);
			try {
				return executeCodemode(toolCallId, { code: source }, signal, u => { last = u; seen = (u.details as { calls?: CallRecord[] } | undefined)?.calls ?? seen; publish(); }, programCtx, {
					models: true, appendEntry: options.appendEntry, getToolNamespace: options.getToolNamespace, getToolGuidelines: options.getToolGuidelines, getPendingNamespaces: options.getPendingNamespaces,
				});
			} finally { if (prev === undefined) delete process.env.PI_CODEMODE_MAX_WORKERS; else process.env.PI_CODEMODE_MAX_WORKERS = prev; }
		});
	} finally { if (!scriptEnded) extras.ended(); }

	const aborted = !extras.result?.ok && (extras.result?.error.kind === "aborted" || (!extras.result && signal.aborted));
	let outcome: ProgramOutcome = extras.result?.ok ? "succeeded" : "failed";
	if (aborted) {
		const reason = signal.reason instanceof Error ? signal.reason.message : "";
		const ending = [CANCELLED_BY_USER, CANCELLED_BY_OWNER, OFFLINE_RESULT].includes(reason) ? reason : CANCELLED_BY_USER;
		outcome = ending === OFFLINE_RESULT ? "failed" : "cancelled";
		for (const item of result.content) if (item.type === "text") item.text = item.text.replace(/^Script aborted: .*$/m, ending);
	}
	seen = (result.details as { calls?: CallRecord[] } | undefined)?.calls ?? seen;
	if (own.length) result.details = { ...(result.details as object | undefined), calls: merged() };
	if (outcome !== "succeeded" && own.length) appendNote(result.content, `Agent calls made before the script ended (they are not undone): ${callNames(own.map(e => e.record), true)}`);
	else if (outcome === "succeeded") {
		const stopped = [...seen.filter(c => c.status === "cancelled"), ...cutOff];
		if (stopped.length) appendNote(result.content, `Calls still running when the script returned were cancelled; their effects are not undone: ${callNames(stopped, false)}`);
	}
	return { outcome, result, files, ...(aborted && { aborted }), toolCalls: Promise.allSettled(toolCalls) };
}
