import "./isolated.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixture, isolatedAgentDir } from "./helpers.mjs";

const agentDir = isolatedAgentDir();
const { pi, ai, EXTENSION, textOf, until, createSession, closeSession, runtimeNode } = await import("./pi.mjs");

/** A root whose first request runs `hold` while messages arrive; it records what each request ends with. */
async function heldRoot(t) {
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ steeringMode: "one-at-a-time" }));
	const cwd = mkdtempSync(join(agentDir, "cwd-")), requests = [];
	const route = async (context) => {
		const tail = [];
		for (let i = context.messages.length - 1; i >= 0 && context.messages[i].role !== "assistant"; i--) tail.unshift(textOf(context.messages[i].content));
		requests.push(tail);
		return requests.length === 1 ? ai.fauxAssistantMessage([{ type: "toolCall", id: "h", name: "hold", arguments: {} }], { stopReason: "toolUse" }) : ai.fauxAssistantMessage(`ok${requests.length}`);
	};
	let open; globalThis.__holdGate = new Promise((resolve) => { open = resolve; });
	const sessionManager = pi.SessionManager.create(cwd, join(cwd, "sessions"));
	const session = await createSession({ cwd, route, extensions: [EXTENSION, fixture("hold-extension.mjs")], sessionManager, tools: ["agent", "hold"] });
	await session.bindExtensions({ mode: "print" });
	t.after(() => closeSession(session));
	const report = (k) => runtimeNode(session).receive(`<agent-result name="a${k}" id="0${k}" status="completed">\nresult${k}\n</agent-result>`, "steer", undefined, undefined, { results: [{ name: `a${k}`, id: `0${k}`, status: "completed", body: `result${k}` }] });
	return { session, requests, open, report };
}

test("reports that arrive while the root runs reach it together at its next request, whatever its steering mode", async (t) => {
	const { session, requests, open, report } = await heldRoot(t);
	// Idle, the first report wakes it at once; three more arrive while its tool runs.
	report(1);
	await until(() => requests.length >= 1, "first request");
	report(2); report(3); report(4);
	open();
	await until(() => !session.isStreaming && requests.length >= 2, "settled");
	await new Promise((resolve) => setTimeout(resolve, 200));
	assert.equal(requests.length, 2);
	const second = requests[1].join("\n");
	assert.ok(["result2", "result3", "result4"].every((r) => second.includes(r)), second);
	assert.ok(second.indexOf("result2") < second.indexOf("result3") && second.indexOf("result3") < second.indexOf("result4"), "in order of arrival");
	const notices = session.messages.filter((m) => m.role === "custom" && m.details?.results);
	assert.deepEqual(notices.map((m) => m.details.results.map((r) => r.name)), [["a1"], ["a2", "a3", "a4"]]);
});

test("the user's own interjections still follow the user's steering mode", async (t) => {
	const { session, requests, open } = await heldRoot(t);
	session.prompt("go");
	await until(() => requests.length >= 1, "first request");
	await session.steer("one"); await session.steer("two");
	open();
	await until(() => !session.isStreaming && requests.length >= 3, "settled");
	assert.equal(requests.length, 3, "one interjection per request under one-at-a-time");
});

test("reports that wait when the root is stopped or its Session ends arrive in order, as writes, without a model request", async (t) => {
	const { session, requests, open, report } = await heldRoot(t);
	session.prompt("go");
	await until(() => requests.length >= 1, "first request");
	report(2); report(3);
	const stopping = session.abort();
	// One that arrives while the turn stops still follows the two before it.
	report(4);
	open();
	await stopping;
	await until(() => !session.isStreaming, "stopped");
	await new Promise((resolve) => setTimeout(resolve, 200));
	const notices = session.messages.filter((m) => m.role === "custom" && m.details?.results);
	assert.deepEqual(notices.map((m) => [m.details.delivery, m.details.results.map((r) => r.name)]), [["write", ["a2", "a3", "a4"]]]);
	assert.equal(requests.length, 1, "no model request for them");
});

test("reports still waiting when the root's Session ends stay in it as writes", async (t) => {
	const { session, requests, report } = await heldRoot(t);
	session.prompt("go");
	await until(() => requests.length >= 1, "first request");
	report(2);
	await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	const entries = session.sessionManager.getEntries().filter((e) => e.type === "custom_message" && e.details?.results);
	assert.deepEqual(entries.map((e) => [e.details.delivery, e.details.results.map((r) => r.name)]), [["write", ["a2"]]]);
});

