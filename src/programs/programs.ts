import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CANCELLED_BY_OWNER, CANCELLED_BY_USER, OFFLINE_RESULT, shortId, trackTreeWork, type Notice } from "../agents/registry.ts";
import { deferred, hold, settlesBy, throwSettled, waitFor, type Deferred, type Held, type WaitEnd } from "../agents/wait.ts";
import { boundText } from "../output.ts";
import { CLEANUP_TIMEOUT_MS, PROGRAM_TOOL_NAME, type ProgramFiles, type ProgramOutcome, type ProgramRunResult } from "./execute.ts";

const PROGRAM_ENTRY = "pi-agents-program";
export const CLEANUP_ERROR = "Cleanup error: some of the Program's work did not stop within the timeout and may still be running.";
export const PROGRAM_RESULT_TAG = "program-result";
export const SCRIPT_HEADER = /^Script (?:completed|failed)\n(?:Wall time ([\d.]+) seconds\n)?Output:\n/;

type Item = ProgramRunResult["result"]["content"][number];
export type ProgramState = "running" | ProgramOutcome;
export interface ProgramRecord { id: string; state: ProgramState; startedAt: number; content?: Item[]; isError?: boolean; files?: ProgramFiles; calls?: unknown[]; offline?: boolean; undelivered?: boolean; }
export interface ProgramView { record: ProgramRecord; code?: string; result?: ProgramRunResult["result"]; }
interface Running { record: ProgramRecord; code?: string; result?: ProgramRunResult["result"]; controller?: AbortController; done?: Promise<void>; release?: () => void; abandoned?: boolean; silent?: boolean; aborted?: boolean; }
export interface ProgramWaitOutcome { end: WaitEnd; running: ProgramRecord[]; }

const ended = (r: ProgramRecord) => r.state !== "running";
const textOf = (content: Item[] | undefined) => {
	const [h = "", ...rest] = (content ?? []).flatMap(i => i.type === "text" ? [i.text] : []);
	return h.endsWith("\n") ? h + rest.join("\n") : [h, ...rest].join("\n");
};

export const programListLine = (r: ProgramRecord, ids: string[]) => `${shortId(r.id, ids)}  ${r.state}`;

export class Programs {
	private programs = new Map<string, Running>();
	private change: Deferred = deferred();
	private closing = false;
	private viewers = new Set<() => void>();
	private held: Held[] = [];
	private rootId: string;
	private hooks: { appendEntry(t: string, d: unknown): void; notify(t: string, n: Notice): void; write(t: string, n: Notice): void; changed(): void };

	constructor(rootId: string, hooks: { appendEntry(t: string, d: unknown): void; notify(t: string, n: Notice): void; write(t: string, n: Notice): void; changed(): void }) {
		this.rootId = rootId; this.hooks = hooks;
	}

	restore(ctx: ExtensionContext): void {
		const codes = new Map<string, string>(), programCodes = new Map<string, string>();
		for (const e of ctx.sessionManager.getEntries()) {
			if (e.type === "message" && e.message.role === "assistant") {
				for (const p of e.message.content) {
					const code = p.type === "toolCall" && p.name === PROGRAM_TOOL_NAME ? (p.arguments as { code?: unknown }).code : undefined;
					if (typeof code === "string") codes.set((p as { id: string }).id, code);
				}
			} else if (e.type === "message" && e.message.role === "toolResult" && e.message.toolName === PROGRAM_TOOL_NAME) {
				const id = (e.message.details as { id?: unknown } | undefined)?.id, code = codes.get(e.message.toolCallId);
				if (typeof id === "string" && code !== undefined) programCodes.set(id, code);
			}
			if (e.type === "custom" && e.customType === PROGRAM_ENTRY) {
				const record = e.data as ProgramRecord;
				this.programs.set(record.id, { record });
			}
		}
		for (const p of this.programs.values()) {
			p.code = programCodes.get(p.record.id);
			if (ended(p.record)) continue;
			p.record.state = "failed";
			p.record.content = [{ type: "text", text: `Script failed\nOutput:\nScript error:\n${OFFLINE_RESULT}` }];
			p.record.isError = true; p.record.offline = true;
		}
		const records = this.list().filter(r => r.offline || r.undelivered).reverse();
		if (!records.length) return;
		const notices = records.map(r => r.undelivered ? this.notice(r) : {
			text: `<${PROGRAM_RESULT_TAG} id="${this.label(r)}" status="failed">\n${OFFLINE_RESULT}\n</${PROGRAM_RESULT_TAG}>`,
			result: { id: this.label(r), status: "failed", body: OFFLINE_RESULT }, images: [],
		});
		const images = notices.flatMap(n => n.images);
		this.hooks.write(notices.map(n => n.text).join("\n\n"), { results: notices.map(n => n.result), ...(images.length && { images }) });
		for (const r of records) { delete r.offline; delete r.undelivered; this.persist(r); }
	}

