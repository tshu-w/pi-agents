import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { textOf } from "../roots/paths.mjs";
import { entryLine, localTime, MESSAGE_TAG, MESSAGE_TYPE, type Entry } from "./registry.ts";

interface SearchText { time: number; text: string; request?: boolean; }
interface SavedModel { provider: string; modelId: string; thinkingLevel: string; }
interface Parsed { texts: SearchText[]; answer?: SearchText; model?: SavedModel; }
export interface ListItem { entry: Entry; match?: SearchText & { excerpt: string }; }

const cache = new Map<string, Parsed & { stamp: string }>();
const CHUNK_BYTES = 256 * 1024;
const flatten = (t: string) => t.replace(/\s+/g, " ").trim();
const bodyOf = (c: string) => c.startsWith(`<${MESSAGE_TAG} `) ? c.slice(c.indexOf("\n") + 1, c.lastIndexOf("\n")) : c;

export const savedModel = (file: string | undefined): SavedModel | undefined => parse(file).model;

function parse(sessionFile: string | undefined): Parsed {
	if (!sessionFile) return { texts: [] };
	const stats = statSync(sessionFile, { throwIfNoEntry: false });
	if (!stats) { cache.delete(sessionFile); return { texts: [] }; }
	const stamp = `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}`;
	const cached = cache.get(sessionFile);
	if (cached?.stamp === stamp) return cached;
	const texts: SearchText[] = [], parents = new Map<string, { parentId?: string; model?: { provider: string; modelId: string }; thinkingLevel?: string; reply?: SearchText | null }>();
	let leaf: string | undefined;
	for (const line of readFileSync(sessionFile, "utf8").split("\n")) {
		if (!line) continue;
		let e: Record<string, any>; try { e = JSON.parse(line); } catch { continue; }
		const time = Date.parse(e.timestamp ?? "") || 0;
		if (typeof e.id === "string" && e.type !== "session") {
			leaf = e.id;
			const isAsst = e.type === "message" && e.message?.role === "assistant";
			const replyText = isAsst ? textOf(e.message.content).trim() : "";
			parents.set(e.id, {
				parentId: e.parentId ?? undefined,
				...(e.type === "model_change" && { model: { provider: e.provider, modelId: e.modelId } }),
				...(isAsst && { model: { provider: e.message.provider, modelId: e.message.model }, reply: e.message.stopReason === "stop" && replyText ? { time, text: replyText } : null }),
				...(e.type === "thinking_level_change" && { thinkingLevel: e.thinkingLevel }),
			});
		}
		if ((e.type === "compaction" || e.type === "branch_summary") && typeof e.summary === "string") texts.push({ time, text: e.summary });
		else if (e.type === "message" && e.message?.role === "user") { const t = textOf(e.message.content); if (t) texts.push({ time, text: t, request: true }); }
		else if (e.type === "custom_message" && e.customType === MESSAGE_TYPE && typeof e.content === "string") {
			texts.push({ time, text: e.content, request: e.details?.delivery !== "write" && (e.content.startsWith(`<${MESSAGE_TAG} `) || e.details?.user === true) });
		}
	}
	let model: { provider: string; modelId: string } | undefined, thinkingLevel: string | undefined, reply: SearchText | null | undefined;
	for (let id = leaf; id !== undefined && !(model && thinkingLevel && reply !== undefined);) {
		const e = parents.get(id);
		model ??= e?.model; thinkingLevel ??= e?.thinkingLevel;
		if (reply === undefined) reply = e?.reply;
		id = e?.parentId;
	}
	const parsed = { stamp, texts, ...(reply && { answer: reply }), ...(model && { model: { ...model, thinkingLevel: thinkingLevel ?? "off" } }) };
	cache.set(sessionFile, parsed);
	return parsed;
}

