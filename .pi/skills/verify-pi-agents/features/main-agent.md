# Main agent

Main agent maintains persistent named agents (`main` by default, or `--name <entry>`) that open from any directory, report their session ID, and rotate with `--new`.

## Sub-features

- `main-default`: open the default `main` agent interactively with `pd main` in `HOME`.
- `main-start`: start a named main agent with `pd main --name <entry>` and record it in `main.json`.
- `main-id`: print a main agent's session ID with `pd main --name <entry> --id`, or exit `1` when missing.
- `main-reuse`: route `pd main --name <entry> -p` from another working directory to the same session ID.
- `main-new`: rotate the entry with `pd main --name <entry> --new` and update `main.json`.

## How to get to it (user POV)

- Run `pd main` in a terminal to open the default main agent interactively.
- Run `pd main --name <entry> -p "<prompt>"` to message a named main agent non-interactively.
- Run `pd main --name <entry> --id` to print its session ID.
- Run `pd main --name <entry> --new -p "<prompt>"` to start a new session for that entry.

## Driving it with control-pi-agents

Preconditions: fresh `init` run with passing `doctor`, and no `ops` entry in `$RUN_DIR/state/main.json`.

- **Default interactive main.** Run:
  ```sh
  "$HELPER" pty --run "$RUN_DIR" --evidence main-agent/default-interactive.json \
    --step "wait:fake" \
    --step "send:main-hello" \
    --step "key:enter" \
    --step "wait:answer:main-hello" \
    --step "key:ctrl-z" \
    --step "wait-exit" -- main
  ```
  Exit code is `0` and `finalScreen` shows the detach message. Run `"$HELPER" hosts --run "$RUN_DIR" --evidence main-agent/hosts.json` and confirm the `main` host `cwd` equals `$RUN_DIR/home`.
- **Missing entry.** Run `"$HELPER" cli --run "$RUN_DIR" --evidence main-agent/missing-id.json -- main --name ops --id`. Exit code is `1` and stderr contains `No main Agent for "ops"`.
- **Start named entry.** Run `"$HELPER" cli --run "$RUN_DIR" --evidence main-agent/start.json -- main --name ops -p "first-ops"`. Exit code is `0` and stdout contains `answer:first-ops`.
- **Query ID.** Run `"$HELPER" cli --run "$RUN_DIR" --evidence main-agent/id-1.json -- main --name ops --id`. Exit code is `0` and stdout is a UUID (`ID1`).
- **Reuse from another directory.** Run `"$HELPER" cli --run "$RUN_DIR" --cwd "$RUN_DIR/home" --evidence main-agent/reuse.json -- main --name ops -p "from-home"`, then run `"$HELPER" cli --run "$RUN_DIR" --evidence main-agent/id-reuse.json -- main --name ops --id`. Exit code is `0`, stdout contains `answer:from-home`, and the ID still equals `ID1`.
- **Rotate with `--new`.** Run `"$HELPER" cli --run "$RUN_DIR" --evidence main-agent/new.json -- main --name ops --new -p "fresh-ops"`, then run `"$HELPER" cli --run "$RUN_DIR" --evidence main-agent/id-2.json -- main --name ops --id`. Exit code is `0` and the new ID (`ID2`) differs from `ID1`.
- **Preserve and check `main.json`.** Copy `"$RUN_DIR/state/main.json"` to `"$EVIDENCE_DIR/main-agent/main.json"` before cleanup. Confirm it records both `main` and `ops`, and that `ops` points to a `.jsonl` file whose filename contains `ID2`.

## Gotchas

- `pd main` without `--name` runs in `HOME` (`$RUN_DIR/home` in the isolated run). `pd main --name <entry>` runs in the caller's working directory.
- Passing `--session` or `-c` with `--new` or `--id` exits with code `2`.
