import { highlightCode, type ExtensionAPI, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { CODEMODE_TOOL_NAME, type PiCodemode } from "./codemode.ts";
import { PROGRAM_TOOL_NAME } from "./execute.ts";
import { shortId } from "../agents/registry.ts";
import { formatToolCall, moreLines, renderTextResult, startDuration, type DurationState } from "../render-call.ts";

const CODEMODE_INTROS = [
	"Run JavaScript that calls other tools. ",
	"Run JavaScript code to orchestrate/compose tool calls\n",
];
const MODEL_API_START = "\n\nModel API:";
const TOOL_LIST_START = "\n\nNested tools:";

type Loadout = Parameters<NonNullable<ToolDefinition["prepareLoadout"]>>[0];
type Changes = ReturnType<NonNullable<ToolDefinition["prepareLoadout"]>>;
type Renderers = Pick<ToolDefinition, "renderCall" | "renderResult">;

const CODE_PREVIEW_LINES = 10;
// The colors Pi highlights JavaScript with; renderers get the same theme object after a theme change, so these tell it apart.
const SYNTAX_COLORS = ["text", "muted", "syntaxComment", "syntaxKeyword", "syntaxFunction", "syntaxVariable", "syntaxString", "syntaxNumber", "syntaxType", "syntaxOperator", "syntaxPunctuation"] as const;

type CallState = DurationState & { script?: { code: string; colors: string; lines: string[] } };

export const PROGRAM_ONLY_FLAG = "program-only";
const PROGRAM_ONLY = Symbol.for("pi-agents:program-only");

export function applyProgramOnlyFlag(pi: ExtensionAPI): void {
	if (pi.getFlag(PROGRAM_ONLY_FLAG) === true) (globalThis as Record<symbol, unknown>)[PROGRAM_ONLY] = true;
	const active = pi.getActiveTools();
	if (programOnly(pi) && !active.includes(PROGRAM_TOOL_NAME)) pi.setActiveTools([...active, PROGRAM_TOOL_NAME]);
}

function programOnly(pi: ExtensionAPI): boolean {
	return pi.getFlag(PROGRAM_ONLY_FLAG) === true || (globalThis as Record<symbol, unknown>)[PROGRAM_ONLY] === true;
}

function codemodeSettings(pi: ExtensionAPI): { mode: "on" | "only"; inlineBudget?: number } {
	const settings = pi.getSettings().codemode;
	const budget = settings?.inlineBudget;
	return {
		mode: programOnly(pi) || settings?.mode === "only" ? "only" : "on",
		inlineBudget: typeof budget === "number" && Number.isFinite(budget) && budget >= 0 ? budget : undefined,
	};
}

function describeProgram(intro: string, agentApi: string, codemodeDescription: string): string {
	const prefix = CODEMODE_INTROS.find((candidate) => codemodeDescription.startsWith(candidate));
	const description = prefix ? codemodeDescription.slice(prefix.length) : codemodeDescription;
	const modelApi = description.indexOf(MODEL_API_START);
	const at = modelApi >= 0 ? modelApi : description.indexOf(TOOL_LIST_START);
	const [before, after] = at < 0 ? [description, ""] : [description.slice(0, at), description.slice(at)];
	return `${intro}\n\n${before}\n\n${agentApi}${after}`;
}

/**
 * The declarations of the tools around `program`, as `codemode`'s are. Where Pi lists the tools scripts can call in a
 * `codemode` system prompt section, which only Pi's own `codemode` writes, `program` writes it as its `program`
 * section, from the tools of each Agent's own Session.
 */
export function programLoadout(pi: ExtensionAPI, piCodemode: PiCodemode, intro: string, agentApi: string): (loadout: Loadout) => Changes {
	// The direct tools active when the last section was written, which `only` leaves undeclared; undefined before the first.
	let listed: Set<string> | undefined;
	const { prepareLoadout } = piCodemode.createCodemodeToolDefinition({
		models: true,
		getMode: () => codemodeSettings(pi).mode,
		getInlineBudget: () => codemodeSettings(pi).inlineBudget,
		getListedTools: () => listed,
	});
	const { createCodemodeSection } = piCodemode;
	if (createCodemodeSection) {
		pi.on("before_agent_start", (event) => {
			const { sections } = event.systemPromptOptions;
			const active = new Set(pi.getActiveTools());
			const tools = pi.getAllTools();
			listed = new Set(tools.filter((tool) => tool.exposure === "direct" && active.has(tool.name)).map((tool) => tool.name));
			const { mode, inlineBudget } = codemodeSettings(pi);
			const section = active.has(PROGRAM_TOOL_NAME) ? createCodemodeSection(tools, active, mode, inlineBudget ?? piCodemode.inlineBudget ?? 0) : undefined;
			if (section) sections[PROGRAM_TOOL_NAME] = section;
			else delete sections[PROGRAM_TOOL_NAME];
		});
	}
	return (loadout) => {
		const changes = prepareLoadout!(loadout) ?? {};
		const { [CODEMODE_TOOL_NAME]: codemodeDescription, ...descriptions }: Record<string, string> = { ...changes.descriptions };
		if (codemodeDescription !== undefined) descriptions[PROGRAM_TOOL_NAME] = describeProgram(intro, agentApi, codemodeDescription);
		return { descriptions, hiddenDeclarations: changes.hiddenDeclarations };
	};
}

export function programDescription(piCodemode: PiCodemode, intro: string, agentApi: string): string {
	const codemode = piCodemode.createCodemodeDescription?.([], { models: true }) ?? piCodemode.createCodemodeToolDefinition({ models: true }).description;
	return describeProgram(intro, agentApi, codemode);
}

export function programRenderers(piCodemode: PiCodemode): Renderers {
	return {
		renderCall(args, theme, context) {
			const { code, ...rest } = (args ?? {}) as Record<string, unknown>;
			const state = context.state as CallState;
			startDuration(state, rest.action === "wait", context.executionStarted);
			let text = formatToolCall(PROGRAM_TOOL_NAME, rest, theme);
			if (typeof code === "string" && code) {
				const source = code.replace(/\r/g, "").replace(/\t/g, "   ").trimEnd();
				const colors = SYNTAX_COLORS.map((color) => theme.fg(color, "")).join("");
				if (state.script?.code !== source || state.script.colors !== colors) state.script = { code: source, colors, lines: highlightCode(source, "javascript") };
				const { lines } = state.script;
				const shown = context.expanded ? lines : lines.slice(0, CODE_PREVIEW_LINES);
				text += `\n${shown.join("\n")}`;
				if (shown.length < lines.length) text += `\n${moreLines(lines.length - shown.length, theme)}`;
			}
			const component = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			component.setText(text);
			return component;
		},
		renderResult: (result, options, theme, context) => (context.args as { action?: string }).action === "wait"
			? renderTextResult(result, options, theme, context)
			: piCodemode.renderResult(result, options, theme, context) as Text,
	};
}
