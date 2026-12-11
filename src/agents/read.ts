import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatSize, truncateHead, type TruncationResult } from "@earendil-works/pi-coding-agent";
import { parseJsonlBranch } from "../roots/paths.mjs";

export interface Conversation { entries: any[]; branch: any[]; }
type Kind = "message" | "tool_result" | "tool_call" | "compaction" | "branch_summary" | "custom";
interface Item { entryId: string; timestamp?: string; kind: Kind; role: string; toolName?: string; text: string; }
export type ReadDetails =
	| { id: string; total: number; shown: number; offset: number; entries: Omit<Item, "text">[] }
	| { id: string; entryId: string; offset: number; limit: number | null; totalLines: number; shownLines: number; truncation?: TruncationResult; fullOutputPath?: string };

export const storedConversation = (file: string | undefined): Conversation | undefined =>
	file && existsSync(file) ? parseJsonlBranch(readFileSync(file, "utf8")) : undefined;

function textContent(content: any, calls = false): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((b: any) => typeof b === "string" ? b : b?.type === "text" ? b.text ?? "" : calls && b?.type === "toolCall" ? `${b.name}(${JSON.stringify(b.arguments ?? {})})` : "").filter(Boolean).join("\n\n");
}

function items(entry: any): Item[] {
	const d = typeof entry.timestamp === "string" || typeof entry.timestamp === "number" ? new Date(entry.timestamp) : undefined;
	const timestamp = d && !Number.isNaN(d.getTime()) ? d.toISOString() : undefined;
	const base = { entryId: entry.id, ...(timestamp !== undefined && { timestamp }) };
	if (entry.type === "compaction" || entry.type === "branch_summary") return [{ ...base, kind: entry.type, role: entry.type, text: entry.summary ?? "" }];
	if (entry.type === "custom_message") return [{ ...base, kind: "custom", role: "custom", text: textContent(entry.content) }];
	if (entry.type === "custom") return [{ ...base, kind: "custom", role: "custom", text: JSON.stringify(entry.data ?? {}) }];
	if (entry.type !== "message" || !entry.message) return [];
	const m = entry.message;
	if (m.role === "toolResult") return [{ ...base, kind: "tool_result", role: m.role, toolName: m.toolName, text: textContent(m.content) }];
	const found: Item[] = [], text = textContent(m.content);
	if (text || m.role === "user" || (m.role === "assistant" && !m.content?.some?.((b: any) => b.type === "toolCall"))) found.push({ ...base, kind: "message", role: m.role, text });
	if (m.role === "assistant" && Array.isArray(m.content)) {
		for (const c of m.content) if (c?.type === "toolCall") found.push({ ...base, kind: "tool_call", role: "assistant", toolName: c.name, text: `${c.name}(${JSON.stringify(c.arguments ?? {})})` });
	}
	return found;
}

const header = (item: Item) => {
	const lbl = item.kind === "message" ? item.role : item.kind === "tool_call" || item.kind === "tool_result" ? `${item.kind} ${item.toolName}` : item.kind;
	return `${item.entryId}  ${lbl}${item.timestamp ? `  ${item.timestamp.slice(0, 16).replace("T", " ")}` : ""}`;
};
const preview = (text: string) => {
	const chars = Array.from(text.replace(/\s+/gu, " ").trim());
	return chars.length > 200 ? `${chars.slice(0, 199).join("")}…` : chars.join("");
};

export async function readConversation(
	who: { id: string; label: string; state: string }, conversation: Conversation, params: { limit?: number; offset?: number; entryId?: string },
): Promise<{ content: [{ type: "text"; text: string }]; details: ReadDetails }> {
	const res = (text: string, details: ReadDetails) => ({ content: [{ type: "text" as const, text }] as [{ type: "text"; text: string }], details });
	if (params.entryId === undefined) {
		const offset = params.offset ?? 0, limit = params.limit ?? 20, all = conversation.branch.flatMap(items), total = all.length;
		if (total === 0) return res(`Agent ${who.label} has no entries yet.`, { id: who.id, total, shown: 0, offset, entries: [] });
		if (offset >= total) return res(`No entries at offset ${offset} (total: ${total}).`, { id: who.id, total, shown: 0, offset, entries: [] });
		const page = all.slice(Math.max(0, total - offset - limit), total - offset);
		const rows = page.map(it => `${header(it)}\n  ${preview(it.text)}`);
		let start = 0;
		while (start < rows.length - 1 && truncateHead(rows.slice(start).join("\n\n")).truncated) start++;
		const shown = rows.length - start, older = total - offset - shown;
		const cont = older > 0 ? `\n\n[${older} older ${older === 1 ? "entry" : "entries"}. Use offset=${offset + shown} to continue.]` : "";
		return res(`Agent ${who.label}  ${who.state}: latest entries (${shown}/${total}, offset ${offset})\n\n${rows.slice(start).join("\n\n")}${cont}`,
			{ id: who.id, total, shown, offset, entries: page.slice(start).map(({ text: _, ...rest }) => rest) });
	}
	const offset = params.offset ?? 1, entryId = params.entryId;
	if (offset < 1) throw new Error("`offset` must be an integer of at least 1.");
	const exact = conversation.branch.find(e => e.id === entryId);
	const cands = exact ? [exact] : conversation.branch.filter(e => e.id.startsWith(entryId));
	if (cands.length > 1) throw new Error(`\`entryId\` is ambiguous: ${cands.slice(0, 20).map(e => e.id).join(", ")}${cands.length > 20 ? ` (${cands.length - 20} more)` : ""}`);
	const entry = cands[0], item = entry && items(entry)[0];
	if (!item) throw new Error(`No entry ${entryId} in the conversation of ${who.label}.`);
	const lines = (entry.type === "message" && "content" in entry.message ? textContent(entry.message.content, true) : item.text).split("\n");
	if (offset > lines.length) throw new Error(`\`offset\` ${offset} is beyond end of entry (${lines.length} lines total).`);
	const end = Math.min(lines.length, offset - 1 + (params.limit ?? lines.length)), selected = lines.slice(offset - 1, end).join("\n"), truncation = truncateHead(selected);
	if (truncation.firstLineExceedsLimit) {
		const fullOutputPath = join(await mkdtemp(join(tmpdir(), "pi-agents-read-")), "output.txt");
		await writeFile(fullOutputPath, selected, "utf8");
		const notice = `[Line ${offset} is ${formatSize(Buffer.byteLength(lines[offset - 1]!))}, exceeds ${formatSize(truncation.maxBytes)} limit. Full output: ${fullOutputPath} (entry lines ${offset}-${end})]`;
		const cont = end < lines.length ? `\n\n[Read the full page file before continuing. Use offset=${end + 1} to continue.]` : "";
		return res(`${header(item)}\n${notice}${cont}`, { id: who.id, entryId: entry.id, offset, limit: params.limit ?? null, totalLines: lines.length, shownLines: 0, truncation, fullOutputPath });
	}
	const shownLines = truncation.truncated ? truncation.outputLines : end - offset + 1, next = offset + shownLines;
	const notice = next <= lines.length ? `\n\n[Showing lines ${offset}-${next - 1} of ${lines.length}${truncation.truncatedBy === "bytes" ? ` (${formatSize(truncation.maxBytes)} limit)` : ""}. Use offset=${next} to continue.]` : "";
	return res(`${header(item)}\n${truncation.content}${notice}`, { id: who.id, entryId: entry.id, offset, limit: params.limit ?? null, totalLines: lines.length, shownLines, ...(truncation.truncated && { truncation }) });
}
