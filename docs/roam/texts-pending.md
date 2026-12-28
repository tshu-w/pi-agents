# Model-facing texts: Roam vs pi-agents

Old = pi-agents `src/agents/tool.ts` (v0.8.1) verbatim, or pd where pi-agents has none. New = what the Roam plugin sends
(`roam/text.ts`, `roam/plugin.json`, `roam/README.md`). Principle (the user's): match pi-agents; drop only what is truly
absent; Roam-fixed points follow Roam without review. Everything not listed is sent verbatim.

## Needs a decision

None.

## Decided

- Write to a root Agent: "A write cannot reach a root Agent without waking it. Use `followUp` or `steer`." (Roam places
  every input from another session as one that starts a turn).
- Ambiguous Agent name: "Several Agents are named \"x\". Name the Agent by its id: a or b." (an id prefix keeps
  pi-agents' "matches several Agents").
- First message of a disowned Agent failed: "Agent x (id) was started as session <session>, but its first message was
  refused: <why> Send it with `send` to <session>." / "… but whether its first message arrived is unknown: <why> It may
  still arrive; its absence from `read` does not show it was lost."

- `cwd` without a working directory: "The caller has no working directory to resolve `cwd` from." (kept).
- Ambiguous provider name: "Several providers named \"x\" have <model>. Name the provider by its id: <id>/<model> or
  <id>/<model>." (`list` keeps showing names).
- Conversation gone: no text of its own; the input fails with the general "The turn ended without an answer.".
- `message_user` and its error: void (the main agent concept is removed).
- `disown`: the description's sentences, the `disown` parameter, `spawn(…, disown?)`, "Only an owned Agent can fork the caller's context." and "Only a root Agent can disown an Agent.", verbatim from pi-agents.

## Approved and applied

- Plugin description (`plugin.json`, README): "Hand work to agents that run in the background and report back."
- Section `agent_guidelines`, only where the model is offered `agent`: pi-agents' `promptGuidelines` (4 lines), and in the session's main conversation also `main-agent.md` rules 1–3 (as pi-agents gives `main-agent.md` to the main agent only), verbatim as "- " bullets; rule 4 dropped.
- R3, verbatim from pi-agents: the `wait` clause, `wait(target?, timeout?)`, `target` and `timeout` parameters, the wait results ("Nothing to wait for.", "All awaited Agents have ended.", "Wait timed out. Still running: …", "Wait interrupted by a new message. Still running: …"), and the limits 7/16 in the description.
- Roam's `senders` section: for the plugin's own Agents, its sentence "`pi__subagents__tools__send` is for questions and
  notes while you work, never the result." reads "`agent` with `send` is for questions and notes while you work, never
  the result."; the rest unchanged.

## Absent until built (dropped per the principle)

- `agent` description: "the Agent goes offline when its owner does" (Roam's server never takes an owner offline).
- The `tools` parameter was removed (user decision); the allowlist keeps `agent` internally, with no text.

## Roam-fixed (no review)

- Sender block: inputs carry `<sender kind="conversation" …/>`, the body, then the note in parentheses — "(The sender receives your final answer; do not also send it.)" / "(The sender does not see your answer; use `send` to reply.)"; writes carry no note; results come as `<sender kind="subagent" … outcome="answered|failed|stopped"/>` then the answer.
- Session-wide unique names: `name` says "unique among the session's Agents."; name taken: "Name \"x\" is already used by another Agent of this session."
- No environment parameter (Roam's location/model come from the session).
- Failure detail source: Roam's run outcome; without a reason pd's "The turn ended without an answer.", also for a removed conversation; a stop: "Cancelled by the user."
