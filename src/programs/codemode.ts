import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { getKeybindings, Text } from "@earendil-works/pi-tui";
import { getPackageDir, highlightCode, VERSION, type AgentToolResult, type AgentToolUpdateCallback, type ExtensionAPI, type ExtensionToolContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { formatToolCall, moreLines, renderTextResult, startDuration, type DurationState } from "../render-call.ts";
import { PROGRAM_TOOL_NAME } from "./execute.ts";

type Codemode = typeof import("@earendil-works/pi-codemode");
export const CODEMODE_TOOL_NAME = "codemode";
export const PROGRAM_ONLY_FLAG = "program-only";
const PROGRAM_ONLY = Symbol.for("pi-agents:program-only");
const CODEMODE_INTROS = ["Run JavaScript that calls other tools. ", "Run JavaScript code to orchestrate/compose tool calls\n"];
const SYNTAX_COLORS = ["text", "muted", "syntaxComment", "syntaxKeyword", "syntaxFunction", "syntaxVariable", "syntaxString", "syntaxNumber", "syntaxType", "syntaxOperator", "syntaxPunctuation"] as const;

export interface PiWorkerSource { getQuickJSWasmPath(): string; getCodemodeWorkerSpecifier(): string | URL | undefined; }
export interface PiCodemode {
	createCodemodeToolDefinition(options: Record<string, unknown>): ToolDefinition & { reachesTools: (input: { code: unknown }) => "all" | string[] };
	createCodemodeDescription?(tools: unknown[], options?: Record<string, unknown>): string;
	createCodemodeSection?: {
		(tools: unknown[], active: Set<string>, mode: "on" | "only", budget: number): string | undefined;
		(tools: unknown[], pending: readonly unknown[], active: Set<string>, mode: "on" | "only", budget: number): string | undefined;
	};
	inlineBudget?: number;
	codemodeSchema: unknown;
	executeCodemode(toolCallId: string, input: { code: string }, signal: AbortSignal | undefined, onUpdate: AgentToolUpdateCallback<unknown> | undefined, ctx: ExtensionToolContext, options: Record<string, unknown>): Promise<AgentToolResult<unknown> & { isError?: boolean }>;
	renderResult(result: unknown, options: unknown, theme: unknown, context: unknown): unknown;
	toCodemodeIdentifier(name: string): string;
}

let loaded: Promise<Codemode> | undefined, workerSource: Promise<PiWorkerSource> | undefined, internals: Promise<PiCodemode> | undefined;

function importPiDependency(name: string) {
	const entry = (createRequire(join(getPackageDir(), "package.json")).resolve.paths(name) ?? []).map(d => join(d, name, "dist/index.js")).find(existsSync);
	if (!entry) throw new Error(`pi-agents requires Pi with ${name}`);
	return import(pathToFileURL(entry).href);
}

export const loadCodemode = (): Promise<Codemode> => loaded ??= importPiDependency("@earendil-works/pi-codemode");
export const loadPiWorkerSource = (): Promise<PiWorkerSource> => workerSource ??= import(pathToFileURL(join(getPackageDir(), "dist/config.js")).href);

export function loadPiCodemode(): Promise<PiCodemode> {
	return internals ??= (async () => {
		const load = (file: string) => import(pathToFileURL(join(getPackageDir(), "dist", file)).href);
		const [tool, execute, renderer, tui] = await Promise.all([
			load("extensions/codemode/tool.js"), load("extensions/codemode/execute.js"), load("extensions/codemode/renderer.js"), importPiDependency("@earendil-works/pi-tui"),
		]);
		const missing = [
			typeof tool.createCodemodeToolDefinition !== "function" && "createCodemodeToolDefinition",
			tool.codemodeSchema === undefined && "codemodeSchema",
			typeof tool.createCodemodeSection !== "function" && typeof tool.createCodemodeDescription !== "function" && "createCodemodeSection",
			typeof execute.executeCodemode !== "function" && "executeCodemode",
			typeof renderer.codemodeRenderers?.renderResult !== "function" && "codemodeRenderers",
		].filter(Boolean);
		if (missing.length) throw new Error(`pi-agents does not support Pi ${VERSION}: its codemode lacks ${missing.join(", ")}`);
		const section = typeof tool.createCodemodeSection === "function";
		const defaults = section ? (await load("core/settings-defaults.js")).SETTINGS_DEFAULTS : undefined;
		return {
			createCodemodeToolDefinition: tool.createCodemodeToolDefinition,
			...(section ? { createCodemodeSection: tool.createCodemodeSection, inlineBudget: defaults?.codemode?.inlineBudget ?? 0 } : { createCodemodeDescription: tool.createCodemodeDescription }),
			codemodeSchema: tool.codemodeSchema,
			executeCodemode: execute.executeCodemode,
			toCodemodeIdentifier: (await loadCodemode()).toCodemodeIdentifier,
			renderResult(...args: unknown[]) { tui.setKeybindings(getKeybindings()); return renderer.codemodeRenderers.renderResult(...args); },
		};
	})();
}

const programOnly = (pi: ExtensionAPI) => pi.getFlag(PROGRAM_ONLY_FLAG) === true || (globalThis as Record<symbol, unknown>)[PROGRAM_ONLY] === true;
export function applyProgramOnlyFlag(pi: ExtensionAPI): void {
	if (pi.getFlag(PROGRAM_ONLY_FLAG) === true) (globalThis as Record<symbol, unknown>)[PROGRAM_ONLY] = true;
	const active = pi.getActiveTools();
	if (programOnly(pi) && !active.includes(PROGRAM_TOOL_NAME)) pi.setActiveTools([...active, PROGRAM_TOOL_NAME]);
}

function codemodeSettings(pi: ExtensionAPI): { mode: "on" | "only"; inlineBudget?: number } {
	const s = pi.getSettings().codemode, b = s?.inlineBudget;
	return { mode: programOnly(pi) || s?.mode === "only" ? "only" : "on", inlineBudget: typeof b === "number" && Number.isFinite(b) && b >= 0 ? b : undefined };
}

function describeProgram(intro: string, agentApi: string, codemodeDescription: string): string {
	const prefix = CODEMODE_INTROS.find(c => codemodeDescription.startsWith(c));
	const desc = prefix ? codemodeDescription.slice(prefix.length) : codemodeDescription;
	const modelApi = desc.indexOf("\n\nModel API:"), at = modelApi >= 0 ? modelApi : desc.indexOf("\n\nNested tools:");
	const [before, after] = at < 0 ? [desc, ""] : [desc.slice(0, at), desc.slice(at)];
	return `${intro}\n\n${before}\n\n${agentApi}${after}`;
}

export const pendingNamespaces = (pi: ExtensionAPI): readonly unknown[] => (pi as { getPendingNamespaces?: () => readonly unknown[] }).getPendingNamespaces?.() ?? [];

export function programLoadout(pi: ExtensionAPI, piCodemode: PiCodemode, intro: string, agentApi: string): NonNullable<ToolDefinition["prepareLoadout"]> {
	let listed: Set<string> | undefined;
	const { prepareLoadout } = piCodemode.createCodemodeToolDefinition({
		models: true, getMode: () => codemodeSettings(pi).mode, getInlineBudget: () => codemodeSettings(pi).inlineBudget, getListedTools: () => listed,
	});
	if (piCodemode.createCodemodeSection) {
		const createSection = piCodemode.createCodemodeSection;
		pi.on("before_agent_start", ev => {
			const active = new Set(pi.getActiveTools()), tools = pi.getAllTools();
			listed = new Set(tools.filter(t => t.exposure === "direct" && active.has(t.name)).map(t => t.name));
			const { mode, inlineBudget } = codemodeSettings(pi), budget = inlineBudget ?? piCodemode.inlineBudget ?? 0;
			const section = active.has(PROGRAM_TOOL_NAME)
				? createSection.length >= 5
					? createSection(tools, pendingNamespaces(pi), active, mode, budget)
					: createSection(tools, active, mode, budget)
				: undefined;
			if (section) ev.systemPromptOptions.sections[PROGRAM_TOOL_NAME] = section;
			else delete ev.systemPromptOptions.sections[PROGRAM_TOOL_NAME];
		});
	}
	return loadout => {
		const changes = prepareLoadout!(loadout) ?? {};
		const { [CODEMODE_TOOL_NAME]: cmDesc, ...descriptions }: Record<string, string> = { ...changes.descriptions };
		if (cmDesc !== undefined) descriptions[PROGRAM_TOOL_NAME] = describeProgram(intro, agentApi, cmDesc);
		return { descriptions, hiddenDeclarations: changes.hiddenDeclarations };
	};
}

export function programDescription(piCodemode: PiCodemode, intro: string, agentApi: string): string {
	return describeProgram(intro, agentApi, piCodemode.createCodemodeDescription?.([], { models: true }) ?? piCodemode.createCodemodeToolDefinition({ models: true }).description);
}

export function programRenderers(piCodemode: PiCodemode): Pick<ToolDefinition, "renderCall" | "renderResult"> {
	return {
		renderCall(args, theme, context) {
			const { code, ...rest } = (args ?? {}) as Record<string, unknown>;
			const state = context.state as DurationState & { script?: { code: string; colors: string; lines: string[] } };
			startDuration(state, rest.action === "wait", context.executionStarted);
			let text = formatToolCall(PROGRAM_TOOL_NAME, rest, theme);
			if (typeof code === "string" && code) {
				const source = code.replace(/\r/g, "").replace(/\t/g, "   ").trimEnd();
				const colors = SYNTAX_COLORS.map(c => theme.fg(c, "")).join("");
				if (state.script?.code !== source || state.script.colors !== colors) state.script = { code: source, colors, lines: highlightCode(source, "javascript") };
				const { lines } = state.script, shown = context.expanded ? lines : lines.slice(0, 10);
				text += `\n${shown.join("\n")}${shown.length < lines.length ? `\n${moreLines(lines.length - shown.length, theme)}` : ""}`;
			}
			const c = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			c.setText(text); return c;
		},
		renderResult: (result, options, theme, context) => (context.args as { action?: string }).action === "wait"
			? renderTextResult(result, options, theme, context) : piCodemode.renderResult(result, options, theme, context) as Text,
	};
}