	start(code: string, run: (id: string, signal: AbortSignal, abort: () => void, update: (r: unknown) => void) => Promise<ProgramRunResult>): ProgramRecord {
		const id = randomUUID(), controller = new AbortController();
		return this.add(id, code, Date.now(), controller, u => run(id, controller.signal, () => controller.abort(new Error(CANCELLED_BY_USER)), u));
	}

	add(id: string, code: string, startedAt: number, controller: AbortController, run: (update: (r: unknown) => void) => Promise<ProgramRunResult>): ProgramRecord {
		const record: ProgramRecord = { id, state: "running", startedAt }, program: Running = { record, code, controller };
		this.programs.set(id, program);
		const release = program.release = trackTreeWork(this.rootId);
		this.persist(record); this.hooks.changed();
		program.done = run(res => { if (!ended(record)) { program.result = res as Running["result"]; this.viewed(); } }).then(
			({ outcome, result, files, abandoned, aborted }) => {
				if (abandoned) program.abandoned = true;
				if (!ended(record)) program.result = result;
				this.end(program, outcome, result.content, result.isError === true, files, aborted);
			},
			(e: unknown) => this.end(program, "failed", [{ type: "text", text: `Script failed\nOutput:\nScript error:\n${e instanceof Error ? e.message : String(e)}` }], true),
		).finally(release);
		return record;
	}

	target(id: string): Running {
		const exact = this.programs.get(id);
		if (exact) return exact;
		const matches = [...this.programs.values()].filter(({ record }) => record.id.startsWith(id));
		if (!matches.length) throw new Error(`No Program matches "${id}". Use \`list\` to find Programs.`);
		if (matches.length > 1) throw new Error(`"${id}" matches several Programs: ${matches.map(({ record }) => this.label(record)).join(", ")}. Retry with a longer ID prefix.`);
		return matches[0]!;
	}

	ids = () => [...this.programs.keys()];
	label = (r: ProgramRecord) => shortId(r.id, this.ids());
	list = () => [...this.programs.values()].map(p => p.record).sort((a, b) => b.startedAt - a.startedAt);
	select = (ids: string[] | undefined) => [...new Set(ids?.map(id => this.target(id)) ?? this.programs.values())];
	running = (programs: Running[]) => programs.some(({ record }) => !ended(record));
	onView = (fn: () => void) => (this.viewers.add(fn), () => this.viewers.delete(fn));

	view(id: string): ProgramView | undefined {
		const p = this.programs.get(id);
		if (!p) return undefined;
		const { record, code } = p;
		return { record, code, result: p.result ?? (record.content && { content: record.content, details: record.calls && { calls: record.calls }, isError: record.isError } as ProgramView["result"]) };
	}

	async stop(program: Running, reason = CANCELLED_BY_OWNER): Promise<boolean> {
		if (ended(program.record)) return false;
		if (!this.closing) program.silent = true;
		program.controller?.abort(new Error(reason));
		if (!await settlesBy(program.done!, Date.now() + CLEANUP_TIMEOUT_MS)) {
			program.abandoned = true;
			this.end(program, reason === OFFLINE_RESULT ? "failed" : "cancelled", [{ type: "text", text: "Script failed\nOutput:\n" }, { type: "text", text: CLEANUP_ERROR }], true, undefined, true);
			program.release?.();
		}
		if (program.abandoned) throw new Error(`Program ${this.label(program.record)} did not stop within the timeout and may still be running.`);
		return Boolean(program.aborted);
	}

