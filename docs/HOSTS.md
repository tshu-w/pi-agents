# Hosted sessions

## 1. Overview

`pd` runs each Pi Session in a host of its own, so the Session keeps running after its terminal closes, and terminals, scripts, and other programs can use it at once. The workbench, opened with `pd agents`, shows the user's root Sessions in one terminal view: from it the user opens a Session, reads its latest result, or sends it a message.

Three kinds of process take part:

- **Host**: one per Session. It runs Pi's full TUI in a pseudo-terminal and relays it to whichever terminal is attached.
- **Daemon**: one per user. It tracks Sessions, delivers messages, and starts hosts.
- **Workbench**: the daemon's terminal view, opened with `pd agents`.

Every running root Session reports its state to the daemon. The daemon starts when a Session or the workbench first needs it, and exits soon after its last connection closes.

Files live in `${XDG_STATE_HOME:-~/.local/state}/pi/agents/`:

- `workbench.json`: seen marks and which Sessions are listed.
- `host.log`, `daemon.log`: logs.
- `main.json`: which Session is the main Agent of each entry name.
- `mailboxes/`: each Session's messages not yet in it, and inputs it sent that have not ended.
- `switches/`: each Session that exited to switch to updated code (§6), until it opens again.

Sockets and Session locks go in `$XDG_RUNTIME_DIR/pi-agents/`. When `XDG_RUNTIME_DIR` is unset (the default on macOS), they go in `runtime/` under the state directory.

## 2. Setup

