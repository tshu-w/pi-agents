# Changelog

## [Unreleased]

### Added

- A Pi Roam plugin in `roam/` (`tshuw.agents`): the `agent` tool on Roam sessions, with `wait`, slots, and `disown` to other sessions.
- A detached Session switches to updated code after Pi is upgraded, its Node executable is removed, or an extension it loaded changes commit or version: once idle for 5 minutes, even with `pd --mode rpc` connected, it exits; `pd --mode rpc` reopens it and sends again the commands refused meanwhile, and inputs from other Agents and the workbench reach it there. An attached terminal gets a notice instead, which says to run `/quit`, then `pd attach <id>`. Each switch is logged in `host.log` ([HOSTS.md §6](docs/HOSTS.md#6-upgrades)).

### Changed

- Messages for users read as whole sentences: a Session held elsewhere says whether to `pd attach` it or quit the Pi started without pd; a send the workbench or the `agent` tool could not make says why, or that the Session may have received it instead of asking to send again; a tool call or `!` command while the Session starts or switches is refused with a notice instead of an internal state; a resume that cannot hand over says to run `/quit`, then `pd attach`, and one cancelled is a notice; an owned Agent whose extension fails names each extension on a line of its own.
- A message typed while the Session is still starting or switching goes back to the editor with a notice, as Pi does during its own startup, instead of an error that dropped it.
- The `agent` and `program` tools add usage guidelines to the system prompt again.
- From Pi 1.11, the model's direct call of a tool only `program` scripts reach says to call it from a program script, as codemode's does, instead of "Tool X not found".
- `send`'s `deliverAs` says when to use each delivery. An owned Agent takes the steers waiting for its next model call together, whatever the user's `steeringMode`, and a root Agent loaded again takes consecutive writes and steers kept for it from one sender as one message; each followUp still gets a turn of its own.
- With `messageUser`, the Pi terminal hides a main Agent's regular text, keeping thinking, errors, and tool calls, and the workbench preview hides it during a running turn too.
- The workbench, host, and daemon processes are named `pi-agents`, `pi-agents-host`, and `pi-agents-daemon` instead of `node`.
- A root Agent woken by a message runs the Pi its sender runs, or the Pi of a later Session when the sender's is out of date.
- An input from an owned Agent's owner notes that the owner receives its final answer, so it is not sent twice.
- Results that reach a running root Agent wait for its next turn boundary and arrive there together as one message, in order of arrival, instead of one model request each under `steeringMode: "one-at-a-time"`; the user's own messages and setting are untouched.
- An owned Agent's input no longer ends while a command it awaits runs in the background (moved there past pi-exec's time limit), and an answer from a later run no input waits for reaches the owner instead of staying in the Agent's Session.
- New Agents, owned, disowned, or a Program's, get UUIDv7 Session IDs, as Pi's own Sessions do, so clients that date a Session by its ID, as the ChatGPT app's visualizations, work in them; Agents whose IDs share a time prefix show longer short IDs. Existing Agents keep their IDs.
- The workbench labels a Session without a name or title by its short ID instead of the first 8 characters of its ID.
- With `messageUser`, "You have sent the user N messages" counts every tool's successful result whose `details.toUser.text` is a string, as a client's own tool for reaching the user gives, not only `message_user`'s.
- An owned Agent's prompt cache is kept warm while it runs, no longer for up to 30 minutes after its turn; `cacheWarming: "off"` stays off.
- The errors of `agent` and `program`, and of a script's `agent()` and `send()`, take the wording of Pi's other tools, such as `` `name` and `message` are required for `spawn`. ``, `` `cwd` is only valid for `spawn`. `` instead of `send does not accept: cwd`, and `` `target` must name one Agent for `read`. ``. Their texts put what the model types verbatim in backticks: action names, fixed values such as `followUp` and `fresh`, and `agent()` and `send()`. The input limit's error says to interrupt an Agent, a send to a root Agent whose call is aborted fails with `Operation aborted`, and the `agent` description gives its limits without backticks.

### Fixed

- A host, the daemon, and a woken root Agent start with the Node on `PATH` when the Node of the process starting them no longer starts, as after an upgrade removed a library it links; while it starts, they keep it, so a copy of Node named after its program keeps its name.
- A write to a Session that is exiting reports it offline instead of "Server is closing".
- `pd` finds Pi when `pi` on PATH is a script that starts it, as with the official installer, Nix, or a user's own wrapper, at once when `PI_PACKAGE_DIR` names Pi's package; it remembers Pi's answer for a day, until that package is gone, or until a session of another Pi has started.

## [0.8.1] - 2026-12-16

### Fixed

- Add `promptSnippet` to `message_user` so it appears in the system prompt's tool list, and tighten its tool description.

## [0.8.0] - 2026-12-12

### Added

- Pi 1.9.0 and 1.10.0 support: `program` lists the tools scripts can call in a `program` system prompt section of each Agent's prompt, as Pi's own `codemode` lists them in its `codemode` section, gives scripts the tools' guidelines, and supports Pi 1.10.0's 5-argument `createCodemodeSection` and pending namespaces. pi-agents checks the Pi internals it uses before it patches any, and names a missing one.
- A Program's `models.*` usage in the background, moved there, or run by `/program` is recorded in its caller's Session as `program` usage, one entry per model, which the footer and `/session` count; an owned Agent passes it on to its owner as it passes on `subagent` usage. In the foreground, its tool result already carries it.
- Owned and nested Agents' usage rolls up to the owner and root Session.
- `agent`'s `read` returns the latest entries of a visible Agent's conversation, or with `entryId` one entry in full, also while it works.
- `messageUser` (default `false`): when on, a main Agent speaks to the user only through `message_user`, whose result carries what it said as `details.toUser`; it shows as its reply, and the workbench preview folds the rest of a turn.
- With `messageUser`, an Agent's message, notification, or result that wakes the main Agent ends with when the user last wrote and how many messages it has sent them since; its `details.notes` lists the note, for clients to leave out.
- Sending a `followUp` to a root Agent whose turn is in progress reports that it is queued.

### Changed

- The main Agent reports an Agent's result only when the user must decide, something they need failed, or it is what they asked for, and says nothing for the rest.
- `npm run test:min-pi` runs the tests on Pi 1.2.0, the lowest release pi-agents supports, beside the latest one that `npm test` and the type check use.
- **Breaking:** `agent`'s `abort` action is `interrupt`, its result `Agent <name> (<id>) interrupted.` with details `{ id, interrupted }`, and a Program Agent handle's `abort()` is `interrupt()`.
- **Breaking:** Outcomes: `agent-result` is `completed`, `failed`, or `cancelled` instead of `aborted`; `program-result` and Program states are `succeeded`, `failed`, or `cancelled` instead of `completed` and `stopped`. Timeouts, and inputs and Programs that end because their caller went offline or its process exited, are `failed`; only a stop by the user or the owner is `cancelled`, and its result ends with `Cancelled by the user.` or `Cancelled by its owner.` A `send()` timeout shows its call as `error`. Sessions keep the old values they recorded.
- **Breaking:** An Agent whose turn ended is `waiting` while Agents it owns or its background Programs are still live, and a root that is not busy is `waiting` instead of `running` while its tree has live work.
- `wait` ends with `All awaited Agents have ended.` or `All awaited Programs have ended.` instead of `Wait completed.`, and names the rest as `Still running:` for Agents too. A failed Program names its Agent calls as `Agent calls made before the script ended`.
- The `agent` and `program` tools no longer add usage guidelines to the system prompt.
- `wait` of `agent` and `program` defaults to 300 seconds instead of 30.

### Fixed

- Drop owned MCP tools when they move off direct exposure, and read an entry's lines without the 200-line cap.
- Keep `message_user` active after tree navigation and preserve prompt marks and terminal spacing on its reply.
- Cache workbench previews, snapshot session locks, and fix preview seen-state tracking across turns and close.
- Create the session directory before writing branched sessions.

## [0.7.1] - 2026-12-03

- Publishes the changes of 0.7.0, which was not published.

## [0.7.0] - 2026-12-03

Not published; its changes ship in 0.7.1.

### Added

- Owned Agents can use their owner's MCP tools, with the same exposure, over the owner's connections.

### Changed

- An input from an Agent other than the recipient's owner notes `The sender does not see your answer; use send to reply` instead of `Reply with send`, and `deliverAs` describes `write` as for notes the recipient need not act on.
- A Program's input with a `schema` whose turn ends without `submit_result` reminds the Agent once before it fails.
- `list` previews a running, waiting, or queued Agent's latest tool call, as `name(argument=value, …)`, or text, unless its latest request is newer; `/tasks` shows tool calls the same way.
- `list` no longer prefixes answers with `answer:`.

### Fixed

- Recover host/daemon launch paths after Node or Pi runtime upgrades, and skip same-named directories when resolving executables on `PATH`.
- Align `codemode` globals and ANSI handling with Pi 1.7, and canonicalize lock paths.
- Fix scheduler `suspend`/`resume` races, `spawn` during shutdown, empty turn cancellation on `userQueue` withdrawal, `abort`-window `steer` queueing, and `wait` retry on transient notify failure.
- Preserve timed-out background Program results across shutdown and restart, isolate `/program` shutdown cleanup, prevent aborted foreground runs from moving to the background, and keep `program.code` after `restore`.
- Fix host PTY resize timing and post-exit `EBADF`, workbench disconnect and `preview` watcher leaks, split-chunk detach/alt-screen detection, RPC malformed-command handling, and `readLines` frame-size enforcement.

## [0.6.1] - 2026-11-11

- Publishes the changes of 0.6.0, which was not published.

## [0.6.0] - 2026-11-11

Not published; its changes ship in 0.6.1.

### Added

- `pd main --new` starts a new main Agent for the entry, which later `pd main` opens, and `pd main --id` prints the main Agent's Session ID, exiting with status 1 if there is none, so that programs need not read `main.json`.
- Before creating an Agent's Session, pi-agents emits `agent:spawn` on `pi.events`, through which an extension can add entries to the Session, change its working directory, or refuse it.

### Changed

- Pi 1.2.0 or later is required; on older Pi, pi-agents does not load and reports the version it needs.
- The detach key is Pi's `app.suspend` keybinding; the `pi-agents.detach` keybinding is gone.
- The busy query on `pi.events` is renamed from `busy:query` to `session:busy`, and a detached Session in a host no longer exits for idleness while an extension answers it as busy.
- An owned Agent runs in its owner's pi-exec environment, and disowning in one is refused, only with a pi-exec that answers `agent:spawn`; update pi-exec with pi-agents.
- `list` previews an idle Agent with its latest answer, and other Agents with their latest input.
- A failed `send` to another root Agent says what happened and, where the sender can act, what to do, such as `reviewer (01a1c823) is offline, and a write does not start it. Send an input instead.`
- `program list` gives each Program's ID and state in its details, and `No Programs.` past the last page.
- `/program` without a path shows its usage as a notification.
- The daemon restarts for an update only once it is committed, or installed outside a git checkout, so uncommitted edits in the installed directory no longer restart it.

### Fixed

- `pd --mode rpc` sends a read, such as `get_state`, again once it reconnects to its Session, instead of failing it with `The Session stopped.` when its connection closes before the answer, as on a reload.
- A message another root Agent accepted is no longer lost when it exits before taking the message in; it is delivered once when it starts again.
- A message whose delivery is uncertain is sent again once, with the same ID, before `send` reports an error.
- An owner that went offline while its owned Agents had inputs gets one notification of them when it is loaded again.
- Pi that finds its Session in use at startup reports it and exits, without waiting on a Quit dialog.
- `pd --mode rpc --session <file>` joins the Session a Pi outside a host holds, or reports it in use, without starting another host.
- Pi no longer crashes with `This extension ctx is stale` after a reload whose Session failed to tell the workbench it ended.
- `pd --session <file>` and `pd main` attach to the host running the Session even when the host names its file by another path, as through a symlink, instead of starting a Pi that exits because the Session is in use.
- Dialogs, such as `/tasks`, open in the attached terminal after an owned Agent has started, and are cancelled once the terminal detaches.
- An owner's Session file grows by one small entry per input change, instead of a copy of all its owned Agent's inputs and results.
- An offline root Agent whose Session file is reachable by two paths, as through a symlinked session directory, is listed once and found by its ID, instead of twice with `matches several Agents`; main Agents and running hosts are recognized by either path.
- Background Programs stopped because their caller went offline, or whose process exited, are reported in one write when the caller is loaded again, as owned Agent inputs are.
- An input that ended while a `wait` held its notification keeps its result when its owner goes offline, instead of reporting it as aborted, and the result is kept until the wait delivers it.
- A new input to an Agent whose aborted turn is still running waits for that turn to end, instead of starting a second turn beside it.
- Opening a Session in the workbench while it is still opening no longer opens it twice.

## [0.5.0] - 2026-11-06

### Added

- `list` shows each Agent's model as `--model` takes it, such as `anthropic/claude-opus-5-5:high`.

### Changed

- The workbench preview folds each finished turn into one rule before its last reply, such as `─── Worked for 1m 23s, 4 steps: bash, read ───`.
- A foreground Program still running after 120 seconds moves to the background, and its caller gets a notification when it ends.

### Fixed

- A message to a Session that is not running no longer fails when its Pi takes more than 10 seconds to start.
- A turn that answered another Agent's message with `send` stays out of Needs attention.
- A Session that quits normally is no longer marked failed in the workbench because its exit message was lost.
- The workbench, its preview, and `/tasks` stay responsive with large Session files.
- Connecting to a Session or daemon just as it starts no longer fails with `SOCKET_MODE`.
- A Program started right after others ended waits up to 5 seconds for their workers to exit, instead of failing at once.
- After Pi replaces itself with `execve`, as a restart does, its Sessions no longer fail with `EEXIST` on the lock files it held before.
- A message sent in `/tasks` while an Agent stops stays queued and goes with its next turn, as in Pi, instead of ending with the stopped turn.
- An owned Agent's Session is no longer left locked after its owner closes, so another Pi can open it.

### Removed

- `pd main` no longer reads the `main.json` that 0.4.0 wrote and starts a new main Agent instead; to keep the old one, change the file to `{"main": "<Session file>"}`.

## [0.4.1] - 2026-11-04

### Added

- `pd main --name <name>` opens a main Agent per name, so that each channel can have its own.

### Changed

- Inputs answered by the same turn share one notification.

## [0.4.0] - 2026-11-04

### Added

- `spawn` takes `disown`: a root Agent starts another root Agent it does not own, which replies with `send`.
- A Program's notification carries the result's images.

### Changed

- **Breaking:** `wait` only waits, for Agents and background Programs, and returns how it ended; results always arrive as notifications, also while waiting. The `history` parameter is removed.
- The notifications of what a `wait` waits for arrive together when it ends.
- `pd main` opens the main Agent from any directory, and starts one in `~` if there is none; `/new` in it starts a new main Agent.

## [0.3.0] - 2026-11-02

### Added

- `pd main` opens the main Agent: one Session you talk to, which hands your work to other Agents and reports back.

### Changed

- The task panel and `/tasks` show the same tree, including the Agents that Programs start.
- `/tasks` lists only the running background Programs of other Agents.
- The task panel shows a task's cost only once there is any.

### Fixed

- Under Pi 1.4.0, a Program starts at once even while background Programs wait on Agents.
- The task viewer scrolls, and renders only what changed.
- Terminal input that arrives just before detaching no longer leaks into the shell.
- The workbench preview labels custom messages by their type.

## [0.2.0] - 2026-10-15

### Added

- `pd -p`, `--mode json`, and `--mode rpc` run on the Session in its host, so several clients and an attached terminal can use one Session at once.
- `/program <file>` runs a saved Program; `/tasks` opens background Programs.
- `agent().send()` in Programs accepts a `timeout`.
- Program results list Agents' `send()` calls and name the calls still running when the script returned.
- `list` shows each Agent's latest request.
- The panel shows how long each task has run and what its replies cost.
- Agent messages queued in a Session are shown and kept; queued writes are labeled apart from steers.

### Changed

- `pd` and `pd --session-id` attach to a Session already running in a host and send it their messages.
- After a turn is stopped, messages from other Agents are held as writes until the next input from its user or owner.
- `wait` ends early when a steer arrives.
- Stopping a Program no longer notifies its caller.
- A detached Session exits after 10 idle minutes instead of 5.
- The workbench has clearer session groups, better preview scrolling and layout, and a configurable detach key.

### Fixed

- Compatibility with Pi 1.2, including `program` reaching MCP tools without the `codemode` extension.
- Hosted `pd -p` prints `/program` results and exits with 1 on a failed `/program` or a truncated reply, as Pi does.
- Shutdown no longer waits indefinitely for Agents still loading, and Program cleanup waits for tool calls left running.
- Messages to a Program's Agents go through their owner.
- Timers, connections, and signal handlers no longer leak in the viewer and the host extension.
- `pd` waits for a starting or exiting Pi instead of reporting the Session in use.

## [0.1.1] - 2026-10-10

### Fixed

- Removing an idle Session that runs in a detached host quits it instead of refusing.
- Previewing a Session in the workbench marks its latest turn as seen.

## [0.1.0] - 2026-10-10

Initial release.

### Added

- `agent` tool: start, message, wait for, list, and abort Agents that run in parallel in the background and notify their owner when done.
- `program` tool: run JavaScript that composes tool calls and Agents, in the foreground or in the background.
- Messaging between Agents, including root Agents in other Pi instances.
- Task panel showing each Agent's and Program's live work; `/tasks` hides or shows it.
- `/agents` opens an Agent in the tree to watch and talk to it.
- `pd`: start Pi in a host that keeps the Session running after the terminal detaches (`Ctrl+Z`, `/detach`); `pd attach <session>` attaches again.
- `pd agents` opens the workbench, which lists all Sessions with previews.
