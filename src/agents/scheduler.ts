import { deferred } from "./wait.ts";

interface SuspendedOwner { count: number; resuming?: Promise<void>; waiters: number; }
interface Waiter { id: string; resolve(): void; reject(e: unknown): void; signal?: AbortSignal; onAbort?: () => void; }
export class TreeScheduler {
	private runningByRoot = new Map<string, Set<string>>();
	private waitersByRoot = new Map<string, Waiter[]>();
	private resumeWaitersByRoot = new Map<string, Waiter[]>();
	private suspendedByRoot = new Map<string, Map<string, SuspendedOwner>>();
	private outstandingByRoot = new Map<string, Set<symbol>>();
	private maximumByRoot = new Map<string, number>();

	hasCapacity(rootId: string, maximum: number): boolean {
		return (this.runningByRoot.get(rootId)?.size ?? 0) < maximum;
	}

	acquireQueued(rootId: string, id: string, maximum: number, signal?: AbortSignal, resume = false): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			if (signal?.aborted) return reject(new DOMException("Capacity wait aborted", "AbortError"));
			this.maximumByRoot.set(rootId, maximum);
			const map = resume ? this.resumeWaitersByRoot : this.waitersByRoot;
			const queue = map.get(rootId) ?? [];
			const w: Waiter = { id, resolve, reject, signal };
			w.onAbort = () => {
				const i = queue.indexOf(w);
				if (i >= 0) queue.splice(i, 1);
				if (!queue.length && map.get(rootId) === queue) map.delete(rootId);
				reject(new DOMException("Capacity wait aborted", "AbortError"));
				this.drain(rootId, maximum);
				this.cleanupRoot(rootId);
			};
			queue.push(w);
			map.set(rootId, queue);
			signal?.addEventListener("abort", w.onAbort, { once: true });
			this.drain(rootId, maximum);
		});
	}

	release(rootId: string, id: string): void {
		this.dropRunning(rootId, id);
		const suspended = this.suspendedByRoot.get(rootId);
		if (suspended?.delete(id) && !suspended.size) this.suspendedByRoot.delete(rootId);
		for (const map of [this.waitersByRoot, this.resumeWaitersByRoot]) {
			const q = map.get(rootId);
			if (!q) continue;
			for (let i = q.length - 1; i >= 0; i--) {
				if (q[i]!.id !== id) continue;
				const [w] = q.splice(i, 1);
				w!.signal?.removeEventListener("abort", w!.onAbort!);
				w!.reject(new DOMException("Capacity wait released", "AbortError"));
			}
			if (!q.length) map.delete(rootId);
		}
		this.drain(rootId, this.maximumByRoot.get(rootId) ?? 0);
		this.cleanupRoot(rootId);
	}

	suspend(rootId: string, id: string): boolean {
		const suspended = this.suspendedByRoot.get(rootId) ?? new Map<string, SuspendedOwner>();
		const existing = suspended.get(id);
		if (existing) { existing.count++; return true; }
		const running = this.runningByRoot.get(rootId);
		if (!running?.delete(id)) return false;
		if (!running.size) this.runningByRoot.delete(rootId);
		suspended.set(id, { count: 1, waiters: 0 });
		this.suspendedByRoot.set(rootId, suspended);
		this.drain(rootId, this.maximumByRoot.get(rootId) ?? 0);
		return true;
	}

	async resume(rootId: string, id: string, maximum: number, signal?: AbortSignal): Promise<void> {
		const suspended = this.suspendedByRoot.get(rootId), state = suspended?.get(id);
		if (!suspended || !state) return;
		const dropSuspended = () => {
			suspended.delete(id);
			if (!suspended.size && this.suspendedByRoot.get(rootId) === suspended) this.suspendedByRoot.delete(rootId);
		};
		state.count--;
		while (suspended.get(id) === state && state.count === 0) {
			if (state.resuming) {
				if (signal?.aborted) return;
				state.waiters++;
				try {
					await new Promise<void>(resolve => {
						const done = () => { signal?.removeEventListener("abort", done); resolve(); };
						signal?.addEventListener("abort", done, { once: true });
						void state.resuming!.then(done);
					});
				} finally { state.waiters--; }
				continue;
			}
			if (signal?.aborted) {
				if (state.waiters === 0) { dropSuspended(); this.cleanupRoot(rootId); }
				return;
			}
			const done = deferred();
			state.resuming = done.promise;
			const clearResuming = () => { if (state.resuming === done.promise) state.resuming = undefined; done.resolve(); };
			try { await this.acquireQueued(rootId, id, maximum, signal, true); }
			catch (error) {
				clearResuming();
				if (suspended.get(id) !== state) return;
				if (signal?.aborted) {
					if (state.count === 0 && state.waiters === 0) { dropSuspended(); this.cleanupRoot(rootId); }
					return;
				}
				throw error;
			}
			if (suspended.get(id) === state && state.count === 0) { dropSuspended(); clearResuming(); return; }
			this.dropRunning(rootId, id);
			clearResuming();
			this.drain(rootId, maximum);
			this.cleanupRoot(rootId);
			return;
		}
	}

	reserveOutstanding(rootId: string, maximum: number): symbol | undefined {
		const outstanding = this.outstandingByRoot.get(rootId) ?? new Set<symbol>();
		if (outstanding.size >= maximum) return undefined;
		const permit = Symbol(rootId);
		outstanding.add(permit);
		this.outstandingByRoot.set(rootId, outstanding);
		return permit;
	}

	outstanding(rootId: string): number { return this.outstandingByRoot.get(rootId)?.size ?? 0; }

	releaseOutstanding(rootId: string, permit: symbol): void {
		const outstanding = this.outstandingByRoot.get(rootId);
		if (!outstanding?.delete(permit)) return;
		if (!outstanding.size) this.outstandingByRoot.delete(rootId);
		this.cleanupRoot(rootId);
	}

	private drain(rootId: string, maximum: number): void {
		const running = this.runningByRoot.get(rootId) ?? new Set<string>();
		while (running.size < maximum) {
			const rq = this.resumeWaitersByRoot.get(rootId), nq = this.waitersByRoot.get(rootId);
			const q = rq?.length ? rq : nq, w = q?.shift();
			if (!w) break;
			if (!q!.length) (q === rq ? this.resumeWaitersByRoot : this.waitersByRoot).delete(rootId);
			w.signal?.removeEventListener("abort", w.onAbort!);
			if (w.signal?.aborted) { w.reject(new DOMException("Capacity wait aborted", "AbortError")); continue; }
			running.add(w.id);
			this.runningByRoot.set(rootId, running);
			w.resolve();
		}
		if (!running.size) this.runningByRoot.delete(rootId);
	}

	private dropRunning(rootId: string, id: string): void {
		const running = this.runningByRoot.get(rootId);
		if (running?.delete(id) && !running.size) this.runningByRoot.delete(rootId);
	}

	private cleanupRoot(rootId: string): void {
		if (!this.runningByRoot.has(rootId) && !this.waitersByRoot.has(rootId) && !this.resumeWaitersByRoot.has(rootId)
			&& !this.suspendedByRoot.has(rootId) && !this.outstandingByRoot.has(rootId)) this.maximumByRoot.delete(rootId);
	}
}
