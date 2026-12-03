import { checkModel, type CheckResult, type Model, type MutantResult, type Transition } from "./bfs.ts";

// Covers:
// - src/agents/agents.ts: Agents.{add, join, enqueue, pump, runTurn, finish, end, notifyLater, abort, stop, wait}
// - src/agents/wait.ts: hold, release, waitFor

type InputId = "i1" | "i2";
type InputState = "none" | "queued" | "running" | "completed" | "aborted";

interface InputRec {
	id: InputId;
	state: InputState;
	silent: boolean;
	inOutbox: boolean;
	createdAfterAbort: boolean;
}

interface NoticeObj {
	id: number;
	inputs: InputId[];
	status: "completed" | "aborted";
	delivered: boolean;
}

interface WaitRec {
	phase: "none" | "waiting" | "done";
	heldNoticeIds: number[];
}

type Microtask =
	| { kind: "notifyLater"; inputs: InputId[]; status: "completed" | "aborted" }
	| { kind: "runTurnFinally" };

interface State {
	inputs: Record<InputId, InputRec>;
	queue: InputId[];
	agentRunning: boolean;
	turn: null | {
		inputs: InputId[];
		withheld: InputId[];
		started: boolean;
		aborted: boolean;
		finished: boolean;
	};
	// Single FIFO microtask queue preserving order between notifyLater and runTurn().finally()
	microtasks: Microtask[];
	notices: NoticeObj[];
	nextNoticeId: number;
	waits: [WaitRec, WaitRec];
	i2Sent: boolean;
	abortCalled: boolean;
	delivered: Array<{ input: InputId; status: "completed" | "aborted" }>;
	notifyFailBudget: number;
}

function clone(s: State): State {
	return {
		inputs: { i1: { ...s.inputs.i1 }, i2: { ...s.inputs.i2 } },
		queue: [...s.queue],
		agentRunning: s.agentRunning,
		turn: s.turn
			? {
					inputs: [...s.turn.inputs],
					withheld: [...s.turn.withheld],
					started: s.turn.started,
					aborted: s.turn.aborted,
					finished: s.turn.finished,
			  }
			: null,
		microtasks: s.microtasks.map((m) =>
			m.kind === "notifyLater" ? { kind: "notifyLater", inputs: [...m.inputs], status: m.status } : { kind: "runTurnFinally" },
		),
		notices: s.notices.map((n) => ({ ...n, inputs: [...n.inputs] })),
		nextNoticeId: s.nextNoticeId,
		waits: [
			{ phase: s.waits[0].phase, heldNoticeIds: [...s.waits[0].heldNoticeIds] },
			{ phase: s.waits[1].phase, heldNoticeIds: [...s.waits[1].heldNoticeIds] },
		],
		i2Sent: s.i2Sent,
		abortCalled: s.abortCalled,
		delivered: s.delivered.map((d) => ({ ...d })),
		notifyFailBudget: s.notifyFailBudget,
	};
}

function isEnded(st: InputState): boolean {
	return st === "completed" || st === "aborted";
}

function hasPending(s: State): boolean {
	return (["i1", "i2"] as InputId[]).some((id) => s.inputs[id].state === "queued" || s.inputs[id].state === "running");
}

// Mirrors Agents.pump (src/agents/agents.ts:645-657)
function pump(s: State): void {
	if (s.turn || s.agentRunning) return;
	const head = s.queue.shift();
	if (!head) return;
	s.turn = { inputs: [head], withheld: [], started: false, aborted: false, finished: false };
	s.agentRunning = true;
}

