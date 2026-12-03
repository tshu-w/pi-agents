# Workbench

The workbench (`pd agents`) lists root sessions tracked by the daemon, groups them by status, previews a session's conversation, attaches to a session, and exits without stopping background hosts.

## Sub-features

- `workbench-open`: open `pd agents` and connect to the isolated daemon.
- `workbench-groups`: display status group headers and seeded root sessions.
- `workbench-preview`: open the conversation preview pane with `Space` and close it with `Esc`.
- `workbench-attach`: attach to the selected session with `Enter` and detach back to the workbench with `Ctrl+Z`.
- `workbench-leave`: exit the workbench with `Ctrl+Z` while keeping background hosts alive.

## How to get to it (user POV)

- Run `pd agents` in a terminal.
- Press `Space` to preview the selected session, and `Esc` or `Ctrl+Z` to close the preview pane.
- Press `Enter` to attach to the selected session, and `Ctrl+Z` to detach back to the workbench.
- Press `Ctrl+Z` from the list view to exit the workbench while hosts keep running.

## Driving it with control-pi-agents

Preconditions: fresh `init` run with passing `doctor`.

- **Seed a root session.** Run `"$HELPER" cli --run "$RUN_DIR" --evidence workbench/seed.json -- main --name wb-demo -p "wb-hello"`. Exit code is `0` and stdout contains `answer:wb-hello`.
- **Verify listing, preview, attach, and exit.** Run:
  ```sh
  "$HELPER" pty --run "$RUN_DIR" --evidence workbench/open.json \
    --step "wait:1 needs attention" \
    --step "wait:wb-demo" \
    --step "key:space" \
    --step "wait:ctrl+o attach" \
    --step "wait:wb-hello" \
    --step "key:esc" \
    --step "wait:space preview" \
    --step "key:enter" \
    --step "wait:fake" \
    --step "key:ctrl-z" \
    --step "wait:Pi Agents" \
    --step "key:ctrl-z" \
    --step "wait-exit" -- agents
  ```
  Exit code is `0`. The transcript shows `wb-demo` under `Needs attention` (`1 needs attention`), the preview pane (`ctrl+o attach` and `wb-hello`), closing back to the list (`space preview`), attaching to the `fake` session, returning to `Pi Agents`, and a clean exit.
- **Confirm background host survived.** Run `"$HELPER" hosts --run "$RUN_DIR" --evidence workbench/hosts.json`. The `wb-demo` host is still running.

## Gotchas

- `pd agents` requires a TTY. Invoke it with `pty`, not `cli`.
- Do not press `Ctrl+D` to exit; `Ctrl+D` removes the selected session and stops an idle host. On empty input, `Ctrl+C` requires pressing twice within 1 second.
- Opening `pd agents` starts the isolated daemon inside `$RUN_DIR` if it is not running. `cleanup --run "$RUN_DIR"` stops both the daemon and all hosts.
