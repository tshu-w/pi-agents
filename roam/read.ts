// `read`: an Agent's conversation (pd's read.ts on Roam): its latest entries, oldest first, or one entry in full.

import type { Context } from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv, ToolDiagnostic } from "@earendil-works/pi-roam/v1/worker";
import { continuation, written } from "./bound.ts";
import { formatSize, truncateHead } from "./truncate.ts";
import { type HistoryEntry, isUser } from "./view.ts";

type Kind = "message" | "tool_result" | "tool_call" | "compaction" | "custom";
type Item = { entryId: string; timestamp?: string; kind: Kind; role: string; toolName?: string; text: string };

function textContent(content: unknown, calls = false): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) => {
			if (block?.type === "text") return block.text ?? "";
			if (calls && block?.type === "toolCall") return `${block.name}(${JSON.stringify(block.arguments ?? {})})`;
			return "";
		})
		.filter(Boolean)
		.join("\n\n");
}

function items(entry: HistoryEntry): Item[] {
	const message = entry.model?.[0] as
		| { role: string; content: unknown; timestamp?: number; toolName?: string }
		| undefined;
	const at = message?.timestamp === undefined ? undefined : new Date(message.timestamp);
	const base = {
		entryId: String(entry.id),
		...(at && !Number.isNaN(at.getTime()) && { timestamp: at.toISOString() }),
	};
	if (entry.kind === "pi.compaction")
		return [
			{
				...base,
				kind: "compaction",
				role: "compaction",
				text: textContent(message?.content)
					.replace(/^[\s\S]*?<summary>\n/, "")
					.replace(/\n<\/summary>$/, ""),
			},
		];
	if (!message) return [];
	if (message.role === "toolResult")
		return [
			{
				...base,
				kind: "tool_result",
				role: "toolResult",
				toolName: message.toolName,
				text: textContent(message.content),
			},
		];
	// An input with the user's role that is no person's, as another Agent's or a report, is a custom one.
	if (message.role === "user" && !isUser(entry))
		return [{ ...base, kind: "custom", role: "custom", text: textContent(message.content) }];
	if (message.role !== "user" && message.role !== "assistant") return [];
	const found: Item[] = [];
	const text = textContent(message.content);
	const calls =
		message.role === "assistant" && Array.isArray(message.content)
			? (message.content as { type: string; name: string; arguments?: unknown }[]).filter(
					(block) => block?.type === "toolCall",
				)
			: [];
	if (text || message.role === "user" || !calls.length)
		found.push({ ...base, kind: "message", role: message.role, text });
	for (const call of calls)
		found.push({
			...base,
			kind: "tool_call",
			role: "assistant",
			toolName: call.name,
			text: `${call.name}(${JSON.stringify(call.arguments ?? {})})`,
		});
	return found;
}

function header(item: Item): string {
	const label =
		item.kind === "message"
			? item.role
			: item.kind === "tool_call" || item.kind === "tool_result"
				? `${item.kind} ${item.toolName}`
				: item.kind;
	return `${item.entryId}  ${label}${item.timestamp ? `  ${item.timestamp.slice(0, 16).replace("T", " ")}` : ""}`;
}

function preview(text: string): string {
	const chars = Array.from(text.replace(/\s+/gu, " ").trim());
	return chars.length > 200 ? `${chars.slice(0, 199).join("")}…` : chars.join("");
}

const metadata = ({ text: _, ...rest }: Item) => rest;

/**
 * The latest entries of a conversation, oldest first, `limit` of them after skipping `offset`, as many as the output
 * limit holds, newest kept; or with `entryId`, that entry in full, `limit` lines from line `offset`. The notices are
 * Durable's diagnostics.
 */
