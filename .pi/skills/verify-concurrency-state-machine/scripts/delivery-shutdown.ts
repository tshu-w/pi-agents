import { checkModel, type CheckResult, type Model, type MutantResult, type Transition } from "./bfs.ts";

// Covers:
// - src/agents/agents.ts: Agents.{end, persist, notifyLater, wait, shutdown, restore, reportOffline}
// - src/agents/wait.ts: hold, waitFor
// - src/programs/programs.ts: Programs.{end, stop, wait, shutdown, restore}
// - src/programs/tool.ts: runProgram (executeProgram -> finally cleanup -> return)

type InputState = "queued" | "running" | "completed" | "failed" | "cancelled";

interface AgentDeliveryState {
	// Target 1 (tracked in detail)
	turnActive: boolean;
	turnAborted: boolean;
	sessionOutcome: "none" | "completed" | "failed";
	inputState: InputState;
	inputResult: "" | "real";
	inputOffline: boolean;
	persistedState: InputState;
	persistedResult: "" | "real";
	persistedOffline: boolean;
	inOutbox: boolean;
	notifyMicrotaskPending: boolean;
	// Target 2 (a second pending agent in the same wait([T1, T2]), keeping wait alive after T1 ends)
	t2Pending: boolean;
	t2Aborted: boolean;
	// waitFor state: closing alone never wakes waitFor; wait only holds T1 if T1 was pending at wait.start
	waitPhase: "none" | "waiting" | "woken" | "done";
	waitHoldsT1: boolean;
	heldNotice: null | { status: InputState; body: "" | "real"; delivered: boolean };
	// Shutdown & restart
	closing: boolean;
	shutdownStarted: boolean;
	restarted: boolean;
	deliveries: Array<{ status: InputState; body: string; source: "live" | "wait_release" | "offline_report" }>;
	genuinelyCompleted: boolean;
}

function cloneA(s: AgentDeliveryState): AgentDeliveryState {
	return {
		...s,
		heldNotice: s.heldNotice ? { ...s.heldNotice } : null,
		deliveries: s.deliveries.map((d) => ({ ...d })),
	};
}

function isEndedA(st: InputState): boolean {
	return st === "completed" || st === "failed" || st === "cancelled";
}

function persistAgent(s: AgentDeliveryState): void {
	// src/agents/agents.ts:518: if (this.program || (this.closing && !agent.record.inputs.some(i => !ended(i)))) return;
	if (s.closing && isEndedA(s.inputState)) return;
	s.persistedState = s.inputState;
	s.persistedResult = s.inputResult;
	s.persistedOffline = s.inputOffline;
}

function endAgentInput(s: AgentDeliveryState, outcome: "completed" | "failed" | "cancelled", result: "" | "real"): void {
	if (isEndedA(s.inputState)) return;
	s.inputState = outcome;
	s.inputResult = result;
	if (s.closing) s.inputOffline = true;
	persistAgent(s);
	s.notifyMicrotaskPending = true;
}