	async wait(programs: Running[], timeoutSeconds: number, signal?: AbortSignal, steered?: () => boolean): Promise<ProgramWaitOutcome> {
		const unique = programs.filter(({ record }) => !ended(record));
		if (!unique.length) return { end: "nothing", running: [] };
		const { end, pending } = await waitFor(
			{ waits: this.held, change: () => this.change.promise, closing: () => this.closing, notify: (t, n) => this.hooks.notify(t, n) },
			unique.map(({ record }) => record.id), () => unique.filter(({ record }) => !ended(record)).map(({ record }) => record), timeoutSeconds, signal, steered,
		);
		return { end, running: pending };
	}

	async shutdown(): Promise<void> {
		this.closing = true;
		throwSettled(await Promise.allSettled([...this.programs.values()].map(p => this.stop(p, OFFLINE_RESULT))));
	}

	private end(program: Running, outcome: ProgramOutcome, content: Item[], isError: boolean, files?: ProgramFiles, aborted = false): void {
		const { record } = program;
		if (ended(record)) return;
		record.state = outcome; record.content = content; record.isError = isError; program.aborted = aborted;
		const silenced = Boolean(program.silent && program.aborted);
		if (this.closing && !silenced) { if (program.aborted) record.offline = true; else record.undelivered = true; }
		program.result = { content, details: program.result?.details, isError };
		const { calls, fullOutputPath } = (program.result.details ?? {}) as { calls?: unknown[]; fullOutputPath?: string };
		if (calls?.length) record.calls = calls;
		if (files && (files.read.length || files.written.length || files.edited.length)) record.files = files;
		program.controller = undefined;
		this.persist(record);
		if (!silenced && !this.closing) {
			const { text, result, images } = this.notice(record, fullOutputPath);
			const settle = () => { delete record.undelivered; this.persist(record); };
			if (hold(this.held, record.id, { text, result, ...(images.length && { images }), settle })) { record.undelivered = true; this.persist(record); }
			else this.hooks.notify(text, { results: [result], ...(images.length && { images }) });
		}
		const prev = this.change; this.change = deferred(); prev.resolve();
		this.hooks.changed(); this.viewed();
	}

	private viewed = () => { for (const fn of this.viewers) fn(); };
	private persist = (r: ProgramRecord) => this.hooks.appendEntry(PROGRAM_ENTRY, r);

	private notice(record: ProgramRecord, fullOutputPath?: string) {
		const images = (record.content ?? []).filter((i): i is Extract<Item, { type: "image" }> => i.type === "image");
		const { kept, notice, details } = boundText(textOf(record.content), "pi-agents-program-notification"), id = this.label(record), h = SCRIPT_HEADER.exec(kept);
		return {
			text: `<${PROGRAM_RESULT_TAG} id="${id}" status="${record.state}">\n${kept}\n</${PROGRAM_RESULT_TAG}>${notice ? `\n\n${notice}` : ""}`,
			result: { id, status: record.state, ...(h?.[1] !== undefined && { seconds: Number(h[1]) }), body: kept.slice(h?.[0].length ?? 0), ...(notice && { notice }), ...(fullOutputPath && { fullOutputPath }), ...details },
			images,
		};
	}
}

export function addProgramFiles(
	entries: Array<{ id: string; type: string; customType?: string; data?: unknown; firstKeptEntryId?: string }>,
	firstKeptEntryId: string,
	fileOps: { read: Set<string>; written: Set<string>; edited: Set<string> },
): void {
	const end = entries.findIndex(e => e.id === firstKeptEntryId);
	const prev = entries.findLast(e => e.type === "compaction");
	const start = prev ? Math.max(0, entries.findIndex(e => e.id === prev.firstKeptEntryId)) : 0;
	for (const e of entries.slice(start, end < 0 ? undefined : end)) {
		if (e.type !== "custom" || e.customType !== PROGRAM_ENTRY) continue;
		const f = (e.data as ProgramRecord).files;
		for (const p of f?.read ?? []) fileOps.read.add(p);
		for (const p of f?.written ?? []) fileOps.written.add(p);
		for (const p of f?.edited ?? []) fileOps.edited.add(p);
	}
}
