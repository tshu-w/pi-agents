# Pi Agents specification

Pi Agents lets Agents in Pi discover, message, and wait for each other. Programs built on these operations are specified in [PROGRAM.md](PROGRAM.md).

Terms follow Pi's [Pi Durable specification](https://github.com/earendil-works/pi/blob/main/packages/durable/docs/spec.md).

## 1. Semantic model

An **Agent** is an addressable conversation with a stable identity. The Agent that spawns another Agent is its **owner**, unless it disowns it (§2.1). A root Agent has no owner. Ownership forms trees.

An Agent's ID is its Session's ID. A newly spawned Agent's is a UUIDv7, as Pi gives its own Sessions, which starts with the time of the spawn; Agents spawned before keep their IDs. An Agent is shown by its name and **short ID**: the shortest prefix of its ID, at least 8 characters, that no other Agent visible to the reader has. An address is an ID, a name, or a unique ID prefix, tried in that order.

A **message** carries text from one Agent to another. An **input** asks the recipient to act. A **write** only adds to the recipient's conversation.

A **turn** is one continuous run of an Agent's model and tools. Its final assistant message is the **answer** to the inputs it handled.

An owner can **wait** for answers to the inputs it sends to its owned Agents.

**Visibility** determines which Agents an Agent can discover and message.

## 2. Operations

### 2.1 spawn

`spawn` creates a named, owned Agent and sends it a first input. It accepts an optional working directory, model, thinking level, and forked context, and returns the Agent's ID. Names are unique among siblings.

With `disown`, a root Agent's `spawn` starts a root Agent instead, detached in a host ([HOSTS.md §4](HOSTS.md#4-attach-and-detach)).

### 2.2 send

`send` sends a message to a visible Agent by address. An ambiguous or unknown address is rejected.

An input to an Agent with a turn in progress is either answered by the current turn (`steer`) or by a new turn after it (`followUp`, the default). Steers that wait for an owned Agent's next model call go in together, whatever the user's `steeringMode`.

A write is added at the recipient's next tool boundary, or at once if it is idle. A write can go to several Agents at once.

When the user of a root Agent clears its queued messages, messages from other Agents stay queued. After an Agent's turn is stopped, messages from other Agents, notifications included, become writes until its next input from its user or owner. A message from its user while the turn is stopping waits for the next turn.

### 2.3 wait

`wait` waits until owned Agents have finished the inputs sent to them. It can target specific Agents and take a timeout.

### 2.4 list

`list` returns visible Agents with their ID, name, state, model, working directory, and a preview: an idle Agent's latest answer; otherwise its latest tool call or text, or the last user message or input it received if that is newer.

### 2.5 read

`read` returns the latest entries of a visible Agent's conversation, each with its ID and a preview, or one entry in full. It reads the Agent's current branch, also while a turn is in progress.

### 2.6 interrupt

`interrupt` stops an owned Agent's current turn and withdraws its queued inputs. The Agent stays available.

## 3. Lifecycle

An Agent is `running` while a turn is in progress, `waiting` while its turn waits in `wait` (§4) or, after its turn ended, while its background work goes on: Agents it owns that are not `idle`, and its background Programs, whose results wake it. It is `queued` while its next turn waits for a slot (§4), and `idle` otherwise. An Agent goes offline when its runtime unloads it; it stays `idle`.

`send` returns once the recipient's runtime accepts the message, waking it if needed. Acceptance does not mean the recipient has handled it (§9).

An input to an offline Agent wakes it; a write to one is rejected.

Owned Agents run independently of their owner's turns. When an owner goes offline, its owned Agents go offline too, from the bottom of the tree up, and their unfinished inputs end as `failed`, as do inputs unfinished when a process exits. They return as `idle` when their owner is loaded again.

On an interrupt or when going offline, work that has not stopped within a timeout is abandoned and no longer counts as live work. It may keep running until the process exits, and the runtime reports the timeout.

A root Agent is `running` while it has a turn in progress or pending messages, `waiting` while that turn waits in `wait` or, with no turn, while its tree has live work (§7 Task panel); otherwise it is `idle`. Other processes see a root Agent that is not `idle` as `running`.

## 4. Visibility and limits

An Agent sees every Agent in its own tree. A root Agent also sees other root Agents.

