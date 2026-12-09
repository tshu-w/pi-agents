import type { Notice, NotifiedResult } from "./registry.ts";

// Pi does not report steers queued by extensions, so a wait checks the queue this often.
const STEER_POLL_MS = 250;

export type WaitEnd = "ended" | "timedOut" | "interrupted" | "nothing";

/** `what`: what was awaited, such as Agents; `still`: those still running. */
export function waitText(end: WaitEnd, what: string, still: string): string {
	if (end === "nothing") return "Nothing to wait for.";
	if (end === "ended") return `All awaited ${what} have ended.`;
	return `${end === "timedOut" ? "Wait timed out." : "Wait interrupted by a new message."} ${still}`;
}

export interface Deferred {
	promise: Promise<void>;
	resolve(): void;
}

export function deferred(): Deferred {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => { resolve = done; });
	return { promise, resolve };
}

async function waitForChange(change: Promise<void>, ms: number, signal?: AbortSignal): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;
	try {
		await Promise.race([
			change,
			new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); }),
			new Promise<void>((resolve) => {
				onAbort = resolve;
				signal?.addEventListener("abort", onAbort, { once: true });
			}),
		]);
	} finally {
		clearTimeout(timer);
		if (onAbort) signal?.removeEventListener("abort", onAbort);
	}
}

export async function settlesBy(work: Promise<unknown>, deadline: number): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const settled = work.then(() => true);
		settled.catch(() => {});
		return await Promise.race([
			settled,
			new Promise<boolean>((resolve) => { timer = setTimeout(resolve, Math.max(0, deadline - Date.now()), false); }),
		]);
	} finally {
		clearTimeout(timer);
	}
}

interface HeldNotice {
	text: string;
	result: NotifiedResult;
	images?: NonNullable<Notice["images"]>;
	delivered?: boolean;
	settle?: () => void;
}

export interface Held {
	ids: Set<string>;
	notices: HeldNotice[];
}

export function hold(waits: Held[], id: string, notice: HeldNotice): boolean {
	const holding = waits.filter(({ ids }) => ids.has(id));
	for (const wait of holding) wait.notices.push(notice);
	return holding.length > 0;
}

function release(wait: Held): { text: string; notice: Notice; notices: HeldNotice[] } | undefined {
	const notices = wait.notices.filter(({ delivered }) => !delivered);
	if (notices.length === 0) return undefined;
	const images = notices.flatMap((notice) => notice.images ?? []);
	return {
		text: notices.map(({ text }) => text).join("\n\n"),
		notice: { results: notices.map(({ result }) => result), ...(images.length ? { images } : {}) },
		notices,
	};
}

export interface Waitable {
	waits: Held[];
	change(): Promise<void>;
	closing(): boolean;
	notify(text: string, notice: Notice): boolean | void;
}

export async function waitFor<T>(
	waitable: Waitable,
	ids: string[],
	pending: () => T[],
	timeoutSeconds: number,
	signal?: AbortSignal,
	steered?: () => boolean,
): Promise<{ end: Exclude<WaitEnd, "nothing">; pending: T[] }> {
	const held: Held = { ids: new Set(ids), notices: [] };
	waitable.waits.push(held);
	try {
		let interrupted = false;
		const deadline = Date.now() + timeoutSeconds * 1000;
		while (pending().length > 0) {
			const remaining = deadline - Date.now();
			if (remaining <= 0) break;
			if (steered?.()) {
				interrupted = true;
				break;
			}
			signal?.throwIfAborted();
			await waitForChange(waitable.change(), steered ? Math.min(remaining, STEER_POLL_MS) : remaining, signal);
		}
		signal?.throwIfAborted();
		const still = pending();
		return { end: still.length === 0 ? "ended" : interrupted ? "interrupted" : "timedOut", pending: still };
	} finally {
		waitable.waits.splice(waitable.waits.indexOf(held), 1);
		const released = waitable.closing() ? undefined : release(held);
		if (released && waitable.notify(released.text, released.notice) !== false) {
			for (const notice of released.notices) notice.delivered = true;
			for (const notice of released.notices) notice.settle?.();
		}
	}
}
