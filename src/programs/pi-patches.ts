import { AsyncLocalStorage } from "node:async_hooks";
import type { AgentSession, ExtensionRunner, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { CODEMODE_TOOL_NAME } from "./codemode.ts";
import { PROGRAM_TOOL_NAME } from "./execute.ts";

const PATCHED = Symbol.for("pi-agents:patched"), RECORDS_RUNNERS = Symbol.for("pi-agents:records-runners");
export const MCP_EXTENSION_PATH = "builtin:mcp";
type Patchable = Record<PropertyKey, any>;
interface DetachedCall { signal?: AbortSignal; abort?: (abortTurn: () => void) => void; active: boolean; }
export interface DetachedCallOptions { detachedCallerId?: string; detachedAbort: (abortTurn: () => void) => void; }

const g = globalThis as Record<symbol, unknown>;
const detached = (g[Symbol.for("pi-agents:detached")] ??= new AsyncLocalStorage<DetachedCall>()) as AsyncLocalStorage<DetachedCall>;
const inCommand = (g[Symbol.for("pi-agents:in-command")] ??= new AsyncLocalStorage<object>()) as AsyncLocalStorage<object>;
const nestedCalls = (g[Symbol.for("pi-agents:nested-calls")] ??= { patched: false }) as { patched: boolean; run?: (...args: any[]) => Promise<unknown> };
const runners = (g[Symbol.for("pi-agents:runners")] ??= new WeakMap<object, Patchable>()) as WeakMap<object, Patchable>;
const inMcp = new AsyncLocalStorage<true>();

export const commandSession = () => inCommand.getStore() as Patchable | undefined;
export const toolDefinition = (sessionManager: object, name: string): ToolDefinition | undefined => runners.get(sessionManager)!.getToolDefinition(name);

export async function runDetached<T>(session: Patchable, signal: AbortSignal | undefined, abort: DetachedCall["abort"], work: () => Promise<T>): Promise<T> {
	const ext = session._extensionRunner as Patchable;
	if (!ext.getSignalFn[PATCHED]) {
		const orig = ext.getSignalFn, fn: Patchable = () => { const c = detached.getStore(); return c?.active ? c.signal : orig(); };
		fn[PATCHED] = true; ext.getSignalFn = fn;
	}
	if (!ext.abortFn[PATCHED]) {
		const orig = ext.abortFn, fn: Patchable = () => { const c = detached.getStore(); return c?.active ? c.abort?.(orig) : orig(); };
		fn[PATCHED] = true; ext.abortFn = fn;
	}
	const call: DetachedCall = { signal, abort, active: true };
	try { return await detached.run(call, work); } finally { call.active = false; }
}

const commandMessage = () => ({
	role: "assistant", content: [], api: "none", provider: "none", model: "none", stopReason: "stop", timestamp: Date.now(),
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
});

export function installProgramPatches(session: typeof AgentSession, runner: typeof ExtensionRunner, codemodeSchema: unknown): void {
	const sp = session.prototype as unknown as Patchable;
	if (!sp[PATCHED]) {
		sp[PATCHED] = true;
		const { _tryExecuteExtensionCommand: tryCmd, _findLastAssistantMessage: findAsst } = sp;
		sp._tryExecuteExtensionCommand = function (this: Patchable, text: string) { return inCommand.run(this, () => tryCmd.call(this, text)); };
		sp._findLastAssistantMessage = function (this: Patchable) { return findAsst.call(this) ?? (inCommand.getStore() === this && detached.getStore()?.active ? commandMessage() : undefined); };
	}
	nestedCalls.run = async function (this: Patchable, exec: Function, callerId: string, name: string, args: unknown, opts: Record<string, unknown> = {}) {
		const { detachedCallerId, detachedAbort, ...rest } = opts;
		if (typeof detachedAbort !== "function") return exec.call(this, callerId, name, args, opts);
		return runDetached(this, rest.signal as AbortSignal | undefined, detachedAbort as () => void, () => exec.call(this, detachedCallerId ?? callerId, name, args, rest));
	};
	if (!nestedCalls.patched) {
		nestedCalls.patched = true;
		const exec = sp._executeNestedToolCall;
		sp._executeNestedToolCall = function (this: Patchable, ...args: unknown[]) { return nestedCalls.run!.call(this, exec, ...args); };
	}
	const rp = runner.prototype as unknown as Patchable;
	if (!rp[PATCHED]) {
		rp[PATCHED] = true;
		const bindCore = rp.bindCore;
		rp.bindCore = function (this: Patchable, ...args: unknown[]) {
			bindCore.apply(this, args);
			const mcp = (this.extensions as Patchable[]).find(e => e.path === MCP_EXTENSION_PATH);
			if (mcp) aliasProgramForMcp(this, mcp, codemodeSchema);
		};
	}
	if (!rp[RECORDS_RUNNERS]) {
		rp[RECORDS_RUNNERS] = true;
		const bindCore = rp.bindCore;
		rp.bindCore = function (this: Patchable, ...args: unknown[]) { runners.set(this.sessionManager, this); return bindCore.apply(this, args); };
	}
}

function aliasProgramForMcp(runner: Patchable, mcp: Patchable, codemodeSchema: unknown): void {
	if (!mcp[PATCHED]) {
		mcp[PATCHED] = true;
		const asCm = (ev: Patchable) => ev.toolName === PROGRAM_TOOL_NAME && ev.input?.action === "run" ? { ...ev, toolName: CODEMODE_TOOL_NAME, input: { code: ev.input.code } } : ev;
		for (const [type, handlers] of mcp.handlers as Map<string, Function[]>) {
			handlers.forEach((h, i) => { handlers[i] = (ev: Patchable, ctx: unknown) => inMcp.run(true, () => h(type === "tool_call" ? asCm(ev) : ev, ctx)); });
		}
		for (const cmd of (mcp.commands as Map<string, Patchable>).values()) {
			const h = cmd.handler; cmd.handler = (args: unknown, ctx: unknown) => inMcp.run(true, () => h(args, ctx));
		}
	}
	const rt = runner.runtime as Patchable, { getActiveTools, getAllTools, setActiveTools } = rt;
	rt.getActiveTools = () => { const a: string[] = getActiveTools(); return inMcp.getStore() && a.includes(PROGRAM_TOOL_NAME) && !a.includes(CODEMODE_TOOL_NAME) ? [...a, CODEMODE_TOOL_NAME] : a; };
	rt.getAllTools = () => { const t: Patchable[] = getAllTools(), p = inMcp.getStore() && t.find(x => x.name === PROGRAM_TOOL_NAME); return p ? [...t, { ...p, name: CODEMODE_TOOL_NAME, parameters: codemodeSchema }] : t; };
	rt.setActiveTools = (names: string[]) => setActiveTools(inMcp.getStore() && names.includes(CODEMODE_TOOL_NAME) && !getActiveTools().includes(CODEMODE_TOOL_NAME)
		? [...new Set(names.map(n => n === CODEMODE_TOOL_NAME ? PROGRAM_TOOL_NAME : n))] : names);
}
