# The Roam plugin (`roam/`, `tshuw.agents`)

pd's agents plugin (`~/Developer/pi-domo/packages/plugins/agents`) rewritten for Pi Roam 1.11; Durable only through
`@earendil-works/pi-roam/v1/worker` (a bare `@earendil-works/pi-durable` import fails the plugin build). R0 findings:
`../agents-r0.md`.

## Shape

- **Worker** (`roam/worker.ts`): one always-installed extension (`HarnessPlugins`) with the direct `agent` tool, the
  `Anchor` and input tasks, and an `onRunEnd` hook that wakes follow-ups gated on that conversation. Beside it: a
  follower of each conversation where a task is parked until a steer (wakes it on a steer from outside the plugin),
  and the orphan sweep (anchors whose conversation has no row in the session's registry).
- **State** (`roam/state.ts`): one session document `tshuw.agents.state`: Agents, inputs in flight, parked tasks.
- **Registration**: each spawn makes an anchor (background task of the caller) owning a new or forked conversation,
  then `addAgent` on the session's agent thing (name, fork point, model, location, tools). A refused `addAgent` aborts
  the anchor. The bar, list, side pages and Archive are Roam's.
- **Tools allowlist**: no `tools` parameter. An allowlist set on one of the plugin's Agents (Roam's own subagents
  `update`, a person's settings) gets `agent` added back by the worker (`keepAgentTool`, `roam/worker.ts`): Roam's
  `KEPT` list only keeps its own subagent tools. Checked on each settings change and when the harness opens; a write
  that fails `unavailable` is retried up to 3 times. Known gap: `setTools` replaces the whole list with no compare, so
  a narrower list set between our read and our write can be overwritten; each write re-reads the newest settings to
  narrow the window. Closing it needs Roam (keep `agent` in `KEPT`-like filtering, or a compare-and-set).

## One input, one turn

Roam sets `followUpMode: "all"`, and Durable places a queued steer and follow-ups together at a run's end. So a
follow-up is never queued in a conversation (an Agent's, or the root's: sends to `main` go through the same task,
without a slot or a result): its input task admits it only when the conversation has no run, nothing queued and no
other input of the plugin's in flight there, checked in the same commit as the `admit`; otherwise it sleeps at the
gate (woken by `onRunEnd` and by the end of the input before it; every 30 s it looks again). No input enters an
Agent before its first one, nor while an interrupt of it is under way. A queue left after a failed or stopped run (Durable keeps kept inputs for the
next one) doesn't hold it back: then it joins them, as a person's next message would. Steers go in at once.

## Signals and commits

`tx.signal()` reads the task's table, which Durable refuses after a commit's first table write (`admit` writes, and so
does another signal). So every wake (`Steered`, `Gate`, `Slot`) goes in a commit of its own after the one that
admits or ends an input, as Roam's subagents signal (`wakeAll`). A signal waits for its task to sleep on it.

## Restarts and faults

- **Orphans**: anchors (pending too) whose conversation has no registry row are aborted when the harness opens, with
  their inputs, unless this worker process is registering them (`addAgent` under way); the registry is read again just
  before each abort. A spawn whose `addAgent` is refused (`invalid`, `forbidden`: the registry's checks throw before it
  writes) rolls back at once. Any other failure (cancelled, a lost answer) keeps the Agent: the spawn succeeds if the
  settings show it within 10 s, else reports the error. Its first input takes a slot at the spawn and holds it at most
  60 s while it waits for the registry to name it. Then, checked in one commit: kept (`addAgent` answered, stored as
  `registered`; this process still registering it; or the settings name it), it gives its slot back and is decided
  again every 60 s until the registry names it (then it takes a slot as any input); otherwise the Agent is removed (its anchor aborted). The orphan
  sweep keeps `registered` Agents too, checked in the commit that removes a record, before its anchor is aborted. Not tested: a registration later than 60 s (needs an
  `addAgent` held that long). The
  orphan sweep reads the worker's settings, not a point lookup by conversation, as Roam's subagents' `endOrphans` does.
- **Reconcile**: inputs whose task ended otherwise (a phase that threw ends `faulted` and runs no abort) are forgotten:
  those without a submission in the same commit before every accept and every delivery; those with one by `reconcile`
  (each run end, harness open, and scheduled whenever an accept or delivery finds one), which first withdraws their
  message if it is still queued (a failed withdrawal keeps the record for the next reconcile). A delivery to a
  conversation where such an input was found waits at the gate until `reconcile` has withdrawn it.
- **First input**: no other input of an Agent enters before its spawn's first one (`first`); if that one ends unsent,
  the next takes over.
- **Interrupt**: its intent (`interrupting` = an operation id, inputs `interrupted`) and `busy` are stored in one commit,
  then one executor per Agent carries it out in the background. It loops until no mark is left: each pass aborts the
  marked inputs still alive, aborts the conversation, and clears the mark only once no marked input's task lives (ended
  ones go to `reconcile`). A caller that finds an executor running joins it, then looks at the mark again. A timeout
  ends only the call's wait; a restart finishes it.