Limits apply to owned Agents in each tree.

An owned Agent needs a slot to run a turn. `maxConcurrent` (default 3) is the number of slots. An input that would start a turn waits for a free slot, and `spawn` or `send` reports that it is queued. A `steer` input to an Agent with a turn in progress joins it and needs no new slot. An Agent gives up its slot while it waits in `wait`, and takes one again before continuing, ahead of inputs that have not started.

An input is outstanding from acceptance until its turn ends or it is withdrawn. `maxOutstanding` (default 8) limits outstanding inputs; an input beyond it is rejected. Notifications (§5) do not count.

## 5. Results and notifications

An input sent to an owned Agent ends as `completed` when its turn answers it, `failed` when its turn fails, times out, or ends because its owner went offline, or `cancelled` when the user or the owner interrupts it or it is withdrawn. Its result is the answer or the error; an interrupted turn's partial answer is followed by `Cancelled by the user.` or `Cancelled by its owner.` Only inputs from the owner have results; the recipient can reply to other senders with `send`.

An owned Agent's turn goes on while a command it awaits runs in the background, one an extension moved there past its time limit (an extension answers `session:busy` with `awaited`, as pi-exec does); one started there on purpose does not count. Its input then ends with the answer that follows the command's result. An answer from a run that no input waits for, as one a command started on purpose starts after the input ended, reaches the owner as a further notification.