test("reports held when the root is stopped stay writes though an input arrives before they are delivered", async (t) => {
	const { session, requests, open, report } = await heldRoot(t);
	session.prompt("go");
	await until(() => requests.length >= 1, "first request");
	report(2);
	const stopping = session.abort();
	// An input clears the stop before the reports are delivered.
	runtimeNode(session).stopped = false;
	open();
	await stopping;
	await until(() => !session.isStreaming, "stopped");
	await new Promise((resolve) => setTimeout(resolve, 200));
	const notices = session.messages.filter((m) => m.role === "custom" && m.details?.results);
	assert.deepEqual(notices.map((m) => m.details.delivery), ["write"]);
	assert.equal(requests.length, 1);
});

test("a report that follows a stop with none held stays a write though an input arrives first", async (t) => {
	const { session, requests, open, report } = await heldRoot(t);
	session.prompt("go");
	await until(() => requests.length >= 1, "first request");
	const stopping = session.abort();
	runtimeNode(session).stopped = false;
	report(5);
	open();
	await stopping;
	await until(() => !session.isStreaming, "stopped");
	await new Promise((resolve) => setTimeout(resolve, 200));
	const notices = session.messages.filter((m) => m.role === "custom" && m.details?.results);
	assert.deepEqual(notices.map((m) => m.details.delivery), ["write"]);
	assert.equal(requests.length, 1);
});

test("reports that arrive over a stop, before and after a delivery, all stay writes", async (t) => {
	const { session, requests, open, report } = await heldRoot(t);
	session.prompt("go");
	await until(() => requests.length >= 1, "first request");
	report(2);
	const stopping = session.abort();
	runtimeNode(session).stopped = false;
	// One more after the last turn boundary delivered the first, before the run settles.
	const unsubscribe = session.subscribe((ev) => { if (ev.type === "agent_end") { unsubscribe(); report(3); } });
	open();
	await stopping;
	await until(() => !session.isStreaming, "stopped");
	await new Promise((resolve) => setTimeout(resolve, 200));
	const notices = session.messages.filter((m) => m.role === "custom" && m.details?.results);
	assert.ok(notices.every((m) => m.details.delivery === "write"), JSON.stringify(notices.map((m) => m.details.delivery)));
	assert.deepEqual(notices.flatMap((m) => m.details.results.map((r) => r.name)), ["a2", "a3"]);
	assert.equal(requests.length, 1);
});

test("reports over a stop of a model request in flight are written in order of arrival", async (t) => {
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ steeringMode: "one-at-a-time" }));
	const cwd = mkdtempSync(join(agentDir, "cwd-"));
	let requests = 0;
	const route = async (_context, options) => {
		requests++;
		await new Promise((resolve) => options?.signal?.addEventListener("abort", resolve, { once: true }));
		return ai.fauxAssistantMessage("", { stopReason: "aborted" });
	};
	const sessionManager = pi.SessionManager.create(cwd, join(cwd, "sessions"));
	const session = await createSession({ cwd, route, extensions: [EXTENSION], sessionManager, tools: ["agent"] });
	await session.bindExtensions({ mode: "print" });
	t.after(() => closeSession(session));
	const report = (k) => runtimeNode(session).receive(`<agent-result name="a${k}" id="0${k}" status="completed">\nresult${k}\n</agent-result>`, "steer", undefined, undefined, { results: [{ name: `a${k}`, id: `0${k}`, status: "completed", body: `result${k}` }] });
	session.prompt("go");
	await until(() => requests >= 1, "request");
	report(1);
	const unsubscribe = session.subscribe((ev) => { if (ev.type === "agent_end") { unsubscribe(); report(2); } });
	await session.abort();
	await until(() => !session.isStreaming, "stopped");
	await new Promise((resolve) => setTimeout(resolve, 200));
	const notices = session.messages.filter((m) => m.role === "custom" && m.details?.results);
	assert.deepEqual(notices.flatMap((m) => m.details.results.map((r) => r.name)), ["a1", "a2"]);
	assert.ok(notices.every((m) => m.details.delivery === "write"));
	assert.equal(requests, 1);
});
