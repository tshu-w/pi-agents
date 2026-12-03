import { checkModel, type CheckResult, type Model, type MutantResult, type Transition } from "./bfs.ts";

// Covers:
// - src/agents/scheduler.ts: TreeScheduler.{acquireQueued, release, suspend, resume, drain, dropRunning}
// - src/agents/agents.ts: Agents.{runTurn, finish, wait, whileSuspended, state}

type AgentId = "A" | "B" | "C";
type TurnPhase = "idle" | "queued" | "queued_rejected" | "got_slot" | "loading" | "active";
type WaitPhase = "none" | "waiting" | "resuming_waiting" | "resuming_queued" | "resuming_rejected" | "resuming_got_slot" | "returned";

interface Suspended {
	count: number;
	resuming: boolean;
}

interface State {
	maxConcurrent: number;
	agents: AgentId[];
	running: AgentId[];
	waiters: AgentId[];
	resumeWaiters: Array<{ id: AgentId; waitIdx: 0 | 1 }>;
	suspended: Partial<Record<AgentId, Suspended>>;
	turn: Record<AgentId, TurnPhase>;
	aborted: Record<AgentId, boolean>;
	waitingCount: Record<AgentId, number>;
	// Agent A can invoke up to 2 parallel wait/whileSuspended tool calls in one turn
	aWaits: [WaitPhase, WaitPhase];
	done: Record<AgentId, boolean>;
}

function clone(s: State): State {
	return {
		maxConcurrent: s.maxConcurrent,
		agents: s.agents,
		running: [...s.running],
		waiters: [...s.waiters],
		resumeWaiters: s.resumeWaiters.map((w) => ({ ...w })),
		suspended: Object.fromEntries(
			Object.entries(s.suspended).map(([k, v]) => [k, { ...v! }]),
		) as Partial<Record<AgentId, Suspended>>,
		turn: { ...s.turn },
		aborted: { ...s.aborted },
		waitingCount: { ...s.waitingCount },
		aWaits: [...s.aWaits] as [WaitPhase, WaitPhase],
		done: { ...s.done },
	};
}

function addRunning(s: State, id: AgentId): void {
	if (!s.running.includes(id)) {
		s.running.push(id);
		s.running.sort();
	}
}

function dropRunning(s: State, id: AgentId): boolean {
	const idx = s.running.indexOf(id);
	if (idx === -1) return false;
	s.running.splice(idx, 1);
	return true;
}

// Mirrors TreeScheduler.drain (src/agents/scheduler.ts:132-162)
function drain(s: State, bugSkipCap = false): void {
	while (bugSkipCap || s.running.length < s.maxConcurrent) {
		if (s.resumeWaiters.length > 0) {
			const w = s.resumeWaiters.shift()!;
			if (s.aborted[w.id]) {
				s.aWaits[w.waitIdx] = "resuming_rejected";
				continue;
			}
			addRunning(s, w.id);
			s.aWaits[w.waitIdx] = "resuming_got_slot";
			continue;
		}
		if (s.waiters.length > 0) {
			const id = s.waiters.shift()!;
			if (s.aborted[id]) {
				s.turn[id] = "queued_rejected";
				continue;
			}
			addRunning(s, id);
			s.turn[id] = "got_slot";
			continue;
		}
		break;
	}
}

// Mirrors TreeScheduler.suspend (src/agents/scheduler.ts:55-68)
function suspend(s: State, id: AgentId): boolean {
	const existing = s.suspended[id];
	if (existing) {
		existing.count += 1;
		return true;
	}
	if (!dropRunning(s, id)) return false;
	s.suspended[id] = { count: 1, resuming: false };
	drain(s);
	return true;
}

// Mirrors TreeScheduler.release (src/agents/scheduler.ts:45-53)
function release(s: State, id: AgentId): void {
	dropRunning(s, id);
	delete s.suspended[id];
	s.waiters = s.waiters.filter((w) => w !== id);
	const remaining: Array<{ id: AgentId; waitIdx: 0 | 1 }> = [];
	for (const w of s.resumeWaiters) {
		if (w.id === id) s.aWaits[w.waitIdx] = "resuming_rejected";
		else remaining.push(w);
	}
	s.resumeWaiters = remaining;
	drain(s);
}

