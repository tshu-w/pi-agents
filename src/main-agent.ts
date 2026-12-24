import { AssistantMessageComponent, getMarkdownTheme, type ExtensionAPI, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { localTime, treeMetadata } from "./agents/registry.ts";
import { canonicalPath } from "./roots/locks.mjs";
import { atomicWriteSync, readMains, statePaths } from "./roots/paths.mjs";
import { hookInteractiveMode } from "./ui/hide-text.ts";

export const MAIN_FLAG = "main";
export const MESSAGE_USER_TOOL_NAME = "message_user";
const instructions = readFileSync(new URL("./main-agent.md", import.meta.url), "utf8").trim();

export function turnNote(branch: SessionEntry[]): string {
	const inputs = branch.filter(e => e.type === "message" || e.type === "custom_message"), before = inputs.at(-1);
	if (before?.type !== "message" || before.message.role !== "assistant" || before.message.stopReason === "toolUse") return "";
	const last = inputs.findLastIndex(e => e.type === "message" && e.message.role === "user");
	if (last < 0) return "";
	// Any tool's successful result with `details.toUser` is a message to the user, as a client's own tool's is.
	const sent = inputs.slice(last + 1).filter(e => e.type === "message" && e.message.role === "toolResult" && !e.message.isError
		&& typeof (e.message.details as { toUser?: { text?: unknown } } | undefined)?.toUser?.text === "string").length;
	return `\n\n[User last wrote at ${localTime((inputs[last] as Extract<SessionEntry, { type: "message" }>).message.timestamp)}.${sent ? ` You have sent the user ${sent} message${sent === 1 ? "" : "s"} since then.` : ""}]`;
}

export function registerMainAgent(pi: ExtensionAPI, messageUser = false): { wakeNote(ctx: ExtensionContext): string } {
	pi.registerFlag(MAIN_FLAG, { type: "string", description: "Start the main Agent of this entry (used by pd main)" });
	if (messageUser) {
		pi.registerTool({
			name: MESSAGE_USER_TOOL_NAME, label: "Message user",
			description: "Send a message to the user. Regular text output is internal and not shown to the user.",
			promptSnippet: "Send the user a message",
			parameters: Type.Object({ text: Type.String({ description: "What to say to the user" }) }),
			defaultActive: false, renderShell: "self", renderCall: () => new Container(),
			renderResult: (result, { isPartial }, _theme, ctx) => {
				const text = (result.details as { toUser?: { text?: unknown } } | undefined)?.toUser?.text;
				if (isPartial || typeof text !== "string") return ctx.isError ? new Text(result.content.map(p => p.type === "text" ? p.text : "").join(""), ctx.outputPad ?? 1, 0) : new Container();
				const c = new AssistantMessageComponent(undefined, true, getMarkdownTheme(), undefined, ctx.outputPad);
				c.updateContent({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: Date.now() } as never);
				const render = c.render.bind(c);
				c.render = width => { const [blank = "", first, ...rest] = render(width); return first === undefined ? [] : [blank + first, ...rest]; };
				return c;
			},
			async execute(_id, { text }) {
				if (!text.trim()) throw new Error("`text` must contain at least one non-whitespace character.");
				return { content: [{ type: "text", text: "Message sent." }], details: { toUser: { text } } };
			},
		});
	}
	// In the terminal, a Session with message_user active shows the user only what it says there. Hooked before any
	// session_start, which a reload rebuilds the transcript before.
	if (messageUser) hookInteractiveMode();
	let main = false;
	const activate = () => {
		if (!messageUser || !pi.getAllTools().some(t => t.name === MESSAGE_USER_TOOL_NAME)) return;
		const active = pi.getActiveTools().filter(n => n !== MESSAGE_USER_TOOL_NAME);
		pi.setActiveTools(main ? [...active, MESSAGE_USER_TOOL_NAME] : active);
	};
	pi.on("session_start", (event, ctx) => {
		main = false;
		if (treeMetadata(ctx)) return;
		const current = ctx.sessionManager.getSessionFile(), file = current && path.resolve(current);
		const record = statePaths().mainSession, mains = readMains(record), flag = pi.getFlag(MAIN_FLAG);
		const previous = event.reason === "new" && event.previousSessionFile !== undefined && Object.keys(mains).length > 0 ? canonicalPath(path.resolve(event.previousSessionFile)) : undefined;
		const names = event.reason === "startup" && typeof flag === "string"
			? [flag] : Object.keys(mains).filter(n => previous !== undefined && canonicalPath(mains[n]!) === previous);
		if (file && names.length) {
			for (const n of names) mains[n] = file;
			atomicWriteSync(record, JSON.stringify(mains));
		}
		const entries = Object.values(mains);
		if (file !== undefined && entries.length) {
			const canon = canonicalPath(file);
			main = entries.some(e => canonicalPath(e) === canon);
		}
		activate();
	});
	pi.on("session_tree", activate);
	pi.on("before_agent_start", ev => { if (main) ev.systemPromptOptions.sections.main_agent = instructions; });
	return { wakeNote: ctx => messageUser && main && ctx.isIdle() ? turnNote(ctx.sessionManager.getBranch()) : "" };
}