- **Archive**: an input whose Agent was archived before it went in ends unsent (`stopped`), with a report of its own.
- **Results**: inputs of one failed or stopped run share one report while `runFailure` names them; once a later run
  cleared it, each reports on its own (one report too many rather than one lost). A follow-up gate doesn't wait on
  kept inputs a stopped run left queued (ours included): it joins them.
- **Report vs archive**: whether the owner is archived is read just before the report's commit, as Roam's subagents
  read it (`plugins/subagents/tasks.ts`, `sender`); an archive in between may start one turn of the owner.
- **Stored state** has no migration: the plugin has never run in a real session (version 1 throughout).

## Status

`running`: a run, or a running input; `queued`: inputs waiting for a slot; `waiting`: the Agent has inputs out to its
own Agents; else `idle`. From the plugin's state and `LiveDoc`, not Durable's task graph (R0 item 6).

## Not in R1

`wait` and the main-agent conventions (R2), slot hand-back on wait (R3), `program` (R5), `senders` rewrite (R4),
settings for the limits (fixed 3/8), `environment` (Roam has none), usage forwarding.

## Tests

`npm run test:roam` in a source checkout, after `npm run link:roam` (testHarness, faux model, settings followed from the agent thing; fixture plugin `tests/fixtures/roam-parker`
parks a tool until `Steered`). Ported from pi-agents `tests/agents.test.mjs` and pd `test/agents.test.ts`:

| Case here | From |
|---|---|
| first input answers, owner gets the result, registry lists it | pd "an owned Agent answers its first input…"; pi-agents same + "an input from its owner tells … its answer goes back" |
| name taken refused | pi-agents/pd `uniqueName` behaviour |
| followUps each get a turn and a result | pi-agents "a steer input joins … and a followUp input gets its own turn"; R0 ITEM7 |
| steer joins the turn, never shares a request with a follow-up | same; pd's Durable patch case |
| write: no turn, no result, no note | pi-agents "… and a write does not" |
| an allowlist set on an Agent keeps `agent` | R0 item 2 |
| steer wakes a parked call (own and outside) | pd "a steer to its conversation interrupts a wait" / "an owner's steer … ends its wait" (wait itself is R3) |
| list running/waiting/idle, grandchild reports to its owner | pd status; pi-agents multi-level |
| slots queue, input limit rejects | pi-agents "inputs queue for a slot and are rejected beyond the input limit"; pd same |
| interrupt ends turn and queue, Agent stays usable | pi-agents "interrupt ends the current turn and queued inputs…" |
| follow-up goes in after a stopped turn left a kept message | R0 item 7 edge |
| follow-ups to the root each get a turn, no result | Sol review (root sends) |
| read latest entries / one entry | pd and pi-agents read cases |
| field rejection, unknown target | pd/pi-agents `rejectFields`, `resolve` |

Skipped (and why): everything on `wait` and wait-held notifications, slot hand-back (R3); Programs, `program`, `pd -p`,
usage forwarding (R5 / not in Roam); disown and root Agents, daemon, locks, Session restore, offline owners (no such
thing in Roam); main Agent / `message_user` (removed); branches of a session moving (Roam has none); environments (none);
viewer/TUI cases (Roam's UI); prompt cache warming (Roam's); restart cut-off cases (not yet: would need
`h.restart`, candidate for R1 follow-up).

## Guidelines and calls in one reply

