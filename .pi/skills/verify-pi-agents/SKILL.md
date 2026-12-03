---
name: verify-pi-agents
description: "Verify pi-agents (pd CLI, background host/daemon, workbench TUI, and main/headless modes) in a disposable isolated environment using real processes and PTYs. Use when proving user-facing pi-agents behavior or validating changes end to end."
---

# Verify pi-agents

Run `bin/pd.mjs`, its background hosts, daemon, and workbench TUI against this checkout inside a disposable directory under `/tmp/pi-agents-verify-*`. Each run isolates `PI_AGENTS_STATE_DIR`, `PI_CODING_AGENT_DIR`, `PI_CODING_AGENT_SESSION_DIR`, `HOME`, and `XDG_*`, and loads `tests/fixtures/model.ts` (`agents-test/fake`), which replies `answer:<input>` offline. Read `features/README.md` before driving, then follow the matching recipe.

## Launch

Prerequisites: `pi` is on `PATH`, and repository dependencies (`@lydell/node-pty` and `@xterm/headless`) are installed in `node_modules`.

Initialize one disposable run directory per verification run:

```sh
HELPER=".pi/skills/verify-pi-agents/scripts/control-pi-agents.mjs"
INIT_JSON=$("$HELPER" init)
RUN_DIR=$(node -e "console.log(JSON.parse(process.argv[1]).runDir)" "$INIT_JSON")
EVIDENCE_DIR=$(node -e "console.log(JSON.parse(process.argv[1]).evidenceDir)" "$INIT_JSON")
```

Initialization succeeds when `init` prints JSON with `runDir`, `evidenceDir`, and `sessionDir`, and writes `$RUN_DIR/agent/settings.json` with this checkout's `src/index.ts` and `tests/fixtures/model.ts`. Hosts and the daemon start on demand when a command needs them. Commands such as `pd main --id` do not start a host or daemon.

## Doctor

Check the isolated run before the first drive and whenever a step fails:

```sh
"$HELPER" doctor --run "$RUN_DIR" --evidence doctor.json
```

`doctor` checks that `pi` resolves on `PATH`, `bin/pd.mjs` and `$RUN_DIR/agent/settings.json` exist, and `stateDir`, `runtimeDir`, and `sessionDir` differ from the host machine's defaults. It lists running hosts and the daemon in `$RUN_DIR`, removes stale host sockets via `listHosts`, and writes the report when `--evidence` is set.

The run is ready for the first drive when `doctor` exits `0` with `"ok": true` and `"isolated": true`. Stop if `"isolated"` is `false`.

## Drive

Run every `pd` invocation through `$HELPER` so child processes inherit the isolated environment.

Non-interactive CLI (`pd -p`, `pd --mode json`, `pd main --id`):

```sh
"$HELPER" cli --run "$RUN_DIR" --evidence headless/print.json -- -p "hello"
```

Interactive PTY (`pd`, `pd main`, `pd attach`, `pd agents`):

```sh
"$HELPER" pty --run "$RUN_DIR" --evidence host/detach.json \
  --step "wait:fake" \
  --step "key:ctrl-z" \
  --step "wait-exit" --
```

Supported `--step` values:
- `wait:<substring>`: wait up to `--timeout` ms (default 15000) for `<substring>` on the rendered xterm screen.
- `send:<text>`: write literal text to the PTY.
- `key:<name>`: send `enter`, `esc`, `space`, `tab`, `ctrl-c`, `ctrl-d`, `ctrl-z`, `up`, or `down`.
- `sleep:<ms>`: pause before the next step.
- `wait-exit`: wait for the `pd` process to exit.

Both `cli` and `pty` propagate non-zero child exit codes and exit `1` on timeouts, signals, or helper-initiated kills.

Inspect running hosts and the daemon in `$RUN_DIR`:

```sh
"$HELPER" hosts --run "$RUN_DIR" --evidence host/hosts.json
```

## Evidence

Proof files live under `$EVIDENCE_DIR` (default `/tmp/pi-agents-verify-evidence-<run-id>`), outside `$RUN_DIR`.

- Pass `--evidence` to `doctor`, `cli`, `pty`, and `hosts`.
- Copy verified files from `$RUN_DIR` (such as `.jsonl` session logs or `$RUN_DIR/state/main.json`) into `$EVIDENCE_DIR` before cleanup deletes `$RUN_DIR`.
- Report any skipped entry point with the unmet precondition.

## Cleanup

Always clean up after a run, including after failed attempts:

```sh
"$HELPER" cleanup --run "$RUN_DIR"
```

`cleanup` sends `SIGTERM` (then `SIGKILL` after 3 seconds) only to host and daemon PIDs discovered on `$RUN_DIR` sockets, deletes `$RUN_DIR`, and leaves `$EVIDENCE_DIR` intact (`"evidencePreserved": true`).
