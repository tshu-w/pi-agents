// `read`: an Agent's conversation, as pi-tape's `history` shows a Session's entries; its formats are copied from
// pi-tape's extensions/history.ts, as the two packages do not depend on each other.
import { mkdtemp, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatSize, truncateHead, type TruncationResult } from "@earendil-works/pi-coding-agent";

/** A conversation's entries: all of them, and those of its current branch, oldest first, which `read` shows. */
export interface Conversation {
	entries: any[];
	branch: any[];
}

type Kind = "message" | "tool_result" | "tool_call" | "compaction" | "branch_summary" | "custom";
interface Item {
	entryId: string;
	timestamp?: string;
	kind: Kind;
	role: string;
	toolName?: string;
	text: string;
}

/** The entries of a Session file, its current branch running from its last entry up through each entry's parent. */
export function storedConversation(file: string | undefined): Conversation | undefined {
	if (!file || !existsSync(file)) return undefined;
	const entries: any[] = [];
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (!line) continue;
		let entry: any;
		try { entry = JSON.parse(line); } catch { continue; }
		if (typeof entry?.id === "string" && entry.type !== "session") entries.push(entry);
	}
	const byId = new Map(entries.map((entry) => [entry.id, entry]));
	const branch: any[] = [];
	for (let entry = entries.at(-1); entry; entry = byId.get(entry.parentId)) branch.unshift(entry);
	return { entries, branch };
}

function textContent(content: any, calls = false): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((block: any) => {
		if (typeof block === "string") return block;
		if (block?.type === "text") return block.text ?? "";
		if (calls && block?.type === "toolCall") return `${block.name}(${JSON.stringify(block.arguments ?? {})})`;
		return "";
	}).filter(Boolean).join("\n\n");
}