function buildAgentDeliveryModel(opts: { name: string; bugMarkOfflineOnShutdown?: boolean }): Model<AgentDeliveryState> {
	return {
		name: opts.name,
		initial: () => [
			{
				turnActive: true,
				turnAborted: false,
				sessionOutcome: "none",
				inputState: "running",
				inputResult: "",
				inputOffline: false,
				persistedState: "running",
				persistedResult: "",
				persistedOffline: false,
				inOutbox: true,
				notifyMicrotaskPending: false,
				t2Pending: true,
				t2Aborted: false,
				waitPhase: "none",
				waitHoldsT1: false,
				heldNotice: null,
				closing: false,
				shutdownStarted: false,
				restarted: false,
				deliveries: [],
				genuinelyCompleted: false,
			},
		],
		key: (s) => JSON.stringify(s),
		isTerminal: (s) => {
			if (s.restarted) return true;
			return (
				!s.turnActive &&
				!s.t2Pending &&
				isEndedA(s.inputState) &&
				!s.notifyMicrotaskPending &&
				(s.waitPhase === "none" || s.waitPhase === "done") &&
				!s.closing
			);
		},
		transitions: (s) => {
			if (s.restarted) return [];
			const out: Transition<AgentDeliveryState>[] = [];

			// 1. Owner starts wait([T1, T2]); src/agents/agents.ts:274 filters to currently pending targets only
			if (s.waitPhase === "none" && !s.closing && (!isEndedA(s.inputState) || s.t2Pending)) {
				const n = cloneA(s);
				n.waitPhase = "waiting";
				n.waitHoldsT1 = !isEndedA(s.inputState);
				out.push({ action: `owner:wait(${n.waitHoldsT1 ? "[T1,T2]" : "[T2]"}).start`, next: n });
			}

			// 2. T1 session finishes LLM turn
			if (s.turnActive && s.sessionOutcome === "none" && !s.turnAborted) {
				const n = cloneA(s);
				n.sessionOutcome = "completed";
				out.push({ action: "T1:session.waitForIdle(completed)", next: n });
			}

			// 3. T1 runTurn -> finish -> end -> queueMicrotask(notifyLater)
			if (s.turnActive && s.sessionOutcome !== "none") {
				const n = cloneA(s);
				n.turnActive = false;
				const outcome = !n.turnAborted ? n.sessionOutcome : "failed";
				const result = n.sessionOutcome === "failed" ? "" : "real";
				if (outcome === "completed") n.genuinelyCompleted = true;
				endAgentInput(n, outcome, result);
				out.push({ action: `T1:finish(${outcome})`, next: n });
			}

			// 4. T1 aborted turn finishes (shutdown passes ending: { outcome: "failed", result: OFFLINE_RESULT })
			if (s.turnActive && s.turnAborted && s.sessionOutcome === "none") {
				const n = cloneA(s);
				n.turnActive = false;
				endAgentInput(n, "failed", "");
				out.push({ action: "T1:finish(failed_offline)", next: n });
			}

			// 5. T2 finishes (normally or after shutdown abort)
			if (s.t2Pending) {
				const n = cloneA(s);
				n.t2Pending = false;
				out.push({ action: s.t2Aborted ? "T2:finish(aborted)" : "T2:finish(completed)", next: n });
			}

			// 6. notifyLater microtask runs
			if (s.notifyMicrotaskPending) {
				const n = cloneA(s);
				n.notifyMicrotaskPending = false;
				if (!n.closing) {
					if ((n.waitPhase === "waiting" || n.waitPhase === "woken") && n.waitHoldsT1) {
						n.heldNotice = { status: n.inputState, body: n.inputResult, delivered: false };
					} else {
						n.deliveries.push({ status: n.inputState, body: n.inputResult, source: "live" });
						n.inOutbox = false;
					}
				}
				out.push({ action: "microtask:notifyLater", next: n });
			}

			// 7. waitFor wakes up ONLY when pending().length === 0 or via timeout/signal abort (NOT closing alone)
			if (s.waitPhase === "waiting") {
				const t1StillPending = s.waitHoldsT1 && !isEndedA(s.inputState);
				const pendingEmpty = !t1StillPending && !s.t2Pending;
				if (pendingEmpty) {
					const n = cloneA(s);
					n.waitPhase = "woken";
					out.push({ action: "owner:wait.wake(pendingEmpty)", next: n });
				} else {
					const n = cloneA(s);
					n.waitPhase = "woken";
					out.push({ action: "owner:wait.wake(timeoutOrAbort)", next: n });
				}
			}

			// 8. waitFor finally: removes held, suppresses release when closing(), otherwise delivers & settles
			if (s.waitPhase === "woken") {
				const n = cloneA(s);
				n.waitPhase = "done";
				if (!n.closing && n.heldNotice && !n.heldNotice.delivered) {
					n.heldNotice.delivered = true;
					n.deliveries.push({ status: n.heldNotice.status, body: n.heldNotice.body, source: "wait_release" });
					n.inOutbox = false;
				}
				n.heldNotice = null;
				out.push({ action: n.closing ? "owner:wait.finally(suppressedByClosing)" : "owner:wait.finally(release)", next: n });
			}

			// 9. shutdown(): closing = true, abort all owned agents (does NOT directly wake waitFor)
			if (!s.shutdownStarted) {
				const n = cloneA(s);
				n.shutdownStarted = true;
				n.closing = true;
				if (n.turnActive) n.turnAborted = true;
				if (n.t2Pending) n.t2Aborted = true;
				if (opts.bugMarkOfflineOnShutdown) n.persistedOffline = true;
				out.push({ action: "owner:shutdown(closing=true, abortAll)", next: n });
			}

			// 10. Process exits after shutdown settles -> restart restore() + reportOffline()
			if (
				s.shutdownStarted &&
				!s.turnActive &&
				!s.t2Pending &&
				!s.notifyMicrotaskPending &&
				(s.waitPhase === "none" || s.waitPhase === "done")
			) {
				const n = cloneA(s);
				n.restarted = true;
				let rState = n.persistedState;
				let rResult: string = n.persistedResult;
				let rOffline = n.persistedOffline;
				if (!isEndedA(rState)) {
					rState = "failed";
					rResult = "The process exited before this input ended.";
					rOffline = true;
				}
				if (n.inOutbox) {
					if (rOffline) {
						n.deliveries.push({ status: "failed", body: "OFFLINE_RESULT", source: "offline_report" });
					} else {
						n.deliveries.push({ status: rState, body: rResult, source: "offline_report" });
					}
					n.inOutbox = false;
				}
				out.push({ action: "restart:restore+reportOffline", next: n });
			}

			return out;
		},
		invariants: [
			{
				name: "NoCompletedOverwrittenAsOffline",
				description: "A completed input result is never overwritten as OFFLINE_RESULT after shutdown/restart",
				check: (s) => !s.genuinelyCompleted || !s.deliveries.some((d) => d.body === "OFFLINE_RESULT"),
			},
			{
				name: "NoLostResult",
				description: "At terminal state, owner received the T1 input result",
				check: (s) => {
					const terminal =
						s.restarted ||
						(!s.turnActive && !s.t2Pending && isEndedA(s.inputState) && !s.notifyMicrotaskPending && (s.waitPhase === "none" || s.waitPhase === "done") && !s.closing);
					return !terminal || s.deliveries.length >= 1;
				},
			},
			{
				name: "NoDuplicateDelivery",
				description: "T1 input result is delivered at most once",
				check: (s) => s.deliveries.length <= 1,
			},
		],
	};
}