function isActivelyExecuting(s: State, id: AgentId): boolean {
	if (s.turn[id] !== "active" || s.aborted[id]) return false;
	if (id !== "A") return true;
	return s.aWaits.every((w) => w === "none" || w === "returned");
}

function buildSchedulerModel(opts: {
	name: string;
	agents: AgentId[];
	maxConcurrent: number;
	allowParallelWaits: boolean;
	allowAbort: boolean;
	bugSkipCap?: boolean;
	bugNoDropOnReSuspend?: boolean;
	bugNoReleaseOnLoadAbort?: boolean;
}): Model<State> {
	return {
		name: opts.name,
		initial: () => [
			{
				maxConcurrent: opts.maxConcurrent,
				agents: opts.agents,
				running: [],
				waiters: [],
				resumeWaiters: [],
				suspended: {},
				turn: { A: "idle", B: "idle", C: "idle" },
				aborted: { A: false, B: false, C: false },
				waitingCount: { A: 0, B: 0, C: 0 },
				aWaits: ["none", "none"],
				done: { A: false, B: false, C: false },
			},
		],
		key: (s) => JSON.stringify(s),
		isTerminal: (s) => s.agents.every((id) => s.turn[id] === "idle" && s.done[id]),
		transitions: (s) => {
			const out: Transition<State>[] = [];

			// 1. pump -> runTurn -> acquireQueued
			for (const id of s.agents) {
				if (s.turn[id] === "idle" && !s.done[id]) {
					const n = clone(s);
					n.turn[id] = "queued";
					n.waiters.push(id);
					drain(n, opts.bugSkipCap);
					out.push({ action: `${id}:startTurn`, next: n });
				}
			}

			// 2. Microtask after acquireQueued rejects -> catch/finally (turn.slot === false)
			for (const id of s.agents) {
				if (s.turn[id] === "queued_rejected") {
					const n = clone(s);
					n.turn[id] = "idle";
					n.aborted[id] = false;
					n.done[id] = true;
					out.push({ action: `${id}:acquireRejected.finish`, next: n });
				}
			}

			// 3. Microtask after acquireQueued resolves: turn.slot = true; await this.load(agent)
			for (const id of s.agents) {
				if (s.turn[id] === "got_slot") {
					const n = clone(s);
					n.turn[id] = "loading";
					out.push({ action: `${id}:turn.slot=true (await load)`, next: n });
				}
			}

			// 4. Microtask after this.load(agent) returns: turn.abort.signal.throwIfAborted()
			for (const id of s.agents) {
				if (s.turn[id] === "loading") {
					const n = clone(s);
					if (n.aborted[id]) {
						// throwIfAborted() -> finally { finish() -> if (turn.slot) release() }
						if (!opts.bugNoReleaseOnLoadAbort) release(n, id);
						n.turn[id] = "idle";
						n.aborted[id] = false;
						n.done[id] = true;
						out.push({ action: `${id}:loadResolved.aborted (finish)`, next: n });
					} else {
						n.turn[id] = "active";
						out.push({ action: `${id}:loadResolved (active)`, next: n });
					}
				}
			}

			// 5. Agent A enters wait/whileSuspended (up to 2 parallel calls)
			if (s.turn.A === "active" && !s.aborted.A) {
				const maxWaits = opts.allowParallelWaits ? 2 : 1;
				for (let wi = 0; wi < maxWaits; wi++) {
					if (s.aWaits[wi] === "none") {
						if (wi === 1 && s.aWaits[0] === "none") continue;
						const n = clone(s);
						if (suspend(n, "A")) {
							n.waitingCount.A += 1;
							n.aWaits[wi] = "waiting";
							out.push({ action: `A:wait[${wi}].suspend`, next: n });
						}
					}
				}
			}

			// 6. wait[wi] exits -> finally { markWaiting(-1); resume(...) }
			for (const wi of [0, 1] as const) {
				if (s.aWaits[wi] === "waiting") {
					const n = clone(s);
					n.waitingCount.A -= 1;
					const st = n.suspended.A;
					if (!st) {
						n.aWaits[wi] = "returned";
					} else {
						st.count -= 1;
						if (st.count > 0) {
							n.aWaits[wi] = "returned";
						} else if (st.resuming) {
							n.aWaits[wi] = n.aborted.A ? "returned" : "resuming_waiting";
						} else if (n.aborted.A) {
							if (!n.aWaits.some((w, idx) => idx !== wi && w === "resuming_waiting")) delete n.suspended.A;
							n.aWaits[wi] = "returned";
						} else {
							st.resuming = true;
							n.aWaits[wi] = "resuming_queued";
							n.resumeWaiters.push({ id: "A", waitIdx: wi });
							drain(n, opts.bugSkipCap);
						}
					}
					out.push({ action: `A:wait[${wi}].resume`, next: n });
				}

				// 6b. Microtask catch continuation after resume's acquireQueued rejects (src/agents/scheduler.ts:104-120)
				if (s.aWaits[wi] === "resuming_rejected") {
					const n = clone(s);
					const st = n.suspended.A;
					if (st) {
						st.resuming = false;
						if (n.aborted.A && st.count === 0 && !n.aWaits.some((w, idx) => idx !== wi && w === "resuming_waiting")) delete n.suspended.A;
					}
					n.aWaits[wi] = "returned";
					out.push({ action: `A:wait[${wi}].resumeRejected`, next: n });
				}

				// 6c. Microtask try continuation after resume's acquireQueued resolves (src/agents/scheduler.ts:121-140)
				if (s.aWaits[wi] === "resuming_got_slot") {
					const n = clone(s);
					const st = n.suspended.A;
					if (!st) {
						dropRunning(n, "A");
						drain(n, opts.bugSkipCap);
					} else if (st.count === 0) {
						delete n.suspended.A;
					} else {
						if (!opts.bugNoDropOnReSuspend) dropRunning(n, "A");
						st.resuming = false;
						drain(n, opts.bugSkipCap);
					}
					n.aWaits[wi] = "returned";
					out.push({ action: `A:wait[${wi}].resumeResolved`, next: n });
				}

				// 6d. Microtask continuation after awaiting state.resuming settles (src/agents/scheduler.ts:86-99)
				if (s.aWaits[wi] === "resuming_waiting" && (!s.suspended.A || !s.suspended.A.resuming)) {
					const n = clone(s);
					const st = n.suspended.A;
					if (!st || st.count > 0) {
						n.aWaits[wi] = "returned";
					} else if (n.aborted.A) {
						if (!n.aWaits.some((w, idx) => idx !== wi && w === "resuming_waiting")) delete n.suspended.A;
						n.aWaits[wi] = "returned";
					} else {
						st.resuming = true;
						n.aWaits[wi] = "resuming_queued";
						n.resumeWaiters.push({ id: "A", waitIdx: wi });
						drain(n, opts.bugSkipCap);
					}
					out.push({ action: `A:wait[${wi}].resumeRetry`, next: n });
				}
			}

			// 7. Abort Agent A's turn at any in-flight phase (queued, got_slot, loading, active)
			if (opts.allowAbort && !s.aborted.A && s.turn.A !== "idle" && s.turn.A !== "queued_rejected") {
				const n = clone(s);
				n.aborted.A = true;
				if (n.turn.A === "queued") {
					// waiter.onAbort fires synchronously: removes from queue, rejects promise, drains
					n.waiters = n.waiters.filter((w) => w !== "A");
					n.turn.A = "queued_rejected";
					drain(n, opts.bugSkipCap);
					out.push({ action: "A:abort(while_queued)", next: n });
				} else if (n.turn.A === "got_slot" || n.turn.A === "loading") {
					// Slot already granted; runTurn will observe turn.abort.signal after await load()
					out.push({ action: `A:abort(while_${n.turn.A})`, next: n });
				} else {
					// Active turn aborted: onAbort fires synchronously for any resuming_queued waiter
					for (const wi of [0, 1] as const) {
						if (n.aWaits[wi] === "resuming_queued") {
							n.resumeWaiters = n.resumeWaiters.filter((w) => !(w.id === "A" && w.waitIdx === wi));
							n.aWaits[wi] = "resuming_rejected";
						}
					}
					drain(n, opts.bugSkipCap);
					out.push({ action: "A:abort(while_active)", next: n });
				}
			}

			// 8. finish -> release (once actively executing, or aborted with all waits unwound)
			for (const id of s.agents) {
				const canFinish =
					isActivelyExecuting(s, id) ||
					(s.turn[id] === "active" && s.aborted[id] && (id !== "A" || s.aWaits.every((w) => w === "none" || w === "returned")));
				if (canFinish) {
					const n = clone(s);
					release(n, id);
					n.turn[id] = "idle";
					n.aborted[id] = false;
					n.done[id] = true;
					if (id === "A") n.aWaits = ["none", "none"];
					out.push({ action: `${id}:finish(release)`, next: n });
				}
			}

			return out;
		},
		invariants: [
			{
				name: "SchedulerSlotBound",
				description: "TreeScheduler.runningByRoot.size never exceeds maxConcurrent",
				check: (s) => s.running.length <= s.maxConcurrent,
			},
			{
				name: "ActualConcurrencyBound",
				description: "Actively executing agents never exceed maxConcurrent",
				check: (s) => s.agents.filter((id) => isActivelyExecuting(s, id)).length <= s.maxConcurrent,
			},
			{
				name: "ActiveAgentHoldsSlot",
				description: "Every actively executing agent holds a slot in runningByRoot",
				check: (s) => s.agents.every((id) => !isActivelyExecuting(s, id) || s.running.includes(id)),
			},
			{
				name: "SuspendedNotRunning",
				description: "A suspended agent (count > 0) does not retain a slot after resume settles",
				check: (s) => {
					const st = s.suspended.A;
					const anyGotSlot = s.aWaits.some((w) => w === "resuming_got_slot");
					if (st && st.count > 0 && !anyGotSlot) return !s.running.includes("A");
					return true;
				},
			},
			{
				name: "NoSlotLeakWhenIdle",
				description: "When all agents are idle, scheduler maps are empty",
				check: (s) => {
					if (!s.agents.every((id) => s.turn[id] === "idle")) return true;
					return s.running.length === 0 && Object.keys(s.suspended).length === 0 && s.waiters.length === 0 && s.resumeWaiters.length === 0;
				},
			},
		],
	};
}