- **No main agent concept** (removed after R2, the user's decision): no `message_user`, no "[User last wrote…]" note, no
  `tshuw.agents.main` kind. Roam shows every final answer to people, so pi-agents' hidden-text model does not apply.
- **Guidelines**: the `agent_guidelines` section (`GUIDELINES`): pi-agents' `promptGuidelines` (all 4) and its
  `main-agent.md` rules 1–3 in the session's main conversation only (pi-agents gives `main-agent.md` to the main agent
  alone, so an Agent waiting on its own Agents is not told "Don't wait"), verbatim; rule 4 dropped. Rendered where the
  conversation's offered tools include `agent`.
- **senders**: Roam's own `senders` section tells a subagent to use `pi__subagents__tools__send` for questions and
  notes. For the plugin's own Agents (offered `agent`), the plugin wraps that section (Durable's section wrap) and names `agent` with `send`
  instead (`sendersFor`); the rest of the text, a text of another shape, and every other conversation (the main one, Roam's own subagents) stay as Roam writes them. No tool changes.
- **Calls in one reply**: a call other than `spawn` waits for the `agent` calls before it (`callsBefore`), then reads
  state and settings; after such calls it waits up to `REGISTERED_MS` for the settings to name every Agent the caller
  owns whose `addAgent` answered (`settingsShowing`): a spawn and sends to it in one reply reach it, as in pi-agents and pd.

## Code mode scripts

- Scripts call the tool as `tools.agent({ action, ... })` and get its details as the value (its output type); `wait` in a script parks the script. Models may not know the call shape: Roam lists no signature for a direct tool (not in `api()`, only its result type in the codemode section), so they may pick Roam's own subagent tools instead. No guideline covers it.

## R3: wait, slots, input limit

- **Limits**: `DEFAULT_LIMITS` in `roam/text.ts`, 7 slots and 16 outstanding inputs per tree (the user's pi-agents
  settings). Fixed for now: the `agent` tool's description names them and is built once with the extension; making
  them a setting means a field on a seeded thing (as Roam's subagents tools thing) read through `thingHarness`, with
  the tool given by that part. Not done.
- **wait** (`runWait`, `roam/agent-tool.ts`, after pd's): looks in a commit; ends when the awaited Agents' inputs from
  the caller ended, at the deadline, or when a steer other than an awaited Agent's result is queued in the caller's
  conversation (pi-agents' `steered`); else parks on `Waited` (an input of the caller ended: `endedWakes`),
  `Steered` (`followSteers` watches parked conversations' inboxes) and the deadline. Results that come in while it
  waits stay queued as steers and reach the model after its result (pi-agents holds them and delivers them after).
- **Slots**: an owned Agent in a wait holds no slot (`state.waits[...].suspended`); when it ends it takes one back
  before queued inputs (`takeSlotBack`, `resume`; a wait whose inputs all ended counts as coming back). Waits of one
  conversation share the slot. A cancelled wait (`cancel`) drops its record and wakes the tree's slot waiters; one that
  ended otherwise is dropped by `dropEndedWaits` (reconcile, run end, slot admission). Each park uses a fresh key for
  `Waited` and `Steered` (a woken key is spent); every park also looks again after `POLL_MS`
  (a wake lost to a restart); the inbox is read in the commit that sets the park's key.
- **list**: `waiting` while the Agent is in a `wait`, as pi-agents.
- **Parity tests**: wait nothing/timeout/ended, steer interrupts a wait and the awaited result does not, owned Agent's
  wait gives its slot up and lists `waiting`, slots and input limit at 7/16, slot functions (`roam/test/slots.test.ts`).
  Skipped: pi-agents' offline/reload and held-notice retry cases (no offline owners or held notices in Roam), its
  TreeScheduler abort interleavings (Durable commits serialize them), pd's `-p` and Program cases (R5).

## Restarts

`roam/test/restart.test.ts` restarts the session's worker (`h.restart`) mid-work: a running input resumes and reports
once; a follow-up asleep at a busy Agent's gate gets its own turn; an owned Agent's parked `wait` stays parked with its slot
given up and ends once its Agent ended; an interrupt cut off after its stored intent is finished at the next open (the turn
stopped and the inputs gone before the held model call returns, a queued follow-up never entering); and the next open
forgets an input, a wait and a park whose task is gone. Not covered: a spawn cut off around registration (orphan sweep), a
wait waiting for its slot back (`resume`), an input queued for a slot, and root Agents (another session's worker). Each
restart waits about 30 s: the test harness drains the old worker's held model call.