function endInputs(s: State, ids: InputId[], outcome: "completed" | "aborted", withholdInto?: InputId[], releaseWithheld: InputId[] = []): void {
	const notices: InputId[] = [];
	for (const id of ids) {
		const rec = s.inputs[id];
		if (rec.state === "none" || isEnded(rec.state)) continue;
		rec.state = outcome;
		if (rec.silent) {
			rec.inOutbox = false;
		} else {
			notices.push(id);
		}
	}
	if (withholdInto) {
		withholdInto.push(...notices);
		return;
	}
	const all = [...notices, ...releaseWithheld];
	const byStatus = new Map<"completed" | "aborted", InputId[]>();
	for (const id of all) {
		const st = s.inputs[id].state as "completed" | "aborted";
		byStatus.set(st, [...(byStatus.get(st) ?? []), id]);
	}
	for (const [status, group] of byStatus.entries()) {
		s.microtasks.push({ kind: "notifyLater", inputs: group, status });
	}
}

function buildWaitSendModel(opts: {
	name: string;
	allowOverlapWaits: boolean;
	allowNotifyFailWhenOtherWaitHolds: boolean;
	abortModes: Array<"silent" | "nonSilent">;
	bugJoinAbortingTurn?: boolean;
	bugMarkDeliveredBeforeNotify?: boolean;
}): Model<State> {
	return {
		name: opts.name,
		initial: () => [
			{
				inputs: {
					i1: { id: "i1", state: "running", silent: false, inOutbox: true, createdAfterAbort: false },
					i2: { id: "i2", state: "none", silent: false, inOutbox: false, createdAfterAbort: false },
				},
				queue: [],
				agentRunning: true,
				turn: { inputs: ["i1"], withheld: [], started: true, aborted: false, finished: false },
				microtasks: [],
				notices: [],
				nextNoticeId: 1,
				waits: [
					{ phase: "none", heldNoticeIds: [] },
					{ phase: "none", heldNoticeIds: [] },
				],
				i2Sent: false,
				abortCalled: false,
				delivered: [],
				notifyFailBudget: opts.allowNotifyFailWhenOtherWaitHolds ? 1 : 0,
			},
		],
		key: (s) => JSON.stringify(s),
		isTerminal: (s) =>
			!s.turn &&
			!s.agentRunning &&
			s.queue.length === 0 &&
			s.microtasks.length === 0 &&
			s.waits.every((w) => w.phase === "none" || w.phase === "done") &&
			!hasPending(s),
		transitions: (s) => {
			const out: Transition<State>[] = [];
			const microtasksDrained = s.microtasks.length === 0;
			const notifyPending = s.microtasks.some((m) => m.kind === "notifyLater");

			// 6. Next FIFO microtask runs (either notifyLater or runTurn().finally())
			// In JS, queued microtasks drain before the next macrotask/external event.
			if (!microtasksDrained) {
				const n = clone(s);
				const mt = n.microtasks.shift()!;
				if (mt.kind === "runTurnFinally") {
					// src/agents/agents.ts:654-656: agent.running = undefined; this.pump(agent);
					n.agentRunning = false;
					pump(n);
					out.push({ action: "microtask:runTurn.finally(pump)", next: n });
				} else {
					const activeWaits = n.waits.filter((w) => w.phase === "waiting");
					if (activeWaits.length > 0) {
						const noticeId = n.nextNoticeId++;
						n.notices.push({ id: noticeId, inputs: mt.inputs, status: mt.status, delivered: false });
						for (const w of activeWaits) w.heldNoticeIds.push(noticeId);
					} else {
						for (const id of mt.inputs) {
							n.delivered.push({ input: id, status: mt.status });
							n.inputs[id].inOutbox = false;
						}
					}
					out.push({ action: `microtask:notifyLater(${mt.inputs.join(",")}:${mt.status})`, next: n });
				}
			}

			// 1. Owner starts wait[wi] while pending (external event: after queued microtasks drain)
			if (microtasksDrained) {
				const maxWaits = opts.allowOverlapWaits ? 2 : 1;
				for (let wi = 0; wi < maxWaits; wi++) {
					if (s.waits[wi].phase === "none" && hasPending(s)) {
						if (wi === 1 && s.waits[0].phase === "none") continue;
						const n = clone(s);
						n.waits[wi].phase = "waiting";
						out.push({ action: `owner:wait[${wi}].start`, next: n });
					}
				}
			}

			// 2. Owner sends i2 (followUp or steer) (external event)
			if (microtasksDrained && !s.i2Sent) {
				for (const delivery of ["followUp", "steer"] as const) {
					const n = clone(s);
					n.i2Sent = true;
					const afterAbort = Boolean(n.turn?.aborted);
					n.inputs.i2 = { id: "i2", state: "queued", silent: false, inOutbox: true, createdAfterAbort: afterAbort };
					// src/agents/agents.ts:627 (commit 75fe85f):
					// if (delivery !== "steer" || !agent.turn || agent.turn.abort.signal.aborted) return this.enqueue(agent, input);
					const canJoin = delivery === "steer" && n.turn !== null && (opts.bugJoinAbortingTurn ? true : !n.turn.aborted);
					if (!canJoin) {
						n.queue.push("i2");
						pump(n);
					} else {
						n.turn!.inputs.push("i2");
						if (n.turn!.started) n.inputs.i2.state = "running";
					}
					out.push({ action: `owner:send(i2, ${delivery})`, next: n });
				}
			}

			// 3. Owner calls abort(A, { silent }) (external event)
			if (microtasksDrained && opts.abortModes.length > 0 && !s.abortCalled && (s.turn || s.queue.length > 0)) {
				for (const mode of opts.abortModes) {
					const silent = mode === "silent";
					const n = clone(s);
					n.abortCalled = true;
					if (silent) {
						for (const id of [...n.queue, ...(n.turn?.inputs ?? [])]) {
							n.inputs[id].silent = true;
							n.inputs[id].inOutbox = false;
						}
					}
					const queued = n.queue.splice(0);
					endInputs(n, queued, "aborted", n.turn?.withheld);
					if (n.turn) n.turn.aborted = true;
					out.push({ action: `owner:abort(A, silent=${silent})`, next: n });
				}
			}

			// 4. Queued turn starts (after microtasks drain)
			if (microtasksDrained && s.turn && !s.turn.started && !s.turn.aborted) {
				const n = clone(s);
				n.turn!.started = true;
				for (const id of n.turn!.inputs) n.inputs[id].state = "running";
				out.push({ action: "agent:runTurn.started", next: n });
			}

			// 5. runTurn enters finally -> finish() (after microtasks drain)
			if (microtasksDrained && s.turn && !s.turn.finished && (s.turn.started || s.turn.aborted)) {
				const n = clone(s);
				const turn = n.turn!;
				turn.finished = true;
				n.turn = null;
				const outcome = turn.aborted ? "aborted" : "completed";
				endInputs(n, turn.inputs, outcome, undefined, turn.withheld);
				// pump(n) here is a no-op because n.agentRunning is still true (src/agents/agents.ts:646,710)
				pump(n);
				n.microtasks.push({ kind: "runTurnFinally" });
				out.push({ action: `agent:finish(${outcome})`, next: n });
			}

			// 7. wait[wi] exits -> finally releases held
			//    - complete exit (woken by this.changed() in finish) can run after notifyLater and before runTurnFinally
			//    - timeout exit (macrotask timer) runs only after queued microtasks drain
			for (let wi = 0; wi < 2; wi++) {
				if (s.waits[wi].phase === "waiting") {
					const mode = !hasPending(s) ? "complete" : "timeout";
					if (mode === "complete" && notifyPending) continue;
					if (mode === "timeout" && !microtasksDrained) continue;
					// 7a. notify() succeeds
					{
						const n = clone(s);
						n.waits[wi].phase = "done";
						const heldIds = n.waits[wi].heldNoticeIds;
						n.waits[wi].heldNoticeIds = [];
						const toRelease = heldIds.map((id) => n.notices.find((x) => x.id === id)!).filter((x) => !x.delivered);
						for (const notice of toRelease) {
							notice.delivered = true;
							for (const id of notice.inputs) {
								n.delivered.push({ input: id, status: notice.status });
								n.inputs[id].inOutbox = false;
							}
						}
						out.push({ action: `owner:wait[${wi}].exit(${mode})`, next: n });
					}
					// 7b. notify() fails transiently while another overlapping wait still holds the same notice(s)
					const other = 1 - wi;
					const undeliveredHere = s.waits[wi].heldNoticeIds.filter((id) => !s.notices.find((x) => x.id === id)!.delivered);
					const otherStillHoldsAll =
						s.waits[other].phase === "waiting" &&
						undeliveredHere.length > 0 &&
						undeliveredHere.every((id) => s.waits[other].heldNoticeIds.includes(id));
					if (s.notifyFailBudget > 0 && otherStillHoldsAll) {
						const n = clone(s);
						n.notifyFailBudget -= 1;
						n.waits[wi].phase = "done";
						const heldIds = n.waits[wi].heldNoticeIds;
						n.waits[wi].heldNoticeIds = [];
						// src/agents/wait.ts:123-126 (commit 75fe85f):
						// Only marks delivered=true when notify() !== false!
						if (opts.bugMarkDeliveredBeforeNotify) {
							for (const id of heldIds) n.notices.find((x) => x.id === id)!.delivered = true;
						}
						out.push({ action: `owner:wait[${wi}].exit(${mode}, notifyFailed)`, next: n });
					}
				}
			}

			return out;
		},
		invariants: [
			{
				name: "NoDuplicateDelivery",
				description: "No input is delivered more than once",
				check: (s) => {
					const seen = new Set<InputId>();
					for (const d of s.delivered) {
						if (seen.has(d.input)) return false;
						seen.add(d.input);
					}
					return true;
				},
			},
			{
				name: "NoLostNonSilentResult",
				description: "At terminal state, every non-silent created input was delivered",
				check: (s) => {
					const terminal =
						!s.turn &&
						!s.agentRunning &&
						s.queue.length === 0 &&
						s.microtasks.length === 0 &&
						s.waits.every((w) => w.phase === "none" || w.phase === "done") &&
						!hasPending(s);
					if (!terminal) return true;
					for (const id of ["i1", "i2"] as InputId[]) {
						const rec = s.inputs[id];
						if (rec.state !== "none" && !rec.silent) {
							if (!s.delivered.some((d) => d.input === id)) return false;
						}
					}
					return true;
				},
			},
			{
				name: "NoSpuriousAbortOfNewSendAfterAbort",
				description: "An input sent AFTER abort() started is not killed as 'aborted' by the dying turn",
				check: (s) => !s.inputs.i2.createdAfterAbort || s.inputs.i2.state !== "aborted",
			},
		],
	};
}

export function runWaitSendChecks(): { real: CheckResult<State>[]; mutants: MutantResult<State>[] } {
	const real = [
		checkModel(buildWaitSendModel({
			name: "wait-send: overlapWaits + send + silent/non-silent abort + transient notifyFail",
			allowOverlapWaits: true,
			allowNotifyFailWhenOtherWaitHolds: true,
			abortModes: ["silent", "nonSilent"],
		})),
	];
	const mutants: MutantResult<State>[] = [
		{
			expected: "NoSpuriousAbortOfNewSendAfterAbort",
			result: checkModel(buildWaitSendModel({
				name: "mutant(wait-send): joinAbortingTurn",
				allowOverlapWaits: false,
				allowNotifyFailWhenOtherWaitHolds: false,
				abortModes: ["silent"],
				bugJoinAbortingTurn: true,
			})),
		},
		{
			expected: "NoLostNonSilentResult",
			result: checkModel(buildWaitSendModel({
				name: "mutant(wait-send): markDeliveredBeforeNotify",
				allowOverlapWaits: true,
				allowNotifyFailWhenOtherWaitHolds: true,
				abortModes: [],
				bugMarkDeliveredBeforeNotify: true,
			})),
		},
	];
	return { real, mutants };
}