// ============================================================================
// Part B: Programs + wait.ts + shutdown + restore
// Splits executeProgram() return and runProgram() finally cleanup before Programs.end()
// ============================================================================

type ProgramOutcome = "succeeded" | "failed" | "cancelled";
type ProgramState = "running" | ProgramOutcome;

interface ProgramDeliveryState {
	// Target 1: split into executeProgram result -> cleanup -> Programs.end()
	scriptResult: "none" | "completed" | "timeout" | "aborted_by_stop" | "aborted_by_shutdown";
	recordState: ProgramState;
	recordBody: "" | "real" | "timeout" | "abort";
	recordOffline: boolean;
	recordUndelivered: boolean;
	silent: boolean;
	stopRequested: boolean;
	persistedState: ProgramState;
	persistedBody: "" | "real" | "timeout" | "abort";
	persistedOffline: boolean;
	persistedUndelivered: boolean;
	// Target 2 (still-running program in the same wait([P1, P2]))
	p2Running: boolean;
	p2Stopping: boolean;
	// waitFor state: closing alone never wakes waitFor; wait only holds P1 if P1 was running at wait.start
	waitPhase: "none" | "waiting" | "woken" | "done";
	waitHoldsP1: boolean;
	heldNotice: null | { status: ProgramState; body: string; delivered: boolean };
	closing: boolean;
	shutdownStarted: boolean;
	restarted: boolean;
	deliveries: Array<{ status: ProgramState; body: string; source: "live" | "wait_release" | "offline_report" }>;
	endedBeforeShutdown: "none" | "completed" | "timeout";
}

