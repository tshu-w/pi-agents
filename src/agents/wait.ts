import type { Notice, NotifiedResult } from "./registry.ts";

export type WaitEnd = "ended" | "timedOut" | "interrupted" | "nothing";
export interface Deferred { promise: Promise<void>; resolve(): void; }
export interface HeldNotice { text: string; result: NotifiedResult; images?: NonNullable<Notice["images"]>; delivered?: boolean; settle?: () => void; }
export interface Held { ids: Set<string>; notices: HeldNotice[]; }
export interface Waitable { waits: Held[]; change(): Promise<void>; closing(): boolean; notify(text: string, notice: Notice): boolean | void; }

export const waitText = (end: WaitEnd, what: string, still: string): string =>
	end === "nothing" ? "Nothing to wait for."
	: end === "ended" ? `All awaited ${what} have ended.`
	: `${end === "timedOut" ? "Wait timed out." : "Wait interrupted by a new message."} ${still}`;

export function deferred(): Deferred {
	let resolve!: () => void;
	const promise = new Promise<void>(done => { resolve = done; });
	return { promise, resolve };
}

export function throwSettled(results: PromiseSettledResult<unknown>[]): void {
	const errors = results.flatMap(r => r.status === "rejected" ? [r.reason] : []);
	if (errors.length) throw new Error(errors.map(e => e instanceof Error ? e.message : String(e)).join("\n"));
}

export async function settlesBy(work: Promise<unknown>, deadline: number): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const settled = work.then(() => true);
		settled.catch(() => {});
		return await Promise.race([settled, new Promise<boolean>(r => { timer = setTimeout(r, Math.max(0, deadline - Date.now()), false); })]);
	} finally { clearTimeout(timer); }
}

export function hold(waits: Held[], id: string, notice: HeldNotice): boolean {
	let held = false;
	for (const w of waits) if (w.ids.has(id)) { w.notices.push(notice); held = true; }
	return held;
}

export async function waitFor<T>(
	waitable: Waitable, ids: string[], pending: () => T[], timeoutSeconds: number, signal?: AbortSignal, steered?: () => boolean,
): Promise<{ end: Exclude<WaitEnd, "nothing">; pending: T[] }> {
	const held: Held = { ids: new Set(ids), notices: [] };
	waitable.waits.push(held);
	try {
		let interrupted = false;
		const deadline = Date.now() + timeoutSeconds * 1000;
		while (pending().length > 0) {
			const remaining = deadline - Date.now();
			if (remaining <= 0) break;
			if (steered?.()) { interrupted = true; break; }
			signal?.throwIfAborted();
			let timer: ReturnType<typeof setTimeout> | undefined, onAbort: (() => void) | undefined;
			try {
				await Promise.race([
					waitable.change(),
					new Promise<void>(r => { timer = setTimeout(r, steered ? Math.min(remaining, 250) : remaining); }),
					new Promise<void>(r => { onAbort = () => r(); signal?.addEventListener("abort", onAbort, { once: true }); }),
				]);
			} finally { clearTimeout(timer); if (onAbort) signal?.removeEventListener("abort", onAbort); }
		}
		signal?.throwIfAborted();
		const still = pending();
		return { end: still.length === 0 ? "ended" : interrupted ? "interrupted" : "timedOut", pending: still };
	} finally {
		waitable.waits.splice(waitable.waits.indexOf(held), 1);
		const notices = waitable.closing() ? [] : held.notices.filter(n => !n.delivered);
		if (notices.length) {
			const images = notices.flatMap(n => n.images ?? []);
			const notice: Notice = { results: notices.map(n => n.result), ...(images.length && { images }) };
			if (waitable.notify(notices.map(n => n.text).join("\n\n"), notice) !== false) {
				for (const n of notices) n.delivered = true;
				for (const n of notices) n.settle?.();
			}
		}
	}
}
