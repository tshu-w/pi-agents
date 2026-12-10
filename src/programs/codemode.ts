import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { getKeybindings } from "@earendil-works/pi-tui";
import { getPackageDir, VERSION, type AgentToolResult, type AgentToolUpdateCallback, type ExtensionToolContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";

type Codemode = typeof import("@earendil-works/pi-codemode");

export const CODEMODE_TOOL_NAME = "codemode";

let loaded: Promise<Codemode> | undefined;

function importPiDependency(name: string) {
	const dirs = createRequire(join(getPackageDir(), "package.json")).resolve.paths(name) ?? [];
	const entry = dirs.map((dir) => join(dir, name, "dist/index.js")).find(existsSync);
	if (!entry) throw new Error(`pi-agents requires Pi with ${name}`);
	return import(pathToFileURL(entry).href);
}

/** Pi ships `@earendil-works/pi-codemode` but does not alias it for extensions, so load Pi's copy. */
export function loadCodemode(): Promise<Codemode> {
	loaded ??= importPiDependency("@earendil-works/pi-codemode");
	return loaded;
}

export interface PiWorkerSource {
	getQuickJSWasmPath(): string;
	getCodemodeWorkerSpecifier(): string | URL | undefined;
}

let workerSource: Promise<PiWorkerSource> | undefined;

/** Loads Pi's `dist/config.js`, the module its executor reads them from. */
export function loadPiWorkerSource(): Promise<PiWorkerSource> {
	workerSource ??= import(pathToFileURL(join(getPackageDir(), "dist", "config.js")).href);
	return workerSource;
}

/**
 * Parts of Pi's `codemode` tool that its package entry does not export, the Pi internals pi-agents depends on with
 * `installProgramPatches`. Pi 1.9.0 lists the tools scripts can call in a `codemode` system prompt section, made by
 * `createCodemodeSection`; earlier releases list them in the tool's description, made by `createCodemodeDescription`.
 */
export interface PiCodemode {
	createCodemodeToolDefinition(options: Record<string, unknown>): ToolDefinition & { reachesTools: (input: { code: unknown }) => "all" | string[] };
	createCodemodeDescription?(tools: unknown[], options?: Record<string, unknown>): string;
	createCodemodeSection?(tools: unknown[], active: Set<string>, mode: "on" | "only", budget: number): string | undefined;
	/** The section's default estimated-token budget for declarations, with `createCodemodeSection`. */
	inlineBudget?: number;
	codemodeSchema: unknown;
	executeCodemode(
		toolCallId: string,
		input: { code: string },
		signal: AbortSignal | undefined,
		onUpdate: AgentToolUpdateCallback<unknown> | undefined,
		ctx: ExtensionToolContext,
		options: Record<string, unknown>,
	): Promise<AgentToolResult<unknown> & { isError?: boolean }>;
	renderResult(result: unknown, options: unknown, theme: unknown, context: unknown): unknown;
}

let internals: Promise<PiCodemode> | undefined;

export function loadPiCodemode(): Promise<PiCodemode> {
	internals ??= (async () => {
		const dist = join(getPackageDir(), "dist");
		const load = (file: string) => import(pathToFileURL(join(dist, file)).href);
		const [tool, execute, renderer, tui] = await Promise.all([
			load("extensions/codemode/tool.js"),
			load("extensions/codemode/execute.js"),
			load("extensions/codemode/renderer.js"),
			importPiDependency("@earendil-works/pi-tui"),
		]);
		// Checked before pi-agents patches anything, so that a Pi without them fails to load it cleanly.
		const missing = [
			typeof tool.createCodemodeToolDefinition !== "function" && "createCodemodeToolDefinition",
			tool.codemodeSchema === undefined && "codemodeSchema",
			typeof tool.createCodemodeSection !== "function" && typeof tool.createCodemodeDescription !== "function" && "createCodemodeSection",
			typeof execute.executeCodemode !== "function" && "executeCodemode",
			typeof renderer.codemodeRenderers?.renderResult !== "function" && "codemodeRenderers",
		].filter(Boolean);
		if (missing.length > 0) throw new Error(`pi-agents does not support Pi ${VERSION}: its codemode lacks ${missing.join(", ")}`);
		const section = typeof tool.createCodemodeSection === "function";
		const defaults = section ? (await load("core/settings-defaults.js")).SETTINGS_DEFAULTS : undefined;
		return {
			createCodemodeToolDefinition: tool.createCodemodeToolDefinition,
			...(section
				? { createCodemodeSection: tool.createCodemodeSection, inlineBudget: defaults?.codemode?.inlineBudget ?? 0 }
				: { createCodemodeDescription: tool.createCodemodeDescription }),
			codemodeSchema: tool.codemodeSchema,
			executeCodemode: execute.executeCodemode,
			// A bundled Pi keeps its keybindings in its embedded pi-tui, which `dist/` does not import;
			// share them so key hints name the configured keys.
			renderResult(...args: unknown[]) {
				tui.setKeybindings(getKeybindings());
				return renderer.codemodeRenderers.renderResult(...args);
			},
		};
	})();
	return internals;
}