function cloneP(s: ProgramDeliveryState): ProgramDeliveryState {
	return {
		...s,
		heldNotice: s.heldNotice ? { ...s.heldNotice } : null,
		deliveries: s.deliveries.map((d) => ({ ...d })),
	};
}

function persistProgram(s: ProgramDeliveryState): void {
	s.persistedState = s.recordState;
	s.persistedBody = s.recordBody;
	s.persistedOffline = s.recordOffline;
	s.persistedUndelivered = s.recordUndelivered;
}

function buildProgramDeliveryModel(opts: {
	name: string;
	bugReuseOfflineForHeld?: boolean;
	bugClosingMarksTimeoutOffline?: boolean;
	bugReportOfflineDropsCompleted?: boolean;
}): Model<ProgramDeliveryState> {
	return {
		name: opts.name,
		initial: () => [
			{
				scriptResult: "none",
				recordState: "running",
				recordBody: "",
				recordOffline: false,
				recordUndelivered: false,
				silent: false,
				stopRequested: false,
				persistedState: "running",
				persistedBody: "",
				persistedOffline: false,
				persistedUndelivered: false,
				p2Running: true,
				p2Stopping: false,
				waitPhase: "none",
				waitHoldsP1: false,
				heldNotice: null,
				closing: false,
				shutdownStarted: false,
				restarted: false,
				deliveries: [],
				endedBeforeShutdown: "none",
			},
		],
		key: (s) => JSON.stringify(s),
		isTerminal: (s) =>
			s.restarted || (s.recordState !== "running" && !s.p2Running && (s.waitPhase === "none" || s.waitPhase === "done") && !s.closing),
		transitions: (s) => {
			if (s.restarted) return [];
			const out: Transition<ProgramDeliveryState>[] = [];

			// 1. Owner starts program.wait([P1, P2]); src/programs/programs.ts:134-141 filters to running programs only
			if (s.waitPhase === "none" && !s.closing && (s.recordState === "running" || s.p2Running)) {
				const n = cloneP(s);
				n.waitPhase = "waiting";
				n.waitHoldsP1 = s.recordState === "running";
				out.push({ action: `owner:program.wait(${n.waitHoldsP1 ? "[P1,P2]" : "[P2]"}).start`, next: n });
			}

			// 2. P1 executeProgram() finishes (enters runProgram finally cleanup; record.state is still "running")
			if (s.recordState === "running" && s.scriptResult === "none") {
				if (!s.shutdownStarted && !s.stopRequested) {
					for (const res of ["completed", "timeout"] as const) {
						const n = cloneP(s);
						n.scriptResult = res;
						n.endedBeforeShutdown = res;
						out.push({ action: `P1:executeProgram(${res}) -> await cleanup`, next: n });
					}
				} else if (s.stopRequested && !s.shutdownStarted) {
					const n = cloneP(s);
					n.scriptResult = "aborted_by_stop";
					out.push({ action: "P1:executeProgram(aborted_by_stop) -> await cleanup", next: n });
				} else {
					const n = cloneP(s);
					n.scriptResult = "aborted_by_shutdown";
					out.push({ action: "P1:executeProgram(aborted_by_shutdown) -> await cleanup", next: n });
				}
			}

			// 2b. Explicit program(action='stop', target=P1) while P1 is still running (including during cleanup)
			if (!s.closing && !s.stopRequested && s.recordState === "running") {
				const n = cloneP(s);
				n.stopRequested = true;
				n.silent = true;
				out.push({ action: "owner:programs.stop(P1)", next: n });
			}

			// 3. P1 cleanup finishes -> Programs.end() (with inline hold/notify)
			if (s.recordState === "running" && s.scriptResult !== "none") {
				const n = cloneP(s);
				const aborted = n.scriptResult === "aborted_by_shutdown" || n.scriptResult === "aborted_by_stop";
				if (n.scriptResult === "completed") {
					n.recordState = "succeeded";
					n.recordBody = "real";
				} else if (n.scriptResult === "timeout") {
					n.recordState = "failed";
					n.recordBody = "timeout";
				} else if (n.scriptResult === "aborted_by_stop") {
					n.recordState = "cancelled";
					n.recordBody = "abort";
				} else {
					n.recordState = "failed";
					n.recordBody = "abort";
				}
				const programAborted = aborted;
				const silenced = Boolean(n.silent && programAborted);
				// src/programs/programs.ts:157-159:
				if (n.closing && !silenced) {
					if (opts.bugClosingMarksTimeoutOffline) {
						n.recordOffline = true;
					} else if (programAborted) {
						n.recordOffline = true;
					} else {
						n.recordUndelivered = true;
					}
				}
				persistProgram(n);
				// src/programs/programs.ts:166-171: if (!silenced && !this.closing) ...
				if (!silenced && !n.closing) {
					if ((n.waitPhase === "waiting" || n.waitPhase === "woken") && n.waitHoldsP1) {
						n.heldNotice = { status: n.recordState, body: n.recordBody, delivered: false };
						if (opts.bugReuseOfflineForHeld) n.recordOffline = true;
						else n.recordUndelivered = true;
						persistProgram(n);
					} else {
						n.deliveries.push({ status: n.recordState, body: n.recordBody, source: "live" });
					}
				}
				out.push({ action: `P1:cleanupDone -> Programs.end(${n.recordState}:${n.recordBody})`, next: n });
			}

			// 4. P2 finishes (normally or stopped by shutdown)
			if (s.p2Running) {
				const n = cloneP(s);
				n.p2Running = false;
				out.push({ action: s.p2Stopping ? "P2:end(stopped_by_shutdown)" : "P2:end(completed)", next: n });
			}

			// 5. waitFor wakes up ONLY when pending===0 or timeout/abort (NOT closing alone)
			if (s.waitPhase === "waiting") {
				const p1StillPending = s.waitHoldsP1 && s.recordState === "running";
				const pendingEmpty = !p1StillPending && !s.p2Running;
				if (pendingEmpty) {
					const n = cloneP(s);
					n.waitPhase = "woken";
					out.push({ action: "owner:program.wait.wake(pendingEmpty)", next: n });
				} else {
					const n = cloneP(s);
					n.waitPhase = "woken";
					out.push({ action: "owner:program.wait.wake(timeoutOrAbort)", next: n });
				}
			}

			// 6. waitFor finally: removes held, suppresses release when closing(), otherwise delivers & settles
			if (s.waitPhase === "woken") {
				const n = cloneP(s);
				n.waitPhase = "done";
				if (!n.closing && n.heldNotice && !n.heldNotice.delivered) {
					n.heldNotice.delivered = true;
					n.deliveries.push({ status: n.heldNotice.status, body: n.heldNotice.body, source: "wait_release" });
					if (opts.bugReuseOfflineForHeld) n.recordOffline = false;
					else n.recordUndelivered = false;
					persistProgram(n);
				}
				n.heldNotice = null;
				out.push({ action: n.closing ? "owner:program.wait.finally(suppressedByClosing)" : "owner:program.wait.finally(release)", next: n });
			}

			// 7. Programs.shutdown()
			if (!s.shutdownStarted) {
				const n = cloneP(s);
				n.shutdownStarted = true;
				n.closing = true;
				if (n.p2Running) n.p2Stopping = true;
				out.push({ action: "owner:programs.shutdown(closing=true, stopAll)", next: n });
			}

			// 8. Restart: restore() (with inline offline/undelivered reporting, src/programs/programs.ts:57-73)
			if (s.shutdownStarted && s.recordState !== "running" && !s.p2Running && (s.waitPhase === "none" || s.waitPhase === "done")) {
				const n = cloneP(s);
				n.restarted = true;
				let rState = n.persistedState;
				let rBody: string = n.persistedBody;
				let rOffline = n.persistedOffline;
				const rUndelivered = n.persistedUndelivered;
				if (rState === "running") {
					rState = "failed";
					rOffline = true;
				}
				if (rOffline || rUndelivered) {
					const preserveNotice = opts.bugReportOfflineDropsCompleted
						? rUndelivered && rState !== "succeeded"
						: rUndelivered;
					if (preserveNotice) {
						n.deliveries.push({ status: rState, body: rBody, source: "offline_report" });
					} else {
						n.deliveries.push({ status: "failed", body: "OFFLINE_RESULT", source: "offline_report" });
					}
				}
				out.push({ action: "restart:programs.restore", next: n });
			}

			return out;
		},
		invariants: [
			{
				name: "NoCompletedProgramOverwrittenAsOffline",
				description: "A completed program result is never overwritten as OFFLINE_RESULT",
				check: (s) => s.endedBeforeShutdown !== "completed" || !s.deliveries.some((d) => d.body === "OFFLINE_RESULT"),
			},
			{
				name: "NoTimedOutProgramOverwrittenAsOffline",
				description: "A program that ended by its own timeout before shutdown is not overwritten as OFFLINE_RESULT",
				check: (s) => s.endedBeforeShutdown !== "timeout" || !s.deliveries.some((d) => d.body === "OFFLINE_RESULT"),
			},
			{
				name: "NoProgramLostResult",
				description: "P1 delivers its result at least once unless explicitly stopped and aborted",
				check: (s) => {
					const terminal = s.restarted || (s.recordState !== "running" && !s.p2Running && (s.waitPhase === "none" || s.waitPhase === "done") && !s.closing);
					const silencedStop = s.silent && (s.scriptResult === "aborted_by_stop" || s.scriptResult === "aborted_by_shutdown");
					return !terminal || silencedStop || s.deliveries.length >= 1;
				},
			},
			{
				name: "NoProgramDuplicateDelivery",
				description: "P1 delivers its result at most once",
				check: (s) => s.deliveries.length <= 1,
			},
		],
	};
}

