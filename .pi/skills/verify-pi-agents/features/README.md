# Feature recipes

Start each recipe from a fresh `init` and passing `doctor` run from `SKILL.md`, and run `cleanup` when finished.

- [Headless print and JSON modes](./headless-print-and-json.md): `pd -p`, `pd -c -p`, `pd --mode json`, and `.jsonl` session persistence. No extra preconditions.
- [Main agent](./main-agent.md): interactive `pd main`, `--name`, `--id`, `--new`, and `main.json` persistence. Precondition: no `ops` entry exists in `$RUN_DIR/state/main.json`.
- [Host detach and attach](./host-detach-and-attach.md): interactive `pd`, `Ctrl+Z`, `/detach`, host survival, and `pd attach` by session ID prefix. No extra preconditions.
- [Workbench](./workbench.md): `pd agents` grouped listing, preview pane, attaching from the workbench, and exiting with `Ctrl+Z`. Precondition: seed at least one root session (`wb-demo`) before opening `pd agents`.
