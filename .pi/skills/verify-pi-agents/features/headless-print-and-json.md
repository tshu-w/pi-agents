# Headless print and JSON modes

Headless modes send prompts to a hosted Pi session from the shell (`pd -p`) or stream JSONL events (`pd --mode json`), and continue the same session across calls while the host stays alive.

## Sub-features

- `headless-print`: send a prompt with `pd -p` and print the reply to stdout.
- `headless-continue`: continue the session with `pd -c -p` on the same running host.
- `headless-json`: stream JSONL session and message events with `pd --mode json -c -p`.
- `headless-persist`: write all turns to a `.jsonl` session file under `$RUN_DIR/agent/sessions/`.

## How to get to it (user POV)

- Run `pd -p "<prompt>"` in a project directory to start a new hosted session and print the answer.
- Run `pd -c -p "<prompt>"` to continue the most recent session in that directory.
- Run `pd --mode json -c -p "<prompt>"` to receive JSONL events on stdout.

## Driving it with control-pi-agents

Preconditions: fresh `init` run with passing `doctor`.

- **Print mode.** Run `"$HELPER" cli --run "$RUN_DIR" --evidence headless/print.json -- -p "hello-verify"`. Exit code is `0` and stdout contains `answer:hello-verify`.
- **Record host state.** Run `"$HELPER" hosts --run "$RUN_DIR" --evidence headless/hosts-1.json`. Output lists one host with a PID, `session.id`, and `session.file`.
- **Continue session.** Run `"$HELPER" cli --run "$RUN_DIR" --evidence headless/continue.json -- -c -p "second-turn"`, then run `"$HELPER" hosts --run "$RUN_DIR" --evidence headless/hosts-2.json`. Exit code is `0`, stdout contains `answer:second-turn`, and `hosts-2.json` shows the same host PID and `session.id`.
- **JSON mode.** Run `"$HELPER" cli --run "$RUN_DIR" --evidence headless/json.json -- --mode json -c -p "json-check"`. Exit code is `0`, every stdout line parses as JSON, and the stream contains `"type":"session"` and `answer:json-check`.
- **Preserve and check session file.** Copy the `session.file` path from `hosts-2.json` to `"$EVIDENCE_DIR/headless/session.jsonl"` before cleanup. Confirm the file is under `$RUN_DIR/agent/sessions/` and contains `hello-verify`, `second-turn`, and `json-check`.

## Gotchas

- `pd -p` starts a background host that stays alive until idle timeout; run `cleanup --run "$RUN_DIR"` when done.
- Passing `-c` in a directory with no prior session starts a new session instead of failing. Compare host PID and `session.id` across `hosts-1.json` and `hosts-2.json`.
- `--mode json` emits one JSON object per line, not a JSON array.