function isoTimestamp(value: unknown): string | undefined {
	if (typeof value !== "string" && typeof value !== "number") return undefined;
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function items(entry: any): Item[] {
	const timestamp = isoTimestamp(entry.timestamp);
	const base = { entryId: entry.id, ...(timestamp !== undefined && { timestamp }) };
	if (entry.type === "compaction" || entry.type === "branch_summary") return [{ ...base, kind: entry.type, role: entry.type, text: entry.summary ?? "" }];
	if (entry.type === "custom_message") return [{ ...base, kind: "custom", role: "custom", text: textContent(entry.content) }];
	if (entry.type === "custom") return [{ ...base, kind: "custom", role: "custom", text: JSON.stringify(entry.data ?? {}) }];
	if (entry.type !== "message" || !entry.message) return [];
	const message = entry.message;
	if (message.role === "toolResult") return [{ ...base, kind: "tool_result", role: message.role, toolName: message.toolName, text: textContent(message.content) }];
	const found: Item[] = [];
	const text = textContent(message.content);
	if (text || message.role === "user" || message.role === "assistant" && !message.content?.some?.((block: any) => block.type === "toolCall")) found.push({ ...base, kind: "message", role: message.role, text });
	if (message.role === "assistant" && Array.isArray(message.content)) {
		for (const call of message.content) {
			if (call?.type === "toolCall") found.push({ ...base, kind: "tool_call", role: "assistant", toolName: call.name, text: `${call.name}(${JSON.stringify(call.arguments ?? {})})` });
		}
	}
	return found;
}

function header(item: Item): string {
	const label = item.kind === "message" ? item.role : item.kind === "tool_call" || item.kind === "tool_result" ? `${item.kind} ${item.toolName}` : item.kind;
	return `${item.entryId}  ${label}${item.timestamp ? `  ${item.timestamp.slice(0, 16).replace("T", " ")}` : ""}`;
}

function preview(text: string): string {
	const chars = Array.from(text.replace(/\s+/gu, " ").trim());
	return chars.length > 200 ? `${chars.slice(0, 199).join("")}…` : chars.join("");
}

const metadata = ({ text: _, ...rest }: Item) => rest;

export type ReadDetails =
	| { id: string; total: number; shown: number; offset: number; entries: Omit<Item, "text">[] }
	| { id: string; entryId: string; offset: number; limit: number | null; totalLines: number; shownLines: number; truncation?: TruncationResult; fullOutputPath?: string };

/**
 * The latest entries of a conversation, `limit` of them after skipping `offset`, oldest first, as many of them as the
 * output limit holds, newest kept; or with `entryId`, that entry in full, `limit` lines from line `offset`.
 */
export async function readConversation(
	who: { id: string; label: string; state: string },
	conversation: Conversation,
	params: { limit?: number; offset?: number; entryId?: string },
): Promise<{ content: [{ type: "text"; text: string }]; details: ReadDetails }> {
	const result = (text: string, details: ReadDetails) => ({ content: [{ type: "text" as const, text }] as [{ type: "text"; text: string }], details });
	if (params.entryId === undefined) {
		const offset = params.offset ?? 0;
		const limit = params.limit ?? 20;
		const all = conversation.branch.flatMap(items);
		const total = all.length;
		if (total === 0) return result(`Agent ${who.label} has no entries yet.`, { id: who.id, total, shown: 0, offset, entries: [] });
		if (offset >= total) return result(`No entries at offset ${offset} (total: ${total}).`, { id: who.id, total, shown: 0, offset, entries: [] });
		const page = all.slice(Math.max(0, total - offset - limit), total - offset);
		const rows = page.map((item) => `${header(item)}\n  ${preview(item.text)}`);
		let start = 0;
		while (start < rows.length - 1 && truncateHead(rows.slice(start).join("\n\n")).truncated) start++;
		const shown = rows.length - start;
		const older = total - offset - shown;
		const continuation = older > 0 ? `\n\n[${older} older ${older === 1 ? "entry" : "entries"}. Use offset=${offset + shown} to continue.]` : "";
		const text = `Agent ${who.label}  ${who.state}: latest entries (${shown}/${total}, offset ${offset})\n\n${rows.slice(start).join("\n\n")}${continuation}`;
		return result(text, { id: who.id, total, shown, offset, entries: page.slice(start).map(metadata) });
	}
	const offset = params.offset ?? 1;
	if (offset < 1) throw new Error("`offset` must be an integer of at least 1.");
	const entryId = params.entryId;
	const exact = conversation.branch.find((entry) => entry.id === entryId);
	const candidates = exact ? [exact] : conversation.branch.filter((entry) => entry.id.startsWith(entryId));
	if (candidates.length > 1) throw new Error(`\`entryId\` is ambiguous: ${candidates.slice(0, 20).map((entry) => entry.id).join(", ")}${candidates.length > 20 ? ` (${candidates.length - 20} more)` : ""}`);
	const entry = candidates[0];
	const item = entry && items(entry)[0];
	if (!item) throw new Error(`No entry ${entryId} in the conversation of ${who.label}.`);
	const body = entry.type === "message" && "content" in entry.message ? textContent(entry.message.content, true) : item.text;
	const lines = body.split("\n");
	if (offset > lines.length) throw new Error(`\`offset\` ${offset} is beyond end of entry (${lines.length} lines total).`);
	const end = Math.min(lines.length, offset - 1 + (params.limit ?? lines.length));
	const selected = lines.slice(offset - 1, end).join("\n");
	const truncation = truncateHead(selected);
	if (truncation.firstLineExceedsLimit) {
		const fullOutputPath = join(await mkdtemp(join(tmpdir(), "pi-agents-read-")), "output.txt");
		await writeFile(fullOutputPath, selected, "utf8");
		const notice = `[Line ${offset} is ${formatSize(Buffer.byteLength(lines[offset - 1]!))}, exceeds ${formatSize(truncation.maxBytes)} limit. Full output: ${fullOutputPath} (entry lines ${offset}-${end})]`;
		const continuation = end < lines.length ? `\n\n[Read the full page file before continuing. Use offset=${end + 1} to continue.]` : "";
		return result(`${header(item)}\n${notice}${continuation}`, { id: who.id, entryId: entry.id, offset, limit: params.limit ?? null, totalLines: lines.length, shownLines: 0, truncation, fullOutputPath });
	}
	const shownLines = truncation.truncated ? truncation.outputLines : end - offset + 1;
	const next = offset + shownLines;
	const notice = next <= lines.length ? `\n\n[Showing lines ${offset}-${next - 1} of ${lines.length}${truncation.truncatedBy === "bytes" ? ` (${formatSize(truncation.maxBytes)} limit)` : ""}. Use offset=${next} to continue.]` : "";
	return result(`${header(item)}\n${truncation.content}${notice}`, { id: who.id, entryId: entry.id, offset, limit: params.limit ?? null, totalLines: lines.length, shownLines, ...(truncation.truncated ? { truncation } : {}) });
}