When an input ends, its owner receives a notification carrying the result, unless the owner interrupted it or is going offline. Inputs that a turn ends with the same outcome and result share one notification. The notification is an input delivered as `steer` (a write after the owner's turn is stopped, §2.2). A root Agent whose turn is in progress receives notifications at its next turn boundary, all that arrived meanwhile as one notification in order of arrival, whatever its `steeringMode`; one that arrives while it is idle is delivered at once. A `wait` ends for them as for a steer. Its user's own messages are not held.

Inputs that ended because their owner went offline are reported in one notification when the owner is loaded again, delivered as a write.

`wait` ends when the Agents it waits for have no pending inputs, when its timeout expires, or when a steer input arrives; a write does not end it. Their notifications are held until it ends, then delivered as one.

A recipient sees each message with its sender's name and ID.

## 6. Model-facing tool

### `agent`

#### `description`

Create, message, and coordinate Agents. `spawn` creates an Agent and sends its first input; `send` sends an input or a write to a visible Agent; `wait` waits for owned Agents to finish; `list` finds visible Agents; `read` reads a visible Agent's conversation; `interrupt` stops an owned Agent's current turn and queued inputs while keeping it available. An Agent is owned by its spawner unless spawned with `disown`. When an owned Agent finishes an input, its owner receives a notification with the result; the Agent goes offline when its owner does. A disowned Agent is an independent root Agent that replies to its spawner with `send`. Owned Agents under the same root share ${maxConcurrent} execution slots and a limit of ${maxOutstanding} inputs that have not ended. Inputs that start a new turn queue when all slots are busy; new inputs are rejected at the input limit.

#### `promptSnippet`

Create, message, and coordinate Agents

#### `promptGuidelines`

- Use `agent(action='spawn', name=..., message=...)` for concrete, bounded work with a clear expected result.
- Keep each `agent` `spawn` message self-contained; use `context=fork` only when the Agent needs the caller's conversation.
- For independent work, use `agent` to start the Agents in parallel, each with a non-overlapping responsibility.
- Use `agent(action='wait', ...)` only when your next step or answer depends on Agent results. Use one longer wait instead of repeated short polling.

#### `parameters`

- `action`: Operation and applicable parameters: `spawn(name, message, cwd?, context?, model?, thinkingLevel?, disown?)`, `send(target, message, deliverAs?)`, `wait(target?, timeout?)`, `list(query?, state?, limit?, offset?)`, `read(target, limit?, offset?, entryId?)`, or `interrupt(target)`.
- `name`: Name of the new Agent for `spawn`; unique among the caller's Agents.
- `message`: Non-empty text for `spawn` or `send`.
- `cwd`: Working directory for `spawn` (default: the caller's current working directory).
- `context`: Context for `spawn` (default: fresh). `fresh` starts without the caller's conversation; `fork` snapshots it.
- `model`: Model for `spawn` as provider/modelId (default: the caller's model).
- `thinkingLevel`: Thinking level for `spawn`: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max` (default: the caller's level).
- `disown`: For `spawn`, start a root Agent the caller does not own (default: false).
- `target`: Agent ID, name, or unique ID prefix for `send`, `wait`, `read`, or `interrupt`. `wait` and `send` with `deliverAs=write` also accept an array. When omitted for `wait`, selects all owned Agents with pending inputs.
- `deliverAs`: Delivery for `send` (default: followUp). `followUp`, for a new task: after the recipient's current turn ends, as a turn of its own. `steer`, to correct or add to its current work: after its current tool calls, before the next model call. `write`, for notes it need not act on: like `steer`, but does not wake an idle recipient and has no result.
- `timeout`: Maximum seconds for `wait` (default: 300, min: 10, max: 3600). Timeout does not interrupt Agents.
- `query`: Search query for `list`, matching ID, name, cwd, summaries, and user messages. Case-insensitive; spaces mean AND; `|` means OR.
- `state`: State for `list`: `running` (processing an input), `waiting` (turn ended; resumes when its background work returns), `queued` (input awaiting a slot), or `idle` (nothing pending).
- `limit`: Maximum Agents returned by `list` or entries by `read` (default: 20, max: 200), or lines to read for `read` with `entryId` (default: all lines).
- `offset`: Number of Agents to skip for `list` or of the latest entries for `read` (default: 0), or the line to start from for `read` with `entryId` (1-indexed, default: 1).
- `entryId`: Entry ID for `read`, to read that entry in full.

#### Results

In these formats, `<id>` is the Agent's short ID. Details use full IDs; arrays remain present when empty.

`spawn`:

```text
Agent <name> (<id>) started.
Agent <name> (<id>) queued: all <N> slots are busy.
```

Details:

```text
{ id, name, queued }
```

`send` returns acceptance, not completion:

```text
Input accepted by <name> (<id>).
Input accepted by <name> (<id>), queued: all <N> slots are busy.
Input accepted by <name> (<id>), queued: its current turn is in progress.
Write accepted by <name> (<id>), ...
```

A `followUp` to another root Agent whose turn is in progress waits for that turn to end and reports the second queued form.

Details:

```text
followUp / steer: { id, queued }
write:           { ids }
```

`wait` returns how it ended; results arrive as notifications:

```text
All awaited Agents have ended.
Wait timed out. Still running: <name> (<id>), ...
Wait interrupted by a new message. Still running: <name> (<id>), ...
```

When none of the selected Agents has pending inputs:

```text
Nothing to wait for.
```

Details:

```text
{ pending: [{ id, name }], timedOut?, interrupted? }
```

`list` returns one entry per Agent, followed by its preview, if any, and its time; a request is prefixed `input:`. An activity shows a tool call as `name(argument=value, …)` with JSON values, and text as its last line. With a query, entries are ordered by their most recent match, and a matching summary or user message shows its latest excerpt instead:

```text
<name> (<id>)  <state>  <provider>/<modelId>[:<thinkingLevel>]  <cwd>
  YYYY-MM-DD HH:MM  <preview or matching excerpt>
```

When more entries remain:

```text
[N more results. Use offset=X to continue.]
```

When no Agents match:

```text
No matching Agents.
```

Details:

```text
{ total, agents: [{ id, name?, ownerId?, state }] }
```

`agents` is the current page; `total` counts all matches. `state` is the Agent's current state (§3).

`read` returns the latest entries, oldest first, as pi-tape's `history` lists entries: each with its ID, its kind (`user`, `assistant`, `tool_call <tool>`, `tool_result <tool>`, `compaction`, `branch_summary`, or `custom`), its time, and a 200-character preview, without thinking; a tool call shows as `name(<JSON arguments>)`. As many as the output limit holds are shown, the latest kept:

```text
Agent <name> (<id>)  <state>: latest entries (<shown>/<total>, offset <offset>)

<entryId>  <kind>  YYYY-MM-DD HH:MM
  <preview>
```

When older entries remain:

```text
[N older entries. Use offset=X to continue.]
```

Without entries:

```text
Agent <name> (<id>) has no entries yet.
No entries at offset <offset> (total: <total>).
```

Details:

```text
{ id, total, shown, offset, entries: [{ entryId, kind, role, toolName?, timestamp? }] }
```

With `entryId`, `read` returns that entry's header and its whole text, tool calls included, as `history` view does: `limit` lines from line `offset`, cut at Pi's output limits with `[Showing lines A-B of N. Use offset=X to continue.]`, or, when a line alone exceeds them, with a file holding the lines. Details are `{ id, entryId, offset, limit, totalLines, shownLines, truncation?, fullOutputPath? }`.

`interrupt`:

```text
Agent <name> (<id>) interrupted.
Agent <name> (<id>) has no turn or queued inputs.
```

Details:

```text
{ id, interrupted }
```

For unnamed root Agents, show the ID without a name or parentheses.

#### Errors

Invalid calls fail with an error. Errors that need a follow-up say what to do:

```text
No visible Agent matches "<target>". Use `list` to find Agents.
```

```text
"<target>" matches several Agents:
<name> (<id>)  <state>  <cwd>
...

Retry with a longer ID prefix.
```

```text
Name "<name>" is already used by <id>.
```

```text
Input rejected: <N> inputs have not ended. Wait for results or interrupt an Agent.
```

```text
<name> (<id>) is not owned by the caller.
```

```text
<name> (<id>) has no stored conversation.
```

When an interrupted turn does not stop within the timeout (§3), `interrupt` fails with the following; only restarting Pi stops it.

```text
Agent <name> (<id>) did not stop within the timeout and may still be running.
```

#### Truncation

Text beyond Pi's output limits is truncated with Pi's native notice, and the full text is saved to a file whose path appears in the notice. A notification's result is truncated the same way and keeps its closing tag. Details retain metadata, `truncation`, and `fullOutputPath`.

#### Messages

A notification to the owner:

```text
<agent-result name="<name>" id="<id>" status="<outcome>">
<answer or error>
</agent-result>
```

A notification that a `wait` held holds one such block per result, separated by blank lines.

A recipient sees each message in an `agent-message` element naming the sender. An input from the owner carries a note that the owner receives the final answer, unless its result is a value it submits; one from another sender, a note that the sender does not see it:

```text
<agent-message name="<name>" id="<id>" note="The sender receives your final answer; do not also send it">
<body>
</agent-message>
```

```text
<agent-message name="<name>" id="<id>" note="The sender does not see your answer; use `send` to reply">
<body>
</agent-message>
```

A message sent as a write, which has no answer, carries no note; an input that becomes a write because its recipient stopped keeps its note:

```text
<agent-message name="<name>" id="<id>">
<body>
</agent-message>
```

## 7. Human interface

### Task panel

A panel above the editor shows the current Agent's live work:

```text
Tasks (<N> live, /tasks to view)
  Agent <name> (<id>)  <state>  <time>  <cost>  <N> pending
    Agent <name> (<id>)  <state>  <time>  <cost>
  Program <id>  running  <time>  <cost>
    Agent <name> (<id>)  <state>  <time>  <cost>
  +<N> more
```

The live work is the Agents under the current Agent that are not `idle`, including Programs' Agents, and the running background Programs. The rows list them as a tree in the order they started, each under its owner and each Program under its caller, with the owners needed to keep the tree. Rows that do not fit are counted in the last row. The time shows how long the Agent's current turn or the Program has run. Once any reply has a cost, the cost shows the total for that turn, or for a Program, the total across all Agents under it. When a reply has no price, the cost is the input and output tokens instead, like `7.3M tok`.

The panel updates as states change, and its times each second. It is shown while it has a row. `/tasks panel` hides or shows it.

### Queued messages

Messages from other Agents that wait in the Session's queue, as during a turn, are listed above the editor, below the user's queued messages, until the Session takes them in:

```text
Steering: [<sender>] <body>
Write: [<sender>] <body>
Follow-up: [<sender>] <body>
```

### Messages and results

A message from another Agent shows its sender after the label:

```text
[pi-agents] from <name> (<id>)

<body>
```

With `messageUser` (§8), a message, notification, or result that wakes the main Agent, after its last turn ended with an answer, ends with when the user last wrote and how many messages it has sent them since, if any, counting every tool's successful result whose `details.toUser.text` is a string, as `message_user`'s and a client's own tool's for reaching the user: `[User last wrote at YYYY-MM-DD HH:MM. You have sent the user N messages since then.]`, in local time. Input from the user, and input that arrives during a turn, has none. The message lists the note in `details.notes`, for clients to leave out.

The user's input from the task viewer shows as a user message. Notifications show each result with the first lines of its body; a Program's body starts at its output:

```text
<name> (<id>)  <state>
  <body>
Program <id>  <state>  <time>
  <body>
```

Expanding (`app.tools.expand`) shows them as Pi shows them by default.

### Task viewer

`/tasks` lists three groups under the current Agent: its owned Agents (including Programs' Agents), its background Programs, and the running background Programs of those Agents. Entries are ordered live first and newest first with their state and latest activity, and selecting one opens it in a viewer. A foreground Program is watched in its caller's conversation. An Agent or Program not owned by the current Agent is named with its owners, as `<name> ‹ <owner> ‹ …`, where a Program is `Program <id>`. The viewer follows an Agent's conversation as Pi's chat shows it, or a Program as it shows in the foreground, while the current Session keeps running.

Text entered in an Agent's viewer is the user's input to it, sent as in Pi's editor; a Program takes no input.

Keys act as in Pi's editor, on the viewed Agent or Program; on an empty input, `Ctrl+C` (`app.clear`) closes the viewer. The viewer scrolls as fullscreen mode does.

### Workbench

`pd agents` opens the workbench, which lists every root Session on this machine and lets the user open and message them. Sessions started with `pd` keep running after their terminal closes. See [HOSTS.md](HOSTS.md).

## 8. Configuration

Settings live under `"pi-agents"` in the global `settings.json`:

```json
{
  "pi-agents": {
    "maxConcurrent": 3,
    "maxOutstanding": 8,
    "extensions": [],
    "messageUser": false
  }
}
```

- `maxConcurrent`, `maxOutstanding`: limits from §4. Both are positive integers with `maxConcurrent <= maxOutstanding`.
- `extensions`: extension paths loaded by owned Agents, relative to Pi's agent directory. An owned Agent can use only tools its owner can use.
- `messageUser` (default `false`): when on, a main Agent speaks to the user only through `message_user`. Those messages show as its reply. Its other output is a work record: the workbench preview folds it away, and the Pi terminal leaves out its text, keeping thinking, errors, and tool calls.

Invalid settings produce a startup warning, and the defaults are used.

## 9. Runtime

### Session persistence and locking

Each Agent is a persistent Pi Session. A root Agent is an ordinary Session. An owned Agent is a child Session that records its owner and root, and runs in its owner's process.

One runtime uses a Session at a time. If a Session is occupied at startup, Pi reports it and exits. If a root process cannot finish cleanup within a grace period on exit, it is forcibly terminated.

An owned Agent can use its owner's MCP tools, with the same exposure. They use the owner's connections and run in the owned Agent's Session. MCP servers registered in an owned Agent are not connected.

### Offline wake and delivery

A delivered message enters the recipient's current branch. An offline root Agent is started in a host, detached, with its saved working directory and model and the current configuration ([HOSTS.md §4](HOSTS.md#4-attach-and-detach)).

An accepted message is kept until it enters the recipient's Session. A message that may not have arrived is sent again and enters the Session once. A Session switching to updated code refuses messages until it exits: an input reaches it once it is open again, and a write reports it offline ([HOSTS.md §6](HOSTS.md#6-upgrades)). When a root Agent is loaded again, consecutive writes and steers from one sender kept for it enter as one message, and each followUp as one of its own, in the order they came; a steer after a followUp waits behind it as a followUp, while a write goes in as any write does, so it can come before a followUp still waiting.

### Extension events

- `session:busy`: before shutting down an idle Session, an extension can emit `session:busy` on `pi.events` with `{ busy: false }`. Any extension with work in progress sets `busy` to `true`, as pi-agents does while the tree has live work.
- `agent:spawn`: before creating a spawned Agent's Session, pi-agents emits `agent:spawn` on `pi.events` with `{ id, spawnerId, disown, cwd, entries: [] }`. A listener can push `{ customType, data }` to `entries` to add custom entries to the Session, replace `cwd`, or set `error` to refuse the spawn with that message.
