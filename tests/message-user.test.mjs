import "./isolated.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

const agentDir = mkdtempSync(join(tmpdir(), "pi-agents-home-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.on("exit", () => rmSync(agentDir, { recursive: true, force: true }));
const { pi, ai, EXTENSION, createSession, notification, textOf } = await import("./pi.mjs");
const { turnNote } = await import("../src/main-agent.ts");
const { statePaths } = await import("../src/roots/paths.mjs");

/** What owned Agents' models were asked. */
const childContexts = [];

/** A Session with `messageUser` as given, the main Agent's when `main`, whose model calls message_user once. */
async function start({ messageUser, main, excludeTools }) {
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ "pi-agents": { messageUser } }));
	const cwd = mkdtempSync(join(agentDir, "cwd-"));
	const sessionManager = pi.SessionManager.create(cwd, join(cwd, "sessions"));
	const mains = statePaths().mainSession;
	mkdirSync(dirname(mains), { recursive: true });
	writeFileSync(mains, JSON.stringify(main ? { main: sessionManager.getSessionFile() } : {}));
	// An owned Agent, whose input is a message from its owner, answers; the main Agent tells the user once.
	const route = (context) => /^<agent-message /.test(textOf(context.messages.find((message) => message.role === "user")?.content ?? "")) ? (childContexts.push(JSON.stringify(context)), ai.fauxAssistantMessage("Child done"))
		: context.messages.at(-1).role === "toolResult" || context.messages.at(-1).role === "custom" ? ai.fauxAssistantMessage("Record of the work")
		: ai.fauxAssistantMessage(ai.fauxToolCall("message_user", { text: "It is done." }));
	const session = await createSession({ cwd, route, extensions: [EXTENSION], sessionManager, ...(excludeTools && { excludeTools }) });
	// Older Pi starts extensions again on a reload only with a binding such as onError.
	await session.bindExtensions({ mode: "print", onError: () => {} });
	return session;
}

test("with messageUser, the main Agent alone has message_user, whose result carries what it said as toUser", async () => {
	const close = async (session) => { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); session.dispose(); };
	const session = await start({ messageUser: true, main: true });
	assert.ok(session.getActiveToolNames().includes("message_user"));
	await session.prompt("hello");
	const result = session.messages.find((message) => message.role === "toolResult" && message.toolName === "message_user");
	assert.deepEqual([result.isError, result.details, result.content[0].text], [false, { toUser: { text: "It is done." } }, "Message sent."]);
	const definition = session.getToolDefinition("message_user");
	assert.equal(definition.description, "Send the user a message, only when the user needs to hear from you. The rest of your output is a record of your work, not a message to the user.");
	assert.equal(definition.parameters.properties.text.description, "What to say to the user");
	await close(session);
	for (const options of [{ messageUser: true, main: false }, { messageUser: false, main: true }, { messageUser: true, main: true, excludeTools: ["message_user"] }]) {
		const other = await start(options);
		assert.ok(!other.getActiveToolNames().includes("message_user"), JSON.stringify(options));
		await close(other);
	}
});

test("a main Agent keeps message_user after a reload turns it on and a move in the tree restores tools recorded before", async () => {
	const session = await start({ messageUser: false, main: true });
	await session.prompt("hello");
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ "pi-agents": { messageUser: true } }));
	await session.reload();
	await session.prompt("again");
	assert.ok(session.getActiveToolNames().includes("message_user"));
	const before = session.sessionManager.getEntries().find((entry) => entry.type === "message" && entry.message.role === "assistant");
	await session.navigateTree(before.id, { summarize: false });
	assert.ok(session.getActiveToolNames().includes("message_user"));
	await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	session.dispose();
});

test("an input no user wrote that wakes a main Agent with message_user says when the user last wrote and what it sent them since", async () => {
	const at = new Date(2026, 11, 11, 20, 46).getTime();
	const entry = (message) => ({ type: "message", id: String(Math.random()), parentId: null, timestamp: "", message: { timestamp: at, ...message } });
	const user = entry({ role: "user", content: "Do it" });
	const answer = entry({ role: "assistant", content: [], stopReason: "stop" });
	const told = entry({ role: "toolResult", toolName: "message_user", isError: false, details: { toUser: { text: "Done" } } });
	const calling = entry({ role: "assistant", content: [], stopReason: "toolUse" });
	assert.equal(turnNote([user, answer]), "\n\n[User last wrote at 2026-12-11 20:46.]");
	assert.equal(turnNote([user, calling, told, answer]), "\n\n[User last wrote at 2026-12-11 20:46. You have sent the user 1 message since then.]");
	assert.equal(turnNote([user, calling, told, calling, told, answer]), "\n\n[User last wrote at 2026-12-11 20:46. You have sent the user 2 messages since then.]");
	// Mid-turn, after the user's own input, or before the user wrote, nothing.
	for (const branch of [[user, calling, told], [user, answer, user], [answer]]) assert.equal(turnNote(branch), "");

	for (const messageUser of [true, false]) {
		const session = await start({ messageUser, main: true });
		await session.prompt("hello");
		const signal = new AbortController().signal;
		await session.getToolDefinition("agent").execute("spawn", { action: "spawn", name: "worker", message: "work" }, signal, undefined, session.extensionRunner.createToolContext("spawn", signal));
		const notified = await notification(session, /^<agent-result name="worker"/);
		const text = textOf(notified.content);
		// The note is listed as such, for clients to leave out.
		assert.deepEqual(notified.details.notes, messageUser ? [text.slice(text.lastIndexOf("\n\n") + 2)] : undefined);
		// An owned Agent does not have it.
		assert.ok(childContexts.length && childContexts.every((context) => !context.includes('"name":"message_user"')));
		if (messageUser) assert.match(text, /<\/agent-result>\n\n\[User last wrote at \d{4}-\d\d-\d\d \d\d:\d\d\. You have sent the user 1 message since then\.\]$/);
		else assert.match(text, /<\/agent-result>$/);
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
	}
});

test("message_user's reply sits in the terminal as an answer does, a blank line above", async () => {
	pi.initTheme("dark");
	const session = await start({ messageUser: true, main: true });
	const definition = session.getToolDefinition("message_user");
	const strip = (lines) => lines.map((line) => line.replace(/\x1b\[[0-9;]*m|\x1b\][^\x07]*\x07/g, "").trimEnd());
	const told = (text) => {
		const component = new pi.ToolExecutionComponent("message_user", "m1", { text }, {}, definition, { requestRender() {} }, session.cwd);
		component.updateResult({ content: [{ type: "text", text: "Message sent." }], details: { toUser: { text } }, isError: false });
		return strip(component.render(60));
	};
	const answer = (text) => {
		const component = new pi.AssistantMessageComponent(undefined, true, pi.getMarkdownTheme(), undefined, 1);
		component.updateContent({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: 0 });
		return strip(component.render(60));
	};
	assert.deepEqual(told("It is done."), answer("It is done."));
	// It keeps the mark that starts a prompt, for moving between them.
	const marked = new pi.ToolExecutionComponent("message_user", "m1", { text: "It is done." }, {}, definition, { requestRender() {} }, session.cwd);
	marked.updateResult({ content: [], details: { toUser: { text: "It is done." } }, isError: false });
	assert.ok(marked.render(60).some((line) => line.includes("\x1b]133;A\x07")));
	assert.deepEqual([...told("First."), ...told("Second.")], [...answer("First."), ...answer("Second.")]);
	await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	session.dispose();
});
