---
name: verify-concurrency-state-machine
description: "Model-check pi-agents concurrency scheduling, wait and send delivery, and shutdown offline boundaries with breadth-first search. Use before finishing any change to TreeScheduler, Agents turn, wait, abort, shutdown, or restore logic, wait.ts hold and release, or Programs end, notify, shutdown, or restore."
---

# Verify concurrency state machine

This skill checks `pi-agents` scheduling and delivery state machines with explicit-state breadth-first search, which visits every reachable state within a small bound to find the shortest failing trace.

## Covered source

Sync commit is `d2bd6c2`. Check whether covered files changed since that commit:

```bash
git diff d2bd6c2 -- src/agents/scheduler.ts src/agents/agents.ts src/agents/wait.ts src/programs/programs.ts src/programs/tool.ts src/programs/execute.ts
```

Covered files and functions:

- `src/agents/scheduler.ts`, `TreeScheduler.acquireQueued`, `release`, `suspend`, `resume`, `drain`, `dropRunning`
- `src/agents/agents.ts`, `Agents.add`, `join`, `enqueue`, `pump`, `runTurn`, `finish`, `end`, `persist`, `notifyLater`, `wait`, `whileSuspended`, `abort`, `stop`, `shutdown`, `restore`, `reportOffline`, `state`
- `src/agents/wait.ts`, `hold`, `release`, `waitFor`
- `src/programs/programs.ts`, `Programs.end`, `notify`, `stop`, `wait`, `shutdown`, `restore`, `reportOffline`
- `src/programs/tool.ts`, `runProgram` cleanup before `Programs.end`
- `src/programs/execute.ts`, `ProgramOutcome` and `aborted` mapping

## Run

Run from the repository root with Node 22.18 or later. Node 22.6 through 22.17 requires `--experimental-strip-types`.

```bash
node .pi/skills/verify-concurrency-state-machine/scripts/verify.ts
```

Pass `--verbose` to print full traces for mutant checks. A mutant is a deliberate single-point defect in a model that must fail its target invariant. Exit 0 means all five real models printed `PASS` and all nine mutants printed `CAUGHT`.

The script checks only the models. After changing covered source files, also run the source regression tests:

```bash
node --test tests/agents.test.mjs tests/programs.test.mjs
```

## Invariants

- **Slot bound.** `scripts/scheduler.ts` checks that active agents and `runningByRoot.size` stay within `maxConcurrent`, every active agent holds a slot, a re-suspended agent drops any resumed slot, and an idle tree has no leaked scheduler state or deadlocks.
- **Shutdown offline boundary.** `scripts/delivery-shutdown.ts` checks that completed agent inputs and completed or timed-out background Programs are delivered once and are never replaced with `OFFLINE_RESULT` after shutdown and restart.
- **Wait, send, and abort delivery.** `scripts/wait-send.ts` checks that concurrent `wait`, `send`, silent or non-silent `abort`, `notifyLater` microtasks, and `runTurn().finally()` deliver every non-silent input once without loss, and that a `steer` sent after `abort()` started is not aborted by the dying turn.

## Known limits

- The scheduler model covers up to three agents with `maxConcurrent` of one or two and two parallel waits in one turn.
- The shutdown model covers two targets under one wait and one shutdown and restart cycle.
- The wait and send model covers one agent, two inputs, two overlapping waits, and one abort.
- Delivery models assume `reportOffline` succeeds and live `notify()` succeeds except for one modeled transient failure while a second wait still holds the same notice.
- Out of scope are `maxOutstanding` permits, cross-root mailbox sends, `settlesBy` wall-clock timeouts, `userQueue` withdrawal, `submit_result` reminder loops, and corrupt session files.

## Handling failures and updates

When a real model prints `FAIL`, replay its shortest trace against `src/`. If the same sequence can happen in `src/`, fix the bug and add a regression test. If a step in the trace is impossible in `src/`, update the drifted model in `scripts/` to match `src/`.

When a mutant prints `MISSED`, the checker no longer catches that defect class. Restore the weakened check in `scripts/`. After any intended change to covered `src/` files, update the matching transitions in `scripts/`, rerun both commands above, and move the sync commit forward.