export function runDeliveryShutdownChecks(): { real: CheckResult<unknown>[]; mutants: MutantResult[] } {
	const real = [
		checkModel(buildAgentDeliveryModel({ name: "delivery-shutdown: Agents + wait([T1,T2]) + restart" })),
		checkModel(buildProgramDeliveryModel({ name: "delivery-shutdown: Programs + wait([P1,P2]) + restart" })),
	];
	const mutants: MutantResult[] = [
		{
			expected: "NoCompletedOverwrittenAsOffline",
			result: checkModel(buildAgentDeliveryModel({ name: "mutant(delivery-shutdown): Agents markOfflineOnShutdown", bugMarkOfflineOnShutdown: true })),
		},
		{
			expected: "NoTimedOutProgramOverwrittenAsOffline",
			result: checkModel(buildProgramDeliveryModel({ name: "mutant(delivery-shutdown): Programs reuseOfflineForHeld", bugReuseOfflineForHeld: true })),
		},
		{
			expected: "NoTimedOutProgramOverwrittenAsOffline",
			result: checkModel(buildProgramDeliveryModel({ name: "mutant(delivery-shutdown): Programs closingMarksTimeoutOffline", bugClosingMarksTimeoutOffline: true })),
		},
		{
			expected: "NoCompletedProgramOverwrittenAsOffline",
			result: checkModel(buildProgramDeliveryModel({ name: "mutant(delivery-shutdown): Programs reportOfflineDropsCompleted", bugReportOfflineDropsCompleted: true })),
		},
	];
	return { real, mutants };
}
