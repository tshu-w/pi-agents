import { AssistantMessageComponent, getMarkdownTheme, type ExtensionAPI, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { treeMetadata } from "./agents/registry.ts";
import { canonicalPath, type CanonicalPath } from "./roots/locks.mjs";
import { readMains } from "./roots/mains.mjs";
import { statePaths } from "./roots/paths.mjs";

export const MAIN_FLAG = "main";
const instructions = readFileSync(new URL("./main-agent.md", import.meta.url), "utf8").trim();

/**
 * A main Agent is a Session an entry of `main.json` names: `pd main --name <entry>` starts one with `--main=<entry>`,
 * and `/new` in it starts the next for the same entry. It gets the main Agent's instructions.
 */
const samePath = (a: CanonicalPath, b: CanonicalPath) => a === b;

/** The tool a main Agent speaks to the user with, as pi-domo's agents plugin's: its result's `details.toUser` is what it said. */
export const MESSAGE_USER_TOOL_NAME = "message_user";

function registerMessageUser(pi: ExtensionAPI): void {
	pi.registerTool({
		name: MESSAGE_USER_TOOL_NAME,
		label: "Message user",
		description: "Send the user a message, only when the user needs to hear from you. The rest of your output is a record of your work, not a message to the user.",
		parameters: Type.Object({ text: Type.String({ description: "What to say to the user" }) }),
		// Only a main Agent's Session has it.
		defaultActive: false,
		// What it says shows as an answer does, without a tool's frame or call.
		renderShell: "self",
		renderCall: () => new Container(),
		renderResult: (result, { isPartial }, _theme, context) => {
			const text = (result.details as { toUser?: { text?: unknown } } | undefined)?.toUser?.text;
			if (isPartial || typeof text !== "string") return context.isError ? new Text(result.content.map((part) => part.type === "text" ? part.text : "").join(""), context.outputPad ?? 1, 0) : new Container();
			const component = new AssistantMessageComponent(undefined, true, getMarkdownTheme(), undefined, context.outputPad);
			component.updateContent({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: Date.now() } as never);
			// As an answer, with its marks for moving between prompts, but the blank line before it is the tool's own.
			const render = component.render.bind(component);
			component.render = (width) => {
				const [blank = "", first, ...rest] = render(width);
				return first === undefined ? [] : [blank + first, ...rest];
			};
			return component;
		},
		async execute(_toolCallId, { text }) {
			if (!text.trim()) throw new Error("`text` must contain at least one non-whitespace character.");
			return { content: [{ type: "text", text: "Message sent." }], details: { toUser: { text } } };
		},
	});
}

const pad = (value: number) => String(value).padStart(2, "0");
const localTime = (at: number) => {
	const date = new Date(at);
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

/**
 * For an input no user wrote that wakes a Session, whose last turn ended with an answer, when the user last wrote and
 * how many messages the main Agent sent them since, as a note after it, as pi-domo's `turnLine`; or nothing.
 */
export function turnNote(branch: SessionEntry[]): string {
	const inputs = branch.filter((entry) => entry.type === "message" || entry.type === "custom_message");
	const before = inputs.at(-1);
	if (before?.type !== "message" || before.message.role !== "assistant" || before.message.stopReason === "toolUse") return "";
	const last = inputs.findLastIndex((entry) => entry.type === "message" && entry.message.role === "user");
	if (last < 0) return "";
	const sent = inputs.slice(last + 1).filter((entry) => entry.type === "message" && entry.message.role === "toolResult"
		&& entry.message.toolName === MESSAGE_USER_TOOL_NAME && !entry.message.isError
		&& typeof (entry.message.details as { toUser?: { text?: unknown } } | undefined)?.toUser?.text === "string").length;
	const since = sent ? ` You have sent the user ${sent} message${sent === 1 ? "" : "s"} since then.` : "";
	return `\n\n[User last wrote at ${localTime((inputs[last] as Extract<SessionEntry, { type: "message" }>).message.timestamp)}.${since}]`;
}

/** Registers the main Agent; its result gives the note an input no user wrote gets as it wakes a main Agent with `message_user`. */
export function registerMainAgent(pi: ExtensionAPI, messageUser = false): { wakeNote(ctx: ExtensionContext): string } {
	pi.registerFlag(MAIN_FLAG, { type: "string", description: "Start the main Agent of this entry (used by pd main)" });
	if (messageUser) registerMessageUser(pi);
	let main = false;
	// A main Agent's Session has `message_user`, unless `--exclude-tools` takes it out, which leaves it unregistered.
	const activateMessageUser = () => {
		if (!messageUser || !pi.getAllTools().some((tool) => tool.name === MESSAGE_USER_TOOL_NAME)) return;
		const active = pi.getActiveTools().filter((name) => name !== MESSAGE_USER_TOOL_NAME);
		pi.setActiveTools(main ? [...active, MESSAGE_USER_TOOL_NAME] : active);
	};
	pi.on("session_start", (event, ctx) => {
		main = false;
		if (treeMetadata(ctx)) return;
		// Absolute, as `pd main` compares it from other directories; a session directory may be relative.
		const current = ctx.sessionManager.getSessionFile();
		const file = current && path.resolve(current);
		const mains = readMains(statePaths().mainSession);
		const flag = pi.getFlag(MAIN_FLAG);
		const previous = event.reason === "new" && event.previousSessionFile !== undefined && Object.keys(mains).length > 0
			? canonicalPath(path.resolve(event.previousSessionFile))
			: undefined;
		const names = event.reason === "startup" && typeof flag === "string"
			? [flag]
			: Object.keys(mains).filter((name) => previous !== undefined && samePath(canonicalPath(mains[name]), previous));
		if (file && names.length > 0) {
			for (const name of names) mains[name] = file;
			const record = statePaths().mainSession;
			mkdirSync(path.dirname(record), { recursive: true, mode: 0o700 });
			const temporary = `${record}.${process.pid}`;
			writeFileSync(temporary, JSON.stringify(mains), { mode: 0o600 });
			renameSync(temporary, record);
		}
		const entries = Object.values(mains);
		if (file !== undefined && entries.length > 0) {
			const canonicalFile = canonicalPath(file);
			main = entries.some((entry) => samePath(canonicalPath(entry), canonicalFile));
		}
		activateMessageUser();
	});
	// Pi restores a branch's tools from its transcript as it moves there, which may leave `message_user` out.
	pi.on("session_tree", activateMessageUser);
	pi.on("before_agent_start", (event) => {
		if (main) event.systemPromptOptions.sections.main_agent = instructions;
	});
	return { wakeNote: (ctx) => messageUser && main && ctx.isIdle() ? turnNote(ctx.sessionManager.getBranch()) : "" };
}