export async function readConversation(
	who: { id: string; label: string; state: string },
	branch: HistoryEntry[],
	params: { limit?: number; offset?: number; entryId?: string },
	env: ExecutionEnv | undefined,
	context: Context,
) {
	const result = (text: string, details: object, diagnostics: ToolDiagnostic[] = []) => ({
		text,
		details,
		diagnostics,
	});
	if (params.entryId === undefined) {
		const offset = params.offset ?? 0;
		const limit = params.limit ?? 20;
		const all = branch.flatMap(items);
		const total = all.length;
		if (total === 0)
			return result(`Agent ${who.label} has no entries yet.`, { id: who.id, total, shown: 0, offset, entries: [] });
		if (offset >= total)
			return result(`No entries at offset ${offset} (total: ${total}).`, {
				id: who.id,
				total,
				shown: 0,
				offset,
				entries: [],
			});
		const page = all.slice(Math.max(0, total - offset - limit), total - offset);
		const rows = page.map((item) => `${header(item)}\n  ${preview(item.text)}`);
		let start = 0;
		while (start < rows.length - 1 && truncateHead(rows.slice(start).join("\n\n")).truncated) start++;
		const shown = rows.length - start;
		const older = total - offset - shown;
		const text = `Agent ${who.label}  ${who.state}: latest entries (${shown}/${total}, offset ${offset})\n\n${rows.slice(start).join("\n\n")}`;
		return result(
			text,
			{ id: who.id, total, shown, offset, entries: page.slice(start).map(metadata) },
			older > 0 ? [continuation(older, offset + shown, older === 1 ? "older entry" : "older entries")] : [],
		);
	}
	const offset = params.offset ?? 1;
	if (offset < 1) throw new Error("`offset` must be an integer of at least 1.");
	const entryId = params.entryId;
	const exact = branch.find((entry) => String(entry.id) === entryId);
	const candidates = exact ? [exact] : branch.filter((entry) => String(entry.id).startsWith(entryId));
	if (candidates.length > 1)
		throw new Error(
			`\`entryId\` is ambiguous: ${candidates
				.slice(0, 20)
				.map((entry) => entry.id)
				.join(", ")}${candidates.length > 20 ? ` (${candidates.length - 20} more)` : ""}`,
		);
	const entry = candidates[0];
	const item = entry && items(entry)[0];
	if (!entry || !item) throw new Error(`No entry ${entryId} in the conversation of ${who.label}.`);
	const body =
		item.kind === "message" || item.kind === "tool_call" ? textContent(entry.model![0]!.content, true) : item.text;
	const lines = body.split("\n");
	if (offset > lines.length)
		throw new Error(`\`offset\` ${offset} is beyond end of entry (${lines.length} lines total).`);
	const end = Math.min(lines.length, offset - 1 + (params.limit ?? lines.length));
	const selected = lines.slice(offset - 1, end).join("\n");
	const truncation = truncateHead(selected);
	const details = { id: who.id, entryId: item.entryId, offset, limit: params.limit ?? null, totalLines: lines.length };
	if (truncation.firstLineExceedsLimit) {
		const fullOutputPath = env === undefined ? undefined : await written(env, "pi-agents-read", selected, context);
		const diagnostics: ToolDiagnostic[] = [
			{
				severity: "warn",
				code: "truncated",
				message: `Line ${offset} is ${formatSize(Buffer.byteLength(lines[offset - 1]!))}, exceeds ${formatSize(truncation.maxBytes)} limit.${fullOutputPath ? ` Full output: ${fullOutputPath}` : ""} (entry lines ${offset}-${end})`,
			},
			...(end < lines.length
				? [
						{
							severity: "info" as const,
							message: `Read the full page file before continuing. Use offset=${end + 1} to continue.`,
						},
					]
				: []),
		];
		return result(header(item), { ...details, shownLines: 0, truncation, fullOutputPath }, diagnostics);
	}
	const shownLines = truncation.truncated ? truncation.outputLines : end - offset + 1;
	const next = offset + shownLines;
	const diagnostics: ToolDiagnostic[] =
		next <= lines.length
			? [
					{
						severity: "info",
						code: "truncated",
						message: `Showing lines ${offset}-${next - 1} of ${lines.length}${truncation.truncatedBy === "bytes" ? ` (${formatSize(truncation.maxBytes)} limit)` : ""}. Use offset=${next} to continue.`,
					},
				]
			: [];
	return result(
		`${header(item)}\n${truncation.content}`,
		{ ...details, shownLines, ...(truncation.truncated && { truncation }) },
		diagnostics,
	);
}
