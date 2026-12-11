import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, truncateHead, type TruncationResult } from "@earendil-works/pi-coding-agent";

export interface Truncation { truncation: TruncationResult; fullOutputPath: string; }
export interface BoundedText { text: string; kept: string; notice?: string; details?: Truncation; }

export function rejectFields(params: Record<string, unknown>, action: string, fields: string[]): void {
	const present = fields.filter(f => params[f] !== undefined);
	if (present.length) throw new Error(`${action} does not accept: ${present.join(", ")}`);
}

export function boundText(text: string, prefix: string): BoundedText {
	const truncation = truncateHead(text, { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES });
	if (!truncation.truncated) return { text, kept: text };
	const fullOutputPath = join(mkdtempSync(join(tmpdir(), `${prefix}-`)), "output.txt");
	writeFileSync(fullOutputPath, text, "utf8");
	const summary = truncation.firstLineExceedsLimit
		? `Line 1 is ${formatSize(Buffer.byteLength(text.split("\n")[0]!, "utf8"))}, exceeds ${formatSize(truncation.maxBytes)} limit.`
		: `Showing lines 1-${truncation.outputLines} of ${truncation.totalLines}${truncation.truncatedBy === "bytes" ? ` (${formatSize(truncation.maxBytes)} limit)` : ""}.`;
	const notice = `[${summary} Full output: ${fullOutputPath}]`;
	return { text: `${truncation.content}\n\n${notice}`, kept: truncation.content, notice, details: { truncation, fullOutputPath } };
}