Install `@tshu-w/pi-agents` globally and register the extension from that same copy so the `pd` command (also named `pi-agents`) and the extension stay on the same version. See [README.md](../README.md#install) for the install commands.

`pd` runs whichever `pi` is on `PATH`. Sessions started with plain `pi` also load the extension, but run outside hosts and end with their terminal.

## 3. Commands

- `pd [pi options]` starts Pi interactively in a new host and attaches the terminal. If the Session is already running in a host, `pd` attaches to it instead, sending it the messages as follow-ups and ignoring other options.
- `pd agents` opens the workbench.
- `pd attach <session>` attaches to a Session, starting it first if it is not running.
- `pd main [--name <name>] [pi options]` opens the main Agent for `<name>` (default `main`), which hands work to other Agents, from any directory; `/new` in it starts a new one.
  - `--new` starts a new main Agent for `<name>` even if it has one; later `pd main` opens the new one.
  - `--id` prints the main Agent's Session ID and does not open it; with none for `<name>`, it reports that on stderr and exits with status 1.
  - Neither takes the options that choose a Session, such as `-c` or `--session`.
- `--no-session` starts and package commands (such as `pd install` and `pd update`) run Pi directly.

A host keeps the options and environment of the process that started it, as Pi reads them only at startup.

A Session running outside a host still appears in the workbench, but can be attached only after it exits.

### Non-interactive modes

Non-interactive starts (`-p`, `--mode json`, `--mode rpc`, and piped stdin) run on the hosted Session, so multiple clients and an attached terminal can share one Session at once. Their commands act on that Session; for example, `abort` stops whichever turn is running. Differences from plain Pi:

- **Dialogs**: not sent to non-interactive clients. A dialog waits while a terminal is attached and is cancelled otherwise.
- **Output**: extensions see interactive mode, so extension stdout does not reach non-interactive clients. `/program` prints as with `pi -p`.
- **Session switching**: `new_session`, `switch_session`, `fork`, and `clone` move only the calling client to the other Session.
- **`-p` and `--mode json`**: wait until the Session is idle, then run their messages back to back. Their output covers their own turns, including input other clients add to them.
- **Signals**: `SIGINT`, `SIGTERM`, or `SIGHUP` (from Ctrl+C, `kill`, or a closed terminal) causes `-p` and `--mode json` to withdraw unstarted prompts and stop their running turn, including input other clients added to it. `SIGKILL` leaves the turn running.
- **RPC clients**: ending an RPC client leaves its turn running. If its Session stops, the client reopens it and resends reads still waiting for an answer and commands refused during a switch to updated code (§6); other requests waiting for an answer fail.

## 4. Attach and detach

Only one terminal is attached at a time. A new terminal takes over, and the previous one is told how to reattach.

On attach, the host restores Pi's screen and the terminal modes Pi has set. Pi detects the colors and keyboard protocol of the first terminal that attaches, as it would without a host.

Closing the window, pressing `Ctrl+Z` (`app.suspend`), or running `/detach` detaches. The Session keeps running, and the terminal prints:

```text
Pi keeps running. To reattach: pd attach <session>
```

A host disables Pi's suspend.

A detached Session exits after 10 minutes with no live work in its tree, no extension answering `session:busy` ([SPEC.md §9](SPEC.md#extension-events)) as busy, and no `pd --mode rpc` connected; one out of date exits after 5 minutes instead, even with `pd --mode rpc` connected (§6). A message to a Session that is not running starts it in a host, detached.

## 5. Workbench

The list shows running Sessions, Sessions that ran without a terminal (started here, woken by a message, or detached), Sessions opened here, and Sessions with an unseen turn. Older Sessions are reached with `/resume`.

Each row shows a root Session's name and what it did last. The name is the Session name, or else the first line of its first message. While the Session works, the row shows the running tool; otherwise, the start of its last reply. Running owned Agents and Programs are counted, as in `3 agents running`. A main Agent is always listed, first in its group, with its name highlighted.

Rows are grouped by state, newest first in each group:

- **Needs attention**: a dialog waiting for the user, or an unseen finished turn. An unseen turn is excluded if it answered another Agent's message with `send` and did not fail. A turn that failed after Pi's retries, or a host that exited abnormally, is marked failed.
- **Working**: the Session or its tree has live work.
- **Completed**: everything else.

While a Session works, its icon spins. Otherwise the shape tells whether Pi is still running (`●`) or has exited (`○`), and the color marks a finished (green) or failed (red) turn, or a dialog waiting for the user (yellow). The header shows Pi's logo, the size of each group, and key hints.

A turn counts as seen once it has been shown in an attached terminal or a preview. Sessions from before the workbench start out seen. A Session that holds its lock but is not reporting to the daemon, as while its Pi exits, shows as unknown (`?`).

### Keys

| Key | Action |
|---|---|
| `Enter` (`tui.select.confirm`) | Attaches to the selected Session; detaching returns to the workbench |
| `Space` | Opens or closes the preview for the selected Session |
| `Ctrl+X` (`app.interrupt`) | Stops the current turn |
| `Ctrl+D` (`app.session.delete`) | Removes the selected Session from the list; quits an idle unattached host first, while other running Sessions must quit themselves. The file stays and `/resume` brings it back |
| `Ctrl+Z` (`app.suspend`) | Exits the workbench while keeping every Session running |

### Preview

`Space` shows the selected Session below the list: its conversation since the last compaction, without thinking. Each finished turn folds into one rule before its last reply, such as `─── Worked for 1m 23s, 6 steps: bash, read ───`. The preview follows the Session as it works, and the input keeps `@<session>` at its start so typed text goes to the previewed Session.

- `Ctrl+O` (`app.tools.expand`) attaches; `Enter` also attaches when no message is typed.
- Scrolling matches fullscreen mode; `↑`/`↓` (`tui.select.up`/`tui.select.down`) also scroll when no message is typed.
- `Esc` (`tui.select.cancel`) clears a typed message; when the input is empty, `Esc` or `Space` closes the preview. `Ctrl+Z` always closes the preview.

The input at the bottom:

- `@` on an empty input opens Pi's session picker. The chosen Session is selected in the list, and the input starts with `@<session>`; the text after it goes to that Session as a user message.
- `/resume` opens Pi's session picker over all directories, newest first, and attaches the chosen Session.
- `/quit` exits the workbench, as do `Esc` and `Ctrl+C` (`app.clear`) twice on an empty input.
- Any other text starts a new Session in the current directory with Pi's default settings, detached.

## 6. Upgrades

A host keeps running the version it started with until its Session exits. When the daemon sees a newer pi-agents version or its Node executable is removed, it restarts as soon as no message is being delivered, and Sessions reconnect to the new daemon.

A Session is out of date once its Pi, the code of an extension it loaded, or its Node has changed:

- **Pi**: its package directory holds another version of Pi or none, or the latest Session to start ran another version from another directory.
- **Extensions**, pi-agents among them: another commit checked out in an extension's git checkout, or, for an extension in a directory of a larger checkout, a commit that changes that directory; for an npm package, another version. Uncommitted changes do not count, nor do skills, prompt templates, or extensions in loose files outside git and npm.
- **Node**: the Node executable it runs is gone, as after an upgrade. Only its own file counts, not the libraries it links.

A detached Session that is out of date exits after 5 minutes with no turn or `!` command running, no pending input, no live work in its tree, no extension answering `session:busy` as busy, and no command or message on its way in. A connected `pd --mode rpc` no longer keeps it running; the client opens the Session again with the `pi` it found on `PATH` when it started, with the same Session file and ID. A command that reaches the Session as it exits is refused, and `pd --mode rpc` sends it again to the reopened Session; a `-p` or `--mode json` run that starts then fails with the refusal. An input from another Agent or the workbench is delivered to the reopened Session; a write reports the Session offline. A Session with a terminal attached does not switch: pi-agents shows a warning once for a new Pi and a notice once for updated extensions (Pi may add its own warning after a failed tool call), each named by its `package.json` name or else its directory, both saying to run `/quit`, then `pd attach <id>`; none for a Node that is gone; and the Session switches after the terminal detaches. A Session not yet saved to its file does not switch. A root Agent whose Pi is out of date starts the root Agents it wakes with the other Pi.

Each switch adds a line to `host.log` once the Session has opened again: why it switched, how long it took to open again, and how many background commands its exit stopped, as `[pi-agents] Session <id> switched to updated code (<reason>) in 1.6s; stopped 1 background command.`

Known limitations: a `pd --mode rpc` from an older pi-agents version reports a command refused during a switch as failed, with the refusal as its error; a `pd --mode rpc` that starts just as its Session exits may stop with "Pi stopped before the Session was ready", and a new one opens the Session again; a `!` command an extension runs itself, not through Pi, keeps the Session from switching only if that extension answers `session:busy` as busy; two updated extensions with the same name appear once in the notice.

## 7. Platform

macOS and Linux.

## Not in this version

Attaching several terminals to one Session, Sessions on other machines, model-written summaries, and a confirmation before quitting while work is running. Keeping Sessions alive across host crashes and reboots needs a durable runtime, which [Pi Durable](https://earendil.com/posts/pi-durable/) explores.
