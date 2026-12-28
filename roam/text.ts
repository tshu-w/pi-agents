// Every text the model reads, in one place: pd's and pi-agents' words where they hold in Roam; each one changed for
// Roam is listed in docs/texts-pending.md.

/** How many inputs an Agent tree runs at once, and has outstanding (the user's pi-agents settings). */
export const DEFAULT_LIMITS = { maxConcurrent: 7, maxOutstanding: 16 };
/** `wait`'s timeout in seconds (pi-agents'). */
export const WAIT_TIMEOUT = { default: 300, min: 10, max: 3600 };
export { type WaitEnd, waitText } from "../core/wait-text.ts";
/** `list`'s page, as its description says it. */
export const LIST_LIMIT = { default: 20, max: 200 };

export const description = (maxConcurrent: number, maxOutstanding: number) =>
	`Create, message, and coordinate Agents. \`spawn\` creates an Agent and sends its first input; \`send\` sends an input or a write to a visible Agent; \`wait\` waits for owned Agents to finish; \`list\` finds visible Agents; \`read\` reads a visible Agent's conversation; \`interrupt\` stops an owned Agent's current turn and queued inputs while keeping it available. An Agent is owned by its spawner unless spawned with \`disown\`. When an owned Agent finishes an input, its owner receives a notification with the result. A disowned Agent is an independent root Agent that replies to its spawner with \`send\`. Owned Agents under the same root share ${maxConcurrent} execution slots and a limit of ${maxOutstanding} inputs that have not ended. Inputs that start a new turn queue when all slots are busy; new inputs are rejected at the input limit.`;

export const PARAMS = {
	action:
		"Operation and applicable parameters: `spawn(name, message, cwd?, context?, model?, thinkingLevel?, disown?)`, `send(target, message, deliverAs?)`, `wait(target?, timeout?)`, `list(query?, state?, limit?, offset?)`, `read(target, limit?, offset?, entryId?)`, or `interrupt(target)`.",
	name: "Name of the new Agent for `spawn`; unique among the session's Agents.",
	message: "Non-empty text for `spawn` or `send`.",
	cwd: "Working directory for `spawn` (default: the caller's current working directory).",
	context: "Context for `spawn` (default: fresh). `fresh` starts without the caller's conversation; `fork` snapshots it.",
	model: "Model for `spawn` as provider/modelId (default: the caller's model).",
	thinkingLevel:
		"Thinking level for `spawn`: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max` (default: the caller's level).",
	disown: "For `spawn`, start a root Agent the caller does not own (default: false).",
	target:
		"Agent ID, name, or unique ID prefix for `send`, `wait`, `read`, or `interrupt`. `wait` and `send` with `deliverAs='write'` also accept an array. When omitted for `wait`, selects all owned Agents with pending inputs.",
	deliverAs:
		"Delivery for `send` (default: followUp). `followUp`, for a new task: after the recipient's current turn ends, as a turn of its own. `steer`, to correct or add to its current work: after its current tool calls, before the next model call. `write`, for notes it need not act on: like `steer`, but does not wake an idle recipient and has no result.",
	timeout: `Maximum seconds for \`wait\` (default: ${WAIT_TIMEOUT.default}, min: ${WAIT_TIMEOUT.min}, max: ${WAIT_TIMEOUT.max}). Timeout does not interrupt Agents.`,
	query: "Search query for `list`, matching ID, name, cwd, summaries, and user messages. Case-insensitive; spaces mean AND; `|` means OR.",
	state: "State for `list`: `running` (processing an input), `waiting` (turn ended; resumes when its background work returns), `queued` (input awaiting a slot), or `idle` (nothing pending).",
	limit: `Maximum Agents returned by \`list\` or entries by \`read\` (default: ${LIST_LIMIT.default}, max: ${LIST_LIMIT.max}), or lines to read for \`read\` with \`entryId\` (default: all lines).`,
	offset:
		"Number of Agents to skip for `list` or of the latest entries for `read` (default: 0), or the line to start from for `read` with `entryId` (1-indexed, default: 1).",
	entryId: "Entry ID for `read`, to read that entry in full.",
} as const;

