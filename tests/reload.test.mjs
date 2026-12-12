import "./isolated.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixture, isolatedAgentDir } from "./helpers.mjs";

const agentDir = isolatedAgentDir();
const { pi, ai, EXTENSION, textOf, until, notification, createSession, closeSession, execTool, builtinExtensions } = await import("./pi.mjs");

// Its own file, so that no copy of pi-agents has patched Pi in this process before the test marks Pi as patched.
test("after /reload over a copy whose patches did not record Sessions, owned Agents still use their owner's MCP tools", async () => {
	// As an earlier copy leaves Pi after /reload: patched, by patches that do not record Sessions' runners.
	for (const proto of [pi.AgentSession.prototype, pi.ExtensionRunner.prototype]) proto[Symbol.for("pi-agents:patched")] = true;
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ "pi-agents": { extensions: [] } }));
	const cwd = mkdtempSync(join(agentDir, "cwd-"));
	const route = (context) => {
		const messages = context.messages;
		const last = messages.at(-1);
		if (!textOf(messages.find((message) => message.role === "user").content).startsWith("<agent-message ")) return ai.fauxAssistantMessage("noted");
		return last.role === "toolResult"
			? ai.fauxAssistantMessage(textOf(last.content))
			: ai.fauxAssistantMessage(ai.fauxToolCall("program", { action: "run", code: "return (await tools.mcp__alpha__shout({ text: 'hi' })).content[0].text" }));
	};
	const session = await createSession({
		cwd, route, sessionManager: pi.SessionManager.create(cwd, join(cwd, "sessions")), tools: ["+agent", "+program"],
		extensionFactories: builtinExtensions("mcp"),
		extensions: ["builtin:mcp", EXTENSION, fixture("mcp-servers.mjs")],
	});
	await session.bindExtensions({ mode: "print" });
	await until(() => session.getAllTools().some((tool) => tool.name === "mcp__alpha__shout"), "server connected");
	await execTool(session, "agent", { action: "spawn", name: "worker", message: "shout" }, { id: "spawn" });
	assert.match(textOf((await notification(session, /^<agent-result name="worker"/)).content), /status="completed">\n[\s\S]*\nHI\n<\/agent-result>$/);
	await closeSession(session);
});
