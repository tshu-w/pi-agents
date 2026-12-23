import "./isolated.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixture, isolatedAgentDir } from "./helpers.mjs";

const agentDir = isolatedAgentDir();
const { pi, ai, EXTENSION, textOf, until, createSession, closeSession, execTool } = await import("./pi.mjs");

/** A root whose owned Agent calls `tool` and answers from what it sees. */
async function rootWith(t, tool, { slowAnswer = 0 } = {}) {
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ "pi-agents": { extensions: [fixture("awaited-extension.mjs")] } }));
	const cwd = mkdtempSync(join(agentDir, "cwd-")), rootSeen = [];
	rootSeen.state = { slowEnding: false };
	const route = async (context) => {
		const m = context.messages, first = textOf(m.find((x) => x.role === "user")?.content ?? ""), last = m.at(-1), lastText = textOf(last?.content ?? "");
		if (!first.startsWith("<agent-message ")) { rootSeen.push(lastText); return ai.fauxAssistantMessage("noted"); }
		if (last.role === "toolResult") {
			if (slowAnswer) await new Promise((resolve) => setTimeout(resolve, slowAnswer));
			return ai.fauxAssistantMessage("started it");
		}
		const done = lastText.match(/(SLOW-DONE|SERVER-EXITED)/);
		if (done) {
			// The run a finished command starts takes a while, so that an input can arrive meanwhile.
			rootSeen.state.slowEnding = true;
			await new Promise((resolve) => setTimeout(resolve, 600));
			return ai.fauxAssistantMessage(`final: ${done[1]}`);
		}
		if (/next task/.test(lastText)) return ai.fauxAssistantMessage("answer: next task");
		return ai.fauxAssistantMessage([{ type: "toolCall", id: "c", name: tool, arguments: {} }], { stopReason: "toolUse" });
	};
	const sessionManager = pi.SessionManager.create(cwd, join(cwd, "sessions"));
	const session = await createSession({ cwd, route, extensions: [EXTENSION, fixture("awaited-extension.mjs")], sessionManager, tools: ["agent", "slow", "serve"] });
	await session.bindExtensions({ mode: "print" });
	t.after(() => closeSession(session));
	await execTool(session, "agent", { action: "spawn", name: "h", message: "run it" }, { id: "spawn" });
	rootSeen.send = (message) => execTool(session, "agent", { action: "send", target: "h", message }, { id: `send-${message}` });
	rootSeen.interrupt = () => execTool(session, "agent", { action: "interrupt", target: "h" }, { id: "interrupt" });
	return rootSeen;
}

test("an Agent's input ends with the answer after a command it awaits in the background", async (t) => {
	const rootSeen = await rootWith(t, "slow");
	await until(() => rootSeen.some((s) => s.includes("agent-result")), "result", 15000);
	const results = rootSeen.filter((s) => s.includes("agent-result"));
	assert.equal(results.length, 1);
	assert.match(results[0], /final: SLOW-DONE/);
});

test("an answer after a command started in the background on purpose reaches the owner as a further result", async (t) => {
	const rootSeen = await rootWith(t, "serve");
	await until(() => rootSeen.filter((s) => s.includes("agent-result")).length >= 2, "two results", 15000);
	const results = rootSeen.filter((s) => s.includes("agent-result"));
	assert.match(results[0], /started it/);
	assert.match(results[1], /final: SERVER-EXITED/);
});

test("an input that arrives while a run no input started is going leaves that run's answer to be reported first", async (t) => {
	const rootSeen = await rootWith(t, "serve");
	await until(() => rootSeen.state.slowEnding, "the command's run", 15000);
	await rootSeen.send("next task");
	await until(() => rootSeen.filter((s) => s.includes("agent-result")).length >= 3, "three results", 15000);
	const results = rootSeen.filter((s) => s.includes("agent-result")).join("\n");
	assert.ok(results.indexOf("final: SERVER-EXITED") >= 0 && results.indexOf("final: SERVER-EXITED") < results.indexOf("answer: next task"), results);
});

test("stopping an input that awaits a command stops the command, so that its result reaches no later input", async (t) => {
	const rootSeen = await rootWith(t, "slow");
	await new Promise((resolve) => setTimeout(resolve, 300));
	await rootSeen.interrupt();
	await rootSeen.send("next task");
	await until(() => rootSeen.some((s) => s.includes("answer: next task")), "the next answer", 15000);
	await new Promise((resolve) => setTimeout(resolve, 2000));
	assert.equal(rootSeen.some((s) => s.includes("SLOW-DONE")), false);
});

test("stopping an input while its model still answers stops the command it just moved", async (t) => {
	const rootSeen = await rootWith(t, "slow", { slowAnswer: 800 });
	await new Promise((resolve) => setTimeout(resolve, 300));
	await rootSeen.interrupt();
	await rootSeen.send("next task");
	await until(() => rootSeen.some((s) => s.includes("answer: next task")), "the next answer", 15000);
	await new Promise((resolve) => setTimeout(resolve, 2000));
	assert.equal(rootSeen.some((s) => s.includes("SLOW-DONE")), false);
});

test("stopping an input after its awaited command's result came in, unread, drops that result", async (t) => {
	// The command ends at 1.5 s while the model's first answer takes 2.5 s.
	const rootSeen = await rootWith(t, "slow", { slowAnswer: 2500 });
	await new Promise((resolve) => setTimeout(resolve, 2000));
	await rootSeen.interrupt();
	await rootSeen.send("next task");
	await until(() => rootSeen.some((s) => s.includes("answer: next task")), "the next answer", 15000);
	await new Promise((resolve) => setTimeout(resolve, 1000));
	assert.equal(rootSeen.some((s) => s.includes("SLOW-DONE")), false);
});