export function runSchedulerChecks(): { real: CheckResult<State>[]; mutants: MutantResult<State>[] } {
	const real = [
		checkModel(buildSchedulerModel({ name: "scheduler: 2 agents, max=1, parallelWaits+abort", agents: ["A", "B"], maxConcurrent: 1, allowParallelWaits: true, allowAbort: true })),
		checkModel(buildSchedulerModel({ name: "scheduler: 3 agents, max=2, parallelWaits+abort", agents: ["A", "B", "C"], maxConcurrent: 2, allowParallelWaits: true, allowAbort: true })),
	];
	const mutants: MutantResult<State>[] = [
		{
			expected: "SchedulerSlotBound",
			result: checkModel(buildSchedulerModel({ name: "mutant(scheduler): skipCap", agents: ["A", "B"], maxConcurrent: 1, allowParallelWaits: false, allowAbort: false, bugSkipCap: true })),
		},
		{
			expected: "SuspendedNotRunning",
			result: checkModel(buildSchedulerModel({ name: "mutant(scheduler): noDropOnReSuspend", agents: ["A", "B"], maxConcurrent: 1, allowParallelWaits: true, allowAbort: false, bugNoDropOnReSuspend: true })),
		},
		{
			expected: "NoSlotLeakWhenIdle",
			result: checkModel(buildSchedulerModel({ name: "mutant(scheduler): noReleaseOnLoadAbort", agents: ["A", "B"], maxConcurrent: 1, allowParallelWaits: false, allowAbort: true, bugNoReleaseOnLoadAbort: true })),
		},
	];
	return { real, mutants };
}
