# `disown` and root Agents in Roam

pi-agents: `spawn(…, disown: true)` starts an independent root Agent the caller does not own; root Agents see the
other root Agents and message them with `send`; `list` and `read` cover them; `interrupt` and `wait` do not. There is
no quota and no loop guard. In Roam a root Agent is a session's main conversation.

## How it works

- **Server object** `Roots` (`roam/own.ts`, served in `roam/server.ts`): one per calling session (`{ session }`),
  admitted only to that session's own worker (`principal.kind === "worker" && principal.session === session`). The
  caller is the worker's principal, never an argument; the model's arguments never name who calls.
- **Who sees whom** (the rule): a root Agent sees every live, unarchived session that its session's creator (the
  person who made it: the `maker` row, else the owner) has an answer on now (`Things.answerOf` with the person's caller
  key). Checked again on every `send`, `read` page and `list`; a session the creator no longer sees (unshared, moved
  out of their reach, archived) is refused at the next call with "No visible Agent matches …".
- **spawn(disown)**: the server makes a session right beside the caller's (its parent workspace), as the creator
  (`by: person`), which needs their Editor there (Make of a session); then puts the message in front of its main
  agent. Its model is the one given, else the caller's (pi-agents' `initChildSession`; none: "Cannot spawn an Agent
  without a model."), its thinking level the one given, else the caller's; its folder `cwd` on the caller's machine,
  else the caller's own. A model whose provider is not offered at the new session (one living in the caller's session
  alone) refuses the make before anything is made. Refused for a fork or a non-root caller (pi-agents' words).
- **send**: `SessionControl.send` as the server, author `{ kind: "agent", session: caller, name: caller }` (Roam's
  sender block `<sender kind="agent" …>`, the name field carrying the session id), the message followed by pi-agents' "(The sender does not see your answer; use send to
  reply.)". followUp and steer as Roam's `whenBusy`. A `write` is refused: Roam places every input from another
  session as one that starts a turn, so it cannot reach a root Agent without waking it.
- **list**: the tree, then the other root Agents seen (name, running/idle). **read**: the root Agent's main
  conversation in full, as pi-agents reads a saved session, a page at a time, each page checked again.
- **interrupt / wait**: the caller's own tree only, as pi-agents.
- **Main conversation only**: only the session's main conversation reaches root Agents; another top-level one (an
  old main after `setMain`) sees its tree alone and may not disown.
- **A full session id** as `target` goes to the server as is (checked there) without reading the list, from the
  session's main conversation only.
- **Partial success**: a made session whose first message failed answers with its full id, saying whether the message
  was refused (send it again) or its outcome is unknown (it may still arrive: a queued message is not in `read`, so a resend may duplicate it); the spawn is not repeated (Roam's
  make takes no request id). A root `send` claims no queue state (Roam answers none).
- **Names**: two Agents of one name refuse with "Several Agents are named "x". Name the Agent by its id: a or b."

## Why not Roam's own rule

Roam decides what a session's agents reach by the agents' own role (Agent to agent: their network, the target's
inbox, or Admin there). A session's agents have a role in their own session only, so by that rule a root Agent would
see no other session and could make none (probed: `answerOf` for the agents is `null` at Pi and at a sibling session).
pi-agents' root Agents see every saved session of the user's Pi. Taking the creator's view matches that for one person,
and in a shared Pi never reaches past what that person may see themselves. The server reads and writes as itself only
after this check: its own reach (it reads every conversation) never widens it.

## Loop prevention

None, as pi-agents. Roam keeps one layer of its own: a person's Stop in a session withdraws and drops the other
sessions' agents' messages queued there.

## Not as pi-agents

- The sender block names the sender by its session id, not its name. pi-agents' root `name` is a short label given at
  spawn, an identifier; a Roam session's name defaults to an excerpt of its first message, usually an instruction,
  which the receiving model may follow (live test: a twin d2 spawned from it, then two sessions replying to each other).
  Roam keeps no mark of whether a name was given or taken from the first message (`standIn` is cleared once named), so
  given names cannot be told apart. `list` shows names, and `send` takes a name or an id.

- A shared Pi: a root Agent sees what its creator sees, more or fewer sessions than one person's machine.
- A write to a root Agent is refused (above).
- `read` reads the main conversation as the agent thing names it; a read across pages refuses once it changed.
- Make is checked against the creator's answer before `Things.makeWorkspace`, which records the creator but does not
  check them again in its commit: a role taken back between the two can still let one make through (no public entry
  makes as a person with their check).

## Agent to agent in the isolated instance

For the live test Roam's own `pi.agent-to-agent` is off in the isolated instance, so the model is taught one way:
`cd ~/Developer/pi-roam-plugins/.roam-cli && npx pi-roam plugin off pi.agent-to-agent --dir ../.dev-pi`.
Restore: `npx pi-roam plugin on pi.agent-to-agent --dir ../.dev-pi`.

## Tests

`roam/test/roots.test.ts` (one test server): the object answers its own worker only; a disowned session made by the
creator takes the spawn's message with the sender block and note, then sends and reads, a write and a fork refused;
a session the creator does not see is neither listed, sent to nor read, becomes visible once shared, and is refused
again at the next call once unshared; an Editor at the parent makes (maker row is theirs), a Viewer is refused; an old
main after `setMain` may not disown. Not tested: a move out of reach (the same check as unsharing).