/** pi-agents' `promptGuidelines`, verbatim, as the `agent_guidelines` section. */
const USAGE = [
	"Use `agent(action='spawn', name=..., message=...)` for concrete, bounded work with a clear expected result.",
	"Keep each `agent` `spawn` message self-contained; use `context='fork'` only when the Agent needs the caller's conversation.",
	"For independent work, use `agent` to start the Agents in parallel, each with a non-overlapping responsibility.",
	"Use `agent(action='wait', ...)` only when your next step or answer depends on Agent results. Use one longer wait instead of repeated short polling.",
];
/** pi-agents' src/main-agent.md, its first three rules, verbatim: the session's main conversation's only, as there. */
const MAIN_RULES = [
	"Do quick read-only checks yourself; give other work to Agents.",
	"Reuse the Agent already on a topic, or spawn one where the work is.",
	"Don't wait for Agents; end your turn so the user can talk to you.",
];
const bullets = (lines: readonly string[]) => lines.map((line) => `- ${line}`).join("\n");
/** The `agent_guidelines` section: the usage lines, and in the session's main conversation the main agent's rules. */
export const GUIDELINES = bullets(USAGE);
export const MAIN_GUIDELINES = bullets([...USAGE, ...MAIN_RULES]);

/** A write to a root Agent: Roam places every input from another session as one that starts a turn. */
export const ROOT_WRITE = "A write cannot reach a root Agent without waking it. Use `followUp` or `steer`.";
/** A disowned Agent made whose first message was refused, or may or may not have gone in. */
export const rootFirstFailed = (agent: string, session: string, kind: "refused" | "unknown", why: string) =>
	kind === "refused"
		? `Agent ${agent} was started as session ${session}, but its first message was refused: ${why} Send it with \`send\` to ${session}.`
		: `Agent ${agent} was started as session ${session}, but whether its first message arrived is unknown: ${why} It may still arrive; its absence from \`read\` does not show it was lost.`;
/** Several Agents of one name: their ids, to name one (the sentence of `ambiguousProvider`). */
export const ambiguousName = (name: string, ids: readonly string[]) => {
	const listed = ids.length > 1 ? `${ids.slice(0, -1).join(", ")} or ${ids.at(-1)}` : ids.join("");
	return `Several Agents are named "${name}". Name the Agent by its id: ${listed}.`;
};

/** After an input from the Agent's owner (pi-agents' owner note). */
export const OWNER_NOTE = "The sender receives your final answer; do not also send it.";
/** After an input from a sender other than the owner, but a write (pd's `REPLY_NOTE`). */
export const REPLY_NOTE = "The sender does not see your answer; use `send` to reply.";
/** A note as the input carries it, after the message (Roam's inputs have no envelope for notes). */
export const noteBlock = (note: string) => `(${note})`;
/** Why an input was cancelled (pi-agents 684ad3d). */
export const CANCELLED_BY_USER = "Cancelled by the user.";
/** A turn that ended without an answer or a reason. */
export const NO_ANSWER = "The turn ended without an answer.";
/** `cwd` given to a caller that works in no folder. */
export const NO_FOLDER = "The caller has no working directory to resolve `cwd` from.";
/** A name Roam's registry already holds for another conversation of the session. */
export const nameTaken = (name: string) => `Name "${name}" is already used by another Agent of this session.`;

/** Several providers of one name have the model: their ids, to name one. */
export const ambiguousProvider = (name: string, model: string, ids: readonly string[]) => {
	const refs = ids.map((id) => `${id}/${model}`);
	const listed = refs.length > 1 ? `${refs.slice(0, -1).join(", ")} or ${refs.at(-1)}` : refs.join("");
	return `Several providers named "${name}" have ${model}. Name the provider by its id: ${listed}.`;
};

/** The sentence of Roam's `senders` section (harness/senders.ts, 1.10 and 1.11) that names its subagent send. */
const ROAM_SUBAGENT_SEND = "`pi__subagents__tools__send` is for questions and notes while you work, never the result.";
/**
 * Roam's `senders` text for a conversation offered `agent`: its subagent send named as `agent`'s; another text
 * (another Roam's) as it is.
 */
export const sendersFor = (text: string) =>
	text.replace(ROAM_SUBAGENT_SEND, "`agent` with `send` is for questions and notes while you work, never the result.");