export function searchEntries(entries: Entry[], query: string | undefined): ListItem[] {
	if (!query?.trim()) return entries.map(entry => ({ entry }));
	const groups = query.toLowerCase().split("|").map(g => g.trim().split(/\s+/).filter(Boolean)).filter(g => g.length > 0);
	const match = (text: string) => { const lower = text.toLowerCase(); return groups.find(terms => terms.every(t => lower.includes(t))); };
	const items: Array<ListItem & { time: number }> = [];
	for (const entry of entries) {
		let latest: ListItem["match"];
		for (const t of parse(entry.sessionFile).texts) {
			const terms = match(t.text);
			if (terms && (!latest || t.time >= latest.time)) {
				const flat = t.text.replace(/\s+/g, " "), idx = Math.max(0, flat.toLowerCase().indexOf(terms[0]!));
				const start = Math.max(0, idx - 40), end = Math.min(flat.length, idx + terms[0]!.length + 80);
				latest = { ...t, excerpt: `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}` };
			}
		}
		if (latest) items.push({ entry, match: latest, time: latest.time });
		else if (match(`${entry.id}\n${entry.name ?? ""}\n${entry.cwd}`)) items.push({ entry, time: 0 });
	}
	return items.sort((a, b) => b.time - a.time).map(({ time: _, ...item }) => item);
}

export function listLine(item: ListItem, ids: Iterable<string>, model?: string): string {
	const line = entryLine(item.entry, ids, model);
	const cut = (t: string) => { const f = flatten(t); return f.length > 120 ? `${f.slice(0, 120)}…` : f; };
	let detail: { time: number; excerpt: string } | undefined = item.match;
	if (!detail) {
		const p = parse(item.entry.sessionFile), answer = item.entry.state === "idle" ? p.answer : undefined;
		if (answer) detail = { time: answer.time, excerpt: cut(answer.text) };
		else {
			const req = p.texts.findLast(t => t.request), act = latestActivity(item.entry.sessionFile);
			detail = act?.time !== undefined && !(req && req.time > act.time)
				? { time: act.time, excerpt: cut(act.text) }
				: req && { time: req.time, excerpt: `input: ${cut(bodyOf(req.text))}` };
		}
	}
	return detail ? `${line}\n  ${localTime(detail.time)}  ${detail.excerpt}` : line;
}

function scan(lines: string[], started: boolean): { input?: string; activity?: { text: string; time: number } } {
	let input: string | undefined, activity: { text: string; time: number } | undefined;
	for (const line of lines) {
		let e: Record<string, any>; try { e = JSON.parse(line); } catch { continue; }
		if (input === undefined && e.type === "custom_message" && e.customType === MESSAGE_TYPE && typeof e.content === "string") input = bodyOf(e.content);
		if ((started || input !== undefined) && e.type === "message" && e.message?.role === "assistant" && Array.isArray(e.message.content)) {
			for (let i = e.message.content.length - 1; i >= 0; i--) {
				const b = e.message.content[i];
				const text = b.type === "toolCall"
					? `${b.name}(${Object.entries(b.arguments ?? {}).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(", ")})`
					: b.type === "text" && typeof b.text === "string" && b.text.trim() ? b.text.trim().split("\n").at(-1) : undefined;
				if (text !== undefined) { activity = { text, time: Date.parse(e.timestamp ?? "") || 0 }; break; }
			}
		}
	}
	return { input, activity };
}

export function latestActivity(sessionFile: string | undefined): { text: string; time?: number } | undefined {
	if (!sessionFile) return undefined;
	let size: number;
	try { size = statSync(sessionFile).size; } catch { return undefined; }
	if (size > 2 * CHUNK_BYTES) {
		const fd = openSync(sessionFile, "r");
		const linesAt = (start: number) => {
			const buf = Buffer.allocUnsafe(CHUNK_BYTES), view = buf.subarray(0, readSync(fd, buf, 0, CHUNK_BYTES, start));
			return view.subarray(start === 0 ? 0 : view.indexOf(10) + 1).toString("utf8").split("\n");
		};
		try {
			const tail = linesAt(size - CHUNK_BYTES);
			const act = scan(tail, false).activity ?? (scan(linesAt(0), false).input !== undefined ? scan(tail, true).activity : undefined);
			if (act) return { text: flatten(act.text), time: act.time };
		} finally { closeSync(fd); }
	}
	const lines = readFileSync(sessionFile, "utf8").split("\n");
	const { input, activity: afterInput } = scan(lines, false);
	const act = afterInput ?? (input === undefined ? scan(lines, true).activity : undefined);
	return act ? { text: flatten(act.text), time: act.time } : input === undefined ? undefined : { text: flatten(input) };
}
