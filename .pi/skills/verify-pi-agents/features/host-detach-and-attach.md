# Host detach and attach

Host detach and attach run Pi inside a background host, return control to the shell via `Ctrl+Z` or `/detach`, and reattach to the live session with `pd attach`.

## Sub-features

- `host-start`: start an interactive hosted Pi session with `pd`.
- `host-detach`: detach with `Ctrl+Z` or `/detach` while keeping the host alive.
- `host-attach`: reattach to the running host by session ID prefix with `pd attach <prefix>`.

## How to get to it (user POV)

- Run `pd` in a terminal to open an interactive hosted Pi session.
- Press `Ctrl+Z` or enter `/detach` to return to the shell while Pi keeps running.
- Run `pd attach <session-id-or-prefix>` to reattach to that session.

## Driving it with control-pi-agents

Preconditions: fresh `init` run with passing `doctor`.

- **Start and detach with `Ctrl+Z`.** Run:
  ```sh
  "$HELPER" pty --run "$RUN_DIR" --evidence host/detach.json \
    --step "wait:fake" \
    --step "send:detach-check" \
    --step "key:enter" \
    --step "wait:answer:detach-check" \
    --step "key:ctrl-z" \
    --step "wait-exit" --
  ```
  Exit code is `0` and `finalScreen` contains `Pi keeps running. To reattach: pd attach`.
- **Record running host.** Run `"$HELPER" hosts --run "$RUN_DIR" --evidence host/hosts-1.json`. Confirm one host is running, record its PID and `session.id` (`SID`), and take an 8-character prefix (`SID_PREFIX="${SID:0:8}"`).
- **Reattach by prefix and detach with `/detach`.** Run:
  ```sh
  "$HELPER" pty --run "$RUN_DIR" --evidence host/attach.json \
    --step "wait:answer:detach-check" \
    --step "send:/detach" \
    --step "key:enter" \
    --step "wait-exit" -- attach "$SID_PREFIX"
  ```
  Exit code is `0`, the screen shows `answer:detach-check`, and `finalScreen` contains `Pi keeps running. To reattach: pd attach`.
- **Confirm same host survived.** Run `"$HELPER" hosts --run "$RUN_DIR" --evidence host/hosts-2.json`. Output shows the same host PID and `SID` as `hosts-1.json`.

## Gotchas

- `pd attach` requires a TTY. Invoke it with `pty`, not `cli`.
- Wait for `fake` before typing so terminal startup finishes first.
- Detached hosts keep running until idle timeout; run `cleanup --run "$RUN_DIR"` after verifying.
