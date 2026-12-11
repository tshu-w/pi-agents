import { DEFAULT_MAX_BYTES, formatSize, keyHint, truncateToVisualLines } from "@earendil-works/pi-coding-agent";
import { type Component, Container, getCapabilities, getImageDimensions, imageFallback, Spacer, Text, truncateToWidth } from "@earendil-works/pi-tui";
import type { Truncation } from "./output.ts";

type ToolCallTheme = { bold(text: string): string; fg(color: "toolTitle" | "text", text: string): string; };
interface ResultTheme { fg(color: "toolOutput" | "muted" | "warning", text: string): string; bold(text: string): string; }
export interface DurationState { startedAt?: number; endedAt?: number; interval?: ReturnType<typeof setInterval>; }

const ANSI = /\x1b\][\s\S]*?(?:\x07|\x1b\\|\x9c)|(?:(?:\x1b\[|\x9b)[<=>]|[\x1b\x9b][[\]()#;?]*)(?:\d{1,4}(?:[;:]\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]/g;
const displayText = (t: string) => t.replace(ANSI, "").replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFF9-\uFFFB]/g, "").replace(/\r/g, "").replace(/\t/g, "   ");
const outputText = (t: string, theme: ResultTheme) => displayText(t).split("\n").filter(l => l.trim()).map(l => theme.fg("toolOutput", l)).join("\n");

export function formatToolCall(name: string, args: unknown, theme: ToolCallTheme): string {
	const fields = Object.entries((args ?? {}) as Record<string, unknown>).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${JSON.stringify(v) ?? String(v)}`).join(", ");
	return `${theme.fg("toolTitle", theme.bold(name))}${theme.fg("text", `(${fields})`)}`;
}

export function renderToolCall(name: string, args: unknown, theme: ToolCallTheme, last?: unknown): Text {
	const c = last instanceof Text ? last : new Text("", 0, 0);
	c.setText(formatToolCall(name, args, theme));
	return c;
}

export const moreLines = (hidden: number, theme: { fg(color: "muted", text: string): string }) =>
	`${theme.fg("muted", `... (${hidden} more lines,`)} ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;

export const startDuration = (state: DurationState, enabled: boolean, started: boolean) => {
	if (enabled && started && state.startedAt === undefined) state.startedAt = Date.now();
};

export function formatDuration(ms: number): string {
	const s = ms / 1000;
	if (s < 60) return `${s.toFixed(1)}s`;
	const total = Math.floor(s), m = Math.floor(total / 60);
	return m < 60 ? `${m}m ${total % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m ${total % 60}s`;
}

export function renderResultList(results: { line: string; body: string }[], notes: string[], { truncation, fullOutputPath }: Partial<Truncation>, theme: ResultTheme): Component {
	let cached: { width: number; lines: string[] } | undefined;
	return {
		render(width) {
			if (cached?.width !== width) {
				const lines: string[] = [];
				for (const { line, body } of results) {
					lines.push(...new Text(theme.fg("toolOutput", theme.bold(displayText(line))), 0, 0).render(width));
					const p = truncateToVisualLines(outputText(body, theme), 5, width - 2, 0, "start");
					lines.push(...p.visualLines.map(v => `  ${v}`));
					if (p.skippedCount > 0) lines.push(truncateToWidth(`  ${moreLines(p.skippedCount, theme)}`, width, "..."));
				}
				lines.push(...new Text(outputText(notes.join("\n"), theme), 0, 0).render(width));
				const warnings = [
					...(fullOutputPath ? [`Full output: ${fullOutputPath}`] : []),
					...(truncation?.truncated ? [truncation.truncatedBy === "lines"
						? `Truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines`
						: `Truncated: ${truncation.outputLines} lines shown (${formatSize(truncation.maxBytes ?? DEFAULT_MAX_BYTES)} limit)`] : []),
				];
				if (warnings.length) lines.push(...new Text(theme.fg("warning", `[${warnings.join(". ")}]`), 0, 0).render(width));
				cached = { width, lines };
			}
			return cached.lines;
		},
		invalidate() { cached = undefined; },
	};
}

export function renderTextResult(
	result: { content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> },
	options: { expanded: boolean; isPartial: boolean },
	theme: ResultTheme,
	context: { state: unknown; invalidate: () => void; lastComponent?: unknown; durationMs?: number; showImages?: boolean },
	tidy?: () => Component | undefined,
): Component {
	const images = getCapabilities().images && context.showImages ? "" : result.content.flatMap(p => p.type !== "image" ? [] : [imageFallback(
		p.mimeType ?? "image/unknown", p.data && p.mimeType ? getImageDimensions(p.data, p.mimeType) ?? undefined : undefined,
	)]).join("\n");
	const text = result.content.flatMap(p => p.type === "text" && p.text ? [displayText(p.text)] : []).join("\n");
	const output = [text, images].filter(Boolean).join("\n").trim(), lines = output ? output.split("\n") : [];
	const shown = options.expanded ? lines : lines.slice(0, 10), tidied = options.expanded ? undefined : tidy?.();
	const sections: Component[] = [];
	if (tidied) {
		const s = new Container(); s.addChild(tidied);
		if (images) s.addChild(new Text(theme.fg("toolOutput", images), 0, 0));
		sections.push(s);
	} else if (shown.length) {
		let body = shown.map(l => theme.fg("toolOutput", l)).join("\n");
		if (shown.length < lines.length) body += `\n${moreLines(lines.length - shown.length, theme)}`;
		sections.push(new Text(body, 0, 0));
	}
	const st = context.state as DurationState;
	if (st.startedAt !== undefined) {
		if (options.isPartial && !st.interval) st.interval = setInterval(context.invalidate, 1000);
		if (!options.isPartial) { st.endedAt ??= Date.now(); clearInterval(st.interval); st.interval = undefined; }
		const ms = !options.isPartial && context.durationMs !== undefined ? context.durationMs : (st.endedAt ?? Date.now()) - st.startedAt;
		sections.push(new Text(theme.fg("muted", `${options.isPartial ? "Elapsed" : "Took"} ${formatDuration(ms)}`), 0, 0));
	}
	const c = context.lastComponent instanceof Container ? context.lastComponent : new Container();
	c.clear();
	for (const s of sections) { c.addChild(new Spacer(1)); c.addChild(s); }
	return c;
}
