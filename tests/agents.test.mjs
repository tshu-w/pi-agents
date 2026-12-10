import "./isolated.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { TreeScheduler } from "../src/agents/scheduler.ts";
import { deferred, hold, waitFor } from "../src/agents/wait.ts";
import { readMailbox } from "../src/roots/mailbox.ts";

const agentDir = mkdtempSync(join(tmpdir(), "pi-agents-home-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.on("exit", () => rmSync(agentDir, { recursive: true, force: true }));
const { pi, ai, EXTENSION, PI_PACKAGE, textOf, gate, until, createSession, notification, notificationsOf } = await import("./pi.mjs");

const bodyOf = (text) => text.startsWith("<agent-message ") ? text.split("\n").slice(1, -1).join("\n") : text;

/**
 * Starts a root Session whose model answers from its last message: owned Agents answer
 * `answer:<first input>`, and the root acknowledges notifications with plain text. While
 * `state.hold` is set, owned Agents count their turns in `state.busy` and answer once it opens,
 * or end when their turn is aborted unless `state.stuck` is set. `sessionFile` opens a Session that exists.
 */
async function startRoot(limits = {}, sessionFile) {
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ "pi-agents": { maxConcurrent: 3, maxOutstanding: 8, ...limits } }));
	const cwd = sessionFile ? dirname(dirname(sessionFile)) : mkdtempSync(join(agentDir, "cwd-"));
	const state = { hold: undefined, stuck: false, busy: 0, rootMessages: [] };
	const route = async (context, options) => {
		const messages = context.messages;
		const first = textOf(messages.find((message) => message.role === "user")?.content ?? "");
		const last = textOf(messages.at(-1)?.content ?? "");
		if (!first.startsWith("<agent-message ")) {
			state.rootMessages.push(last);
			return ai.fauxAssistantMessage("noted");
		}
		if (state.hold) {
			const signal = options?.signal;
			state.busy += 1;
			await Promise.race([
				state.hold.promise,
				...state.stuck ? [] : [new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }))],
			]);
			if (signal?.aborted && !state.stuck) return ai.fauxAssistantMessage("", { stopReason: "aborted" });
		}
		const inputs = messages.filter((message) => message.role === "user").map((message) => bodyOf(textOf(message.content)));
		return ai.fauxAssistantMessage(`answer:${inputs.slice(-1)[0]}|seen:${inputs.join(",")}`);
	};
	const sessionManager = sessionFile ? pi.SessionManager.open(sessionFile, dirname(sessionFile), cwd) : pi.SessionManager.create(cwd, join(cwd, "sessions"));
	const session = await createSession({ cwd, route, extensions: [EXTENSION, fileURLToPath(new URL("./fixtures/tree-extension.ts", import.meta.url))], sessionManager, tools: ["read", "agent"] });
	await session.bindExtensions({ mode: "print" });
	const tool = session.getToolDefinition("agent");
	let calls = 0;
	const callResult = async (args) => {
		const id = `test-${++calls}`;
		const signal = new AbortController().signal;
		const result = await tool.execute(id, args, signal, undefined, session.extensionRunner.createToolContext(id, signal));
		return result;
	};
	const call = async (args) => textOf((await callResult(args)).content);
	const close = async () => {
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
	};
	const waitBusy = (count) => until(() => state.busy >= count, `${count} held turns`);
	return { session, call, callResult, state, waitBusy, close };
}

const idOf = (text) => /\((\S+)\)/.exec(text)[1];

/** The results the root's notifications carried once there are `count`, as [name, state, result]. */
async function resultsOf(root, count) {
	const results = () => notificationsOf(root.session).flatMap((message) => message.details.results.map(({ name, status, body }) => [name, status, body]));
	await until(() => results().length >= count, `${count} results`);
	return results();
}

test("an owned Agent answers its first input, and its owner waits for it and is notified of the answer", async () => {
	const root = await startRoot();
	const spawned = await root.call({ action: "spawn", name: "worker", message: "hello" });
	assert.match(spawned, /started\.$/);
	const waited = await root.callResult({ action: "wait", target: "worker", timeout: 10 });
	assert.deepEqual([textOf(waited.content), waited.details], ["All awaited Agents have ended.", { pending: [] }]);
	assert.deepEqual(await resultsOf(root, 1), [["worker", "completed", "answer:hello|seen:hello"]]);
	assert.equal(textOf((await notification(root.session, /^<agent-result /)).content).split('"')[3], idOf(spawned));
	assert.equal(await root.call({ action: "wait", target: "worker", timeout: 10 }), "Nothing to wait for.");
	const listed = await root.callResult({ action: "list", limit: 1 });
	const id = listed.details.agents[0].id;
	assert.ok(id.startsWith(idOf(spawned)));
	assert.deepEqual(listed.details, { total: 1, agents: [{ id, name: "worker", ownerId: root.session.sessionManager.getSessionId(), state: "idle" }] });
	assert.deepEqual((await root.callResult({ action: "list", offset: 1 })).details, { total: 1, agents: [] });
	assert.equal((await root.callResult({ action: "list", query: "hello" })).details.total, 1);
	// A later input in the same Session file is found after its first search.
	await root.call({ action: "send", target: "worker", message: "zebra" });
	await root.call({ action: "wait", target: "worker", timeout: 10 });
	assert.match(await root.call({ action: "list", query: "zebra" }), /zebra/);
	// An idle Agent shows its latest answer; a running one its latest input when that is newer than its activity.
	assert.match(await root.call({ action: "list" }), /\n  \d{4}-\d\d-\d\d \d\d:\d\d  answer:zebra\|seen:hello,zebra$/);
	root.state.hold = gate();
	await root.call({ action: "send", target: "worker", message: "yak" });
	await root.waitBusy(1);
	assert.match(await root.call({ action: "list" }), /  running  .*\n  \d{4}-\d\d-\d\d \d\d:\d\d  input: yak$/);
	root.state.hold.open();
	await root.call({ action: "wait", target: "worker", timeout: 10 });
	await root.close();
});

const lockFiles = () => readdirSync(join(process.env.PI_AGENTS_STATE_DIR, "runtime/locks")).sort();

/** The hashes of the lock files of the root's only owned Agent. */
async function agentLockHashes(root) {
	const id = (await root.callResult({ action: "list" })).details.agents[0].id;
	const dir = join(root.session.sessionManager.getSessionDir(), "subagents");
	const file = readdirSync(dir).find((name) => name.endsWith(`_${id}.jsonl`));
	return [`path:${realpathSync(join(dir, file))}`, `id:${id}`].map((key) => createHash("sha256").update(key).digest("hex"));
}

test("an owned Agent holds its Session's locks while it is online and releases them when its owner closes", async () => {
	const root = await startRoot();
	await root.call({ action: "spawn", name: "worker", message: "hello" });
	await root.call({ action: "wait", target: "worker", timeout: 10 });
	const hashes = await agentLockHashes(root);
	const held = lockFiles().map((name) => name.slice(0, 64));
	assert.deepEqual(hashes.filter((hash) => !held.includes(hash)), []);
	await root.close();
	assert.deepEqual(lockFiles().filter((name) => hashes.includes(name.slice(0, 64))), []);
});

test("an owned Agent whose Session fails to load after its owner closed releases its Session's locks", async () => {
	const root = await startRoot({ extensions: [fileURLToPath(new URL("./fixtures/slow-extension.mjs", import.meta.url))] });
	await root.call({ action: "spawn", name: "worker", message: "hello" });
	const hashes = await agentLockHashes(root);
	await root.close();
	globalThis.piAgentsSlowLoad.open();
	await until(() => !lockFiles().some((name) => hashes.includes(name.slice(0, 64))), "released locks", 2000);
});

test("agent:spawn lets a listener add entries to a child Session, take its cwd, or refuse it", async () => {
	const root = await startRoot();
	try {
		const events = [];
		root.session.resourceLoader.eventBus.on("agent:spawn", (child) => {
			events.push(structuredClone(child));
			if (child.disown) child.error = "No disowned Agents here.";
			child.entries.push({ customType: "listener-state", data: { cwd: child.cwd } });
			child.cwd = undefined;
		});
		await root.call({ action: "spawn", name: "worker", message: "hello", cwd: "src" });
		await root.call({ action: "wait", target: "worker", timeout: 10 });
		await assert.rejects(root.call({ action: "spawn", name: "keeper", message: "hello", disown: true }), /^Error: No disowned Agents here\.$/);
		const id = (await root.callResult({ action: "list" })).details.agents[0].id;
		const spawnerId = root.session.sessionManager.getSessionId();
		assert.deepEqual(events, [{ id, spawnerId, disown: false, cwd: "src", entries: [] }, { id: events[1].id, spawnerId, disown: true, cwd: undefined, entries: [] }]);
		const dir = join(root.session.sessionManager.getSessionDir(), "subagents");
		const entries = readdirSync(dir).flatMap((file) => readFileSync(join(dir, file), "utf8").trim().split("\n").map((line) => JSON.parse(line)));
		assert.equal(entries.find((entry) => entry.type === "session").cwd, root.session.sessionManager.getCwd());
		assert.deepEqual(entries.find((entry) => entry.customType === "listener-state").data, { cwd: "src" });
	} finally {
		await root.close();
	}
});

test("a notification bounds its result text and keeps its closing tag", async () => {
	const root = await startRoot();
	try {
		await root.call({ action: "spawn", name: "long", message: "line\n".repeat(pi.DEFAULT_MAX_LINES + 1) });
		await root.call({ action: "wait", target: "long", timeout: 10 });
		const message = await notification(root.session, /^<agent-result name="long" /);
		const text = textOf(message.content);
		const [, kept, path] = /^([\s\S]*)\n\n\[Showing lines [^\]]* Full output: (\S+)\]$/.exec(text);
		const [result] = message.details.results;
		assert.equal(result.fullOutputPath, path);
		assert.equal(result.truncation.truncatedBy, "lines");
		const full = readFileSync(path, "utf8");
		assert.ok(kept.startsWith('<agent-result name="long" ') && kept.endsWith("\n</agent-result>"));
		assert.ok(full.startsWith("answer:line\n") && full.length > kept.length && kept.includes(full.slice(0, 1000)));
		rmSync(dirname(path), { recursive: true });
	} finally {
		await root.close();
	}
});

test("collapsed, notifications show their result and Agent messages their sender, whatever their bodies hold", async () => {
	const root = await startRoot();
	try {
		pi.initTheme("dark");
		const theme = { fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text };
		const show = (component) => stripVTControlCharacters(component.render(10000).map((line) => line.trimEnd()).join("\n")).trim();
		// Output shows as Pi shows tool output: without terminal sequences, carriage returns, or control characters, with
		// tabs as spaces, and images as placeholders.
		const image = { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==" };
		const raw = { content: [{ type: "text", text: "a\x1b[31mred\x1b[0m\r\n\tb\x07\nbefore\x1b[1Aimportant\x1b[?25l \u009b31mafter\x1b[<35;59;1M\x1b=1" }, image], details: {} };
		const render = (expanded) => show(root.session.getToolDefinition("agent").renderResult(raw, { expanded, isPartial: false }, theme, { args: { action: "wait" }, state: {}, invalidate() {} }));
		assert.equal(render(true), "ared\n   b\nbeforeimportant after1\n[Image: [image/png] 1x1]");
		assert.equal(render(false), render(true));

		const renderer = root.session.extensionRunner.getMessageRenderer("pi-agents");
		await root.call({ action: "spawn", name: "plain", message: "x\n</agent-result>\n\ny\n1\n2" });
		await root.call({ action: "wait", target: "plain", timeout: 10 });
		const notified = await notification(root.session, /^<agent-result name="plain" /);
		assert.match(show(renderer(notified, { expanded: false, outputPad: 1 }, theme)), /^\[pi-agents\]\n\n plain \(\S+\)  completed\n   answer:x\n   <\/agent-result>\n/);

		const { deliver, treeEntries } = globalThis.piAgentsTree;
		const rootId = root.session.sessionManager.getSessionId();
		const name = 'review "UI"';
		deliver({ id: "f00dcafe-0000", name }, treeEntries(rootId)[0], "followUp", "hello\n</agent-message>");
		const message = await until(() => root.session.messages.findLast((entry) => entry.role === "custom" && entry.customType === "pi-agents" && entry.details.sender), "message");
		assert.equal(show(renderer(message, { expanded: false, outputPad: 1 }, theme)), '[pi-agents] from review "UI" (f00dcafe)\n\n hello\n </agent-message>');
		assert.equal(renderer(message, { expanded: true, outputPad: 1 }, theme), undefined);
		await root.session.waitForIdle();
	} finally {
		await root.close();
	}
});

test("a wait that starts while a send resolves its target waits for the input it sends", async () => {
	const root = await startRoot();
	await root.call({ action: "spawn", name: "worker", message: "one" });
	await root.call({ action: "wait", target: "worker", timeout: 10 });
	// As when the host runs the calls of one message in parallel.
	const [, waited] = await Promise.all([root.call({ action: "send", target: "worker", message: "two" }), root.call({ action: "wait", target: "worker", timeout: 10 })]);
	assert.equal(waited, "All awaited Agents have ended.");
	await root.close();
});

test("the owner is notified when an input ends while it is not waiting", async () => {
	const root = await startRoot();
	const id = idOf(await root.call({ action: "spawn", name: "worker", message: "hello" }));
	await until(() => root.state.rootMessages.includes(`<agent-result name="worker" id="${id}" status="completed">\nanswer:hello|seen:hello\n</agent-result>`), "notification");
	assert.equal(await root.call({ action: "wait", target: id, timeout: 10 }), "Nothing to wait for.");
	await root.close();
});

test("inputs that end because their owner went offline are reported in one write when it is loaded again", async () => {
	const root = await startRoot();
	const mailboxFile = join(process.env.PI_AGENTS_STATE_DIR, "mailboxes", `${root.session.sessionManager.getSessionId()}.json`);
	// A model reply makes Pi write the Session file.
	await root.session.prompt("hello");
	await root.call({ action: "spawn", name: "done", message: "one" });
	await root.call({ action: "wait", target: "done", timeout: 10 });
	assert.equal(existsSync(mailboxFile), false);
	root.state.hold = gate();
	const ids = [];
	for (const name of ["first", "second"]) ids.push(idOf(await root.call({ action: "spawn", name, message: name })));
	await root.waitBusy(2);
	assert.equal(JSON.parse(readFileSync(mailboxFile, "utf8")).outbox.length, 2);
	const file = root.session.sessionManager.getSessionFile();
	await root.close();

	const reopened = await startRoot({}, file);
	const offline = "Interrupted because you went offline.";
	const reported = notificationsOf(reopened.session).filter((message) => message.details.results.some(({ body }) => body === offline));
	assert.equal(reported.length, 1);
	assert.equal(textOf(reported[0].content), ["first", "second"].map((name, index) => `<agent-result name="${name}" id="${ids[index]}" status="failed">\n${offline}\n</agent-result>`).join("\n\n"));
	assert.equal(reported[0].details.delivery, "write");
	assert.equal(reopened.session.isStreaming, false);
	assert.deepEqual(reopened.state.rootMessages, []);
	assert.equal(existsSync(mailboxFile), false);
	await reopened.close();
});

test("a result a wait holds when its owner goes offline is reported when the owner is loaded again", async () => {
	const root = await startRoot();
	await root.session.prompt("hello");
	const first = gate();
	root.state.hold = first;
	const done = idOf(await root.call({ action: "spawn", name: "done", message: "one" }));
	await root.waitBusy(1);
	root.state.hold = gate();
	const running = idOf(await root.call({ action: "spawn", name: "running", message: "two" }));
	await root.waitBusy(2);
	const waiting = root.call({ action: "wait", target: ["done", "running"], timeout: 30 });
	first.open();
	await until(async () => (await root.callResult({ action: "list" })).details.agents.find((agent) => agent.name === "done")?.state === "idle", "done answered");
	const file = root.session.sessionManager.getSessionFile();
	await root.close();
	await waiting.catch(() => {});

	const reopened = await startRoot({}, file);
	const [reported] = notificationsOf(reopened.session);
	assert.equal(textOf(reported.content), [
		`<agent-result name="done" id="${done}" status="completed">\nanswer:one|seen:one\n</agent-result>`,
		`<agent-result name="running" id="${running}" status="failed">\nInterrupted because you went offline.\n</agent-result>`,
	].join("\n\n"));
	await reopened.close();
});

const linesOf = (file) => readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
const agentEntries = (file) => linesOf(file).filter((entry) => entry.customType === "pi-agents-agent" || entry.customType === "pi-agents-input");

/** A root whose owned Agent "worker" answered two inputs, closed; returns its Session file and the Agent's ID. */
async function answeredTwice() {
	const root = await startRoot();
	await root.session.prompt("hello");
	await root.call({ action: "spawn", name: "worker", message: "one" });
	await root.call({ action: "wait", target: "worker", timeout: 10 });
	await root.call({ action: "send", target: "worker", message: "two" });
	await root.call({ action: "wait", target: "worker", timeout: 10 });
	const id = (await root.callResult({ action: "list" })).details.agents[0].id;
	const file = root.session.sessionManager.getSessionFile();
	await root.close();
	return { file, id };
}

/** Reopens `file`, sends "three" to its Agent "worker", and returns the inputs restore and the send appended. */
async function reopenAndSend(file) {
	const before = agentEntries(file).length;
	const root = await startRoot({}, file);
	await root.call({ action: "send", target: "worker", message: "three" });
	await root.call({ action: "wait", target: "worker", timeout: 10 });
	await root.close();
	return agentEntries(file).slice(before).map(({ data }) => [data.id.split(":")[1], data.state, data.result]);
}

test("read shows an Agent's latest entries oldest first, or one in full, also while it works and after its owner reopens", async () => {
	const { file, id } = await answeredTwice();
	const root = await startRoot({}, file);
	const short = id.slice(0, 8);
	const latest = await root.callResult({ action: "read", target: "worker", limit: 2 });
	const { total } = latest.details;
	const [question, answer] = latest.details.entries;
	assert.deepEqual([question.role, answer.role], ["custom", "assistant"]);
	assert.match(textOf(latest.content), new RegExp(`^Agent worker \\(${short}\\)  idle: latest entries \\(2/${total}, offset 0\\)\\n\\n${question.entryId}  custom  \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d\\n  <agent-message [^\\n]*two </agent-message>\\n\\n${answer.entryId}  assistant  [^\\n]*\\n  answer:two\\|seen:one,two\\n\\n\\[${total - 2} older entries\\. Use offset=2 to continue\\.\\]$`));
	assert.equal((await root.callResult({ action: "read", target: "worker", offset: 2, limit: 1 })).details.entries[0].role, "assistant");
	await assert.rejects(root.call({ action: "read", target: "worker", limit: 201 }), /`limit` must not exceed 200\./);
	await assert.rejects(root.call({ action: "list", limit: 201 }), /`limit` must not exceed 200\./);
	assert.match(await root.call({ action: "read", target: "worker", entryId: answer.entryId, limit: 500 }), /answer:two/);
	assert.equal(await root.call({ action: "read", target: id, offset: total }), `No entries at offset ${total} (total: ${total}).`);
	assert.match(await root.call({ action: "read", target: short, entryId: answer.entryId }), new RegExp(`^${answer.entryId}  assistant  [^\\n]*\\nanswer:two\\|seen:one,two$`));
	await assert.rejects(root.call({ action: "read", target: "worker", entryId: "zzzz" }), new RegExp(`^Error: No entry zzzz in the conversation of worker \\(${short}\\)\\.$`));
	await assert.rejects(root.call({ action: "read", target: "nobody" }), /No visible Agent matches "nobody"/);
	// Its own conversation too.
	assert.match(await root.call({ action: "read", target: root.session.sessionManager.getSessionId() }), / latest entries /);
	// While it works, what it has stored so far.
	root.state.hold = gate();
	await root.call({ action: "send", target: "worker", message: "yak" });
	await root.waitBusy(1);
	assert.match(await root.call({ action: "read", target: "worker", limit: 1 }), new RegExp(`^Agent worker \\(${short}\\)  running: latest entries \\(1/\\d+, offset 0\\)\\n\\n\\S+  custom  [^\\n]*\\n  <agent-message [^\\n]*yak </agent-message>\\n\\n`));
	root.state.hold.open();
	await root.call({ action: "wait", target: "worker", timeout: 10 });
	await root.close();
	// Once its file is gone, its ID still resolves, and reading says so.
	const dir = join(dirname(file), "subagents");
	rmSync(join(dir, readdirSync(dir).find((name) => name.endsWith(`_${id}.jsonl`))));
	const reopened = await startRoot({}, file);
	await assert.rejects(reopened.call({ action: "read", target: short }), new RegExp(`^Error: worker \\(${short}\\) has no stored conversation\\.$`));
	await reopened.close();
});

test("the owner's Session records an owned Agent once and each input change as one entry, and restores from them", async () => {
	const { file, id } = await answeredTwice();
	const entries = agentEntries(file);
	assert.deepEqual(entries.filter((entry) => entry.customType === "pi-agents-agent").map(({ data }) => Object.keys(data).sort()), [["createdAt", "cwd", "id", "name", "sessionFile"]]);
	const inputs = entries.filter((entry) => entry.customType === "pi-agents-input").map(({ data }) => [data.agentId, data.id.split(":")[1], data.state, data.result]);
	assert.deepEqual(inputs, [
		[id, "1", "queued", undefined], [id, "1", "running", undefined], [id, "1", "completed", "answer:one|seen:one"],
		[id, "2", "queued", undefined], [id, "2", "running", undefined], [id, "2", "completed", "answer:two|seen:one,two"],
	]);
	// Restored inputs are not written again, and the next input follows them.
	assert.deepEqual(await reopenAndSend(file), [["3", "queued", undefined], ["3", "running", undefined], ["3", "completed", "answer:three|seen:one,two,three"]]);
});

test("a full Agent record from an older Session is the baseline for the input entries after it", async () => {
	const { file, id } = await answeredTwice();
	// As older versions wrote: the record with its inputs, here before the second input ran, then a later change to it.
	const lines = linesOf(file).map((entry) => {
		if (entry.customType === "pi-agents-agent") {
			return { ...entry, data: { ...entry.data, inputs: [{ id: `${id}:1`, state: "completed", result: "answer:one|seen:one" }, { id: `${id}:2`, state: "queued" }] } };
		}
		if (entry.customType === "pi-agents-input" && !(entry.data.id === `${id}:2` && entry.data.state === "running")) return { ...entry, customType: "dropped" };
		return entry;
	});
	writeFileSync(file, lines.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
	assert.deepEqual(await reopenAndSend(file), [
		["2", "failed", "The process exited before this input ended."],
		["3", "queued", undefined], ["3", "running", undefined], ["3", "completed", "answer:three|seen:one,two,three"],
	]);
});

test("the user's input from the viewer reaches the Agent without a sender header and gives its owner no result", async () => {
	const root = await startRoot();
	const id = idOf(await root.call({ action: "spawn", name: "worker", message: "one" }));
	await root.call({ action: "wait", target: id, timeout: 10 });
	assert.deepEqual(await resultsOf(root, 1), [["worker", "completed", "answer:one|seen:one"]]);
	const owner = globalThis[Symbol.for("pi-agents:runtime")].nodes.get(root.session.sessionManager.getSessionId());
	const fullId = owner.agents.ownedTarget(id).record.id;
	owner.agents.prompt(fullId, "two", "steer");
	await until(() => owner.agents.conversation(fullId).messages.filter((message) => message.role === "assistant").length === 2, "second answer");
	const messages = owner.agents.conversation(fullId).messages;
	assert.ok(messages.some((message) => message.role === "custom" && message.content === "two" && message.details.user), JSON.stringify(messages));
	assert.equal(messages.at(-1).role, "assistant");
	await root.session.waitForIdle();
	assert.equal(notificationsOf(root.session).length, 1);

	// The viewer shows the conversation as Pi's chat does: messages through their renderers, and `!` commands.
	owner.agents.conversation(fullId).session.recordBashResult("echo hi", { output: "hi\n", exitCode: 0, cancelled: false, truncated: false });
	pi.initTheme();
	const { theme } = await import(join(PI_PACKAGE, "dist/modes/interactive/theme/theme.js"));
	const noop = () => {};
	let lines;
	const custom = async (factory) => {
		if (lines === undefined) return (lines = "", fullId);
		const viewer = factory({ terminal: { rows: 60, columns: 100 }, requestRender: noop }, theme, { matches: () => false, getKeys: () => [] }, noop);
		lines = viewer.render(100).map((line) => stripVTControlCharacters(line).trimEnd()).join("\n");
		assert.match(lines, /• worker .*back\n/);
		// A reply still streaming renders as streaming, as Pi tells Markdown transformers.
		viewer.streaming = { role: "assistant", content: [{ type: "text", text: "partial" }], timestamp: 0 };
		viewer.render(100);
		assert.equal(viewer.live.component.isStreaming, true);
		viewer.dispose();
	};
	const runner = root.session.extensionRunner;
	await runner.getCommand("tasks").handler("", { ...runner.createCommandContext(), ui: { notify: noop, custom } });
	assert.match(lines, /\[pi-agents\] from \S+\n\n one\n/);
	assert.match(lines, /\n two\n/);
	assert.match(lines, /\$ echo hi\n[\s\S]*\bhi\n/);
	await root.close();
});

test("inputs queue for a slot and are rejected beyond the input limit", async () => {
	const root = await startRoot({ maxConcurrent: 1, maxOutstanding: 2 });
	root.state.hold = gate();
	assert.match(await root.call({ action: "spawn", name: "a", message: "one" }), /started\.$/);
	assert.match(await root.call({ action: "spawn", name: "b", message: "two" }), /queued: all 1 slots are busy\.$/);
	const listed = await root.call({ action: "list" });
	assert.match(listed, /^a \(\S+\)\s+running/m);
	assert.match(listed, /^b \(\S+\)\s+queued/m);
	await assert.rejects(root.call({ action: "send", target: "a", message: "three" }), /Input rejected: 2 inputs have not ended/);
	root.state.hold.open();
	await root.call({ action: "wait", target: ["a", "b"], timeout: 10 });
	assert.deepEqual((await resultsOf(root, 2)).sort(), [["a", "completed", "answer:one|seen:one"], ["b", "completed", "answer:two|seen:two"]]);
	await root.close();
});

test("a steer input joins the current turn and shares its notification, and a followUp input gets its own turn", async () => {
	const root = await startRoot();
	root.state.hold = gate();
	await root.call({ action: "spawn", name: "worker", message: "one" });
	await root.waitBusy(1);
	await root.call({ action: "send", target: "worker", message: "two", deliverAs: "steer" });
	await root.call({ action: "send", target: "worker", message: "three" });
	root.state.hold.open();
	await root.call({ action: "wait", target: "worker", timeout: 10 });
	await resultsOf(root, 2);
	await root.session.waitForIdle();
	assert.deepEqual((await resultsOf(root, 2)).map(([, , result]) => result), ["answer:two|seen:one,two", "answer:three|seen:one,two,three"]);
	await root.close();
});

test("a steer queued for the waiting Agent ends wait early, and a write does not", async () => {
	const root = await startRoot();
	root.state.hold = gate();
	await root.call({ action: "spawn", name: "worker", message: "one" });
	await root.waitBusy(1);
	const agent = root.session.agent;
	agent.steer({ role: "custom", customType: "pi-agents", content: "note", display: true, details: { delivery: "write" }, timestamp: Date.now() });
	let settled = false;
	const waiting = root.callResult({ action: "wait", target: "worker", timeout: 10 }).finally(() => { settled = true; });
	await new Promise((resolve) => setTimeout(resolve, 300));
	assert.equal(settled, false);
	agent.steer({ role: "user", content: [{ type: "text", text: "look" }], timestamp: Date.now() });
	const result = await waiting;
	assert.match(textOf(result.content), /^Wait interrupted by a new message\. Still running: worker \(\S+\)$/);
	assert.equal(result.details.interrupted, true);
	agent.clearAllQueues();
	root.state.hold.open();
	assert.equal(await root.call({ action: "wait", target: "worker", timeout: 10 }), "All awaited Agents have ended.");
	assert.match((await resultsOf(root, 1))[0][2], /^answer:one/);
	await root.close();
});

test("interrupt ends the current turn and queued inputs, and the Agent stays usable", async () => {
	const root = await startRoot();
	root.state.hold = gate();
	await root.call({ action: "spawn", name: "worker", message: "one" });
	await root.call({ action: "send", target: "worker", message: "two" });
	await root.waitBusy(1);
	assert.match(await root.call({ action: "interrupt", target: "worker" }), /interrupted\.$/);
	// The owner aborted the inputs, so it is not notified of them.
	assert.equal(await root.call({ action: "wait", target: "worker", timeout: 10 }), "Nothing to wait for.");
	root.state.hold = undefined;
	await root.call({ action: "send", target: "worker", message: "three" });
	await root.call({ action: "wait", target: "worker", timeout: 10 });
	assert.deepEqual((await resultsOf(root, 1)).map(([, state, result]) => [state, result.split("|")[0]]), [["completed", "answer:three"]]);
	await root.close();
});

test("a steer sent while an owned Agent's turn is aborting runs in the next turn", async () => {
	const root = await startRoot();
	const firstHold = gate();
	root.state.hold = firstHold;
	root.state.stuck = true;
	const id = idOf(await root.call({ action: "spawn", name: "worker", message: "one" }));
	await root.waitBusy(1);
	const owner = globalThis[Symbol.for("pi-agents:runtime")].nodes.get(root.session.sessionManager.getSessionId());
	const aborting = root.call({ action: "interrupt", target: "worker" });
	await until(() => owner.agents.ownedTarget(id).turn?.abort.signal.aborted === true, "aborting turn");
	await root.call({ action: "send", target: "worker", message: "two", deliverAs: "steer" });
	root.state.hold = undefined;
	root.state.stuck = false;
	firstHold.open();
	await aborting;
	await root.call({ action: "wait", target: "worker", timeout: 10 });
	assert.deepEqual((await resultsOf(root, 1)).map(([, state, result]) => [state, result.split("|")[0]]), [["completed", "answer:two"]]);
	await root.close();
});

test("overlapping waits retry a held notice if the first wait's delivery fails", async () => {
	const waits = [];
	const change = deferred();
	let pending = true;
	let attempts = 0;
	let settled = 0;
	const waitable = {
		waits,
		change: () => change.promise,
		closing: () => false,
		notify: () => ++attempts > 1,
	};
	const first = waitFor(waitable, ["a"], () => pending ? ["a"] : [], 10);
	const second = waitFor(waitable, ["a"], () => pending ? ["a"] : [], 10);
	assert.equal(hold(waits, "a", { text: "done", result: { id: "a", status: "completed", body: "done" }, settle: () => { settled += 1; } }), true);
	pending = false;
	change.resolve();
	await Promise.all([first, second]);
	assert.equal(attempts, 2);
	assert.equal(settled, 1);
});

test("the user's abort of a running turn and a queued input ends the queued input at once and sends one notification", async () => {
	const root = await startRoot({ maxConcurrent: 2, maxOutstanding: 2 });
	root.state.hold = gate();
	root.state.stuck = true;
	const id = idOf(await root.call({ action: "spawn", name: "worker", message: "one" }));
	await root.call({ action: "send", target: "worker", message: "two" });
	await root.waitBusy(1);
	const owner = globalThis[Symbol.for("pi-agents:runtime")].nodes.get(root.session.sessionManager.getSessionId());
	const worker = owner.agents.ownedTarget(id).record;
	const aborting = owner.agents.abortAgent(worker.id);
	// While the turn stops, the withdrawn input has ended and no longer counts against the input limit.
	await root.call({ action: "spawn", name: "other", message: "three" });
	assert.deepEqual(worker.inputs.map((input) => input.state), ["running", "cancelled"]);
	root.state.stuck = false;
	root.state.hold.open();
	assert.equal(await aborting, true);
	await root.call({ action: "wait", target: "other", timeout: 10 });
	await resultsOf(root, 2);
	await root.session.waitForIdle();
	assert.deepEqual((await resultsOf(root, 2)).filter(([name]) => name === "worker"), [["worker", "cancelled", "Cancelled by the user."]]);
	await root.close();
});

test("aborting from the viewer puts the user's inputs the Agent did not receive back in the editor, as Pi does", async () => {
	const root = await startRoot();
	root.state.hold = gate();
	const id = idOf(await root.call({ action: "spawn", name: "worker", message: "one" }));
	await root.waitBusy(1);
	const owner = globalThis[Symbol.for("pi-agents:runtime")].nodes.get(root.session.sessionManager.getSessionId());
	const fullId = owner.agents.ownedTarget(id).record.id;
	pi.initTheme();
	const { theme } = await import(join(PI_PACKAGE, "dist/modes/interactive/theme/theme.js"));
	const noop = () => {};
	let text;
	let again;
	let selected = false;
	const custom = async (factory) => {
		if (!selected) return (selected = true, fullId);
		const viewer = factory({ terminal: { rows: 60, columns: 100 }, requestRender: noop }, theme, { matches: () => false, getKeys: () => [] }, noop);
		viewer.send("later", "followUp");
		viewer.send("now", "steer");
		// Another sender's input is not the user's to restore.
		await root.call({ action: "send", target: "worker", message: "other" });
		viewer.editor.setText("draft");
		viewer.editor.onEscape();
		// An Esc while the abort runs restores nothing again.
		viewer.editor.onEscape();
		text = await until(() => viewer.editor.getText() !== "draft" && viewer.editor.getText(), "restored text");
		// A received steer accounts for one of two inputs with its text; the queued follow-up is restored.
		await until(() => owner.agents.counts(fullId).state === "idle", "first abort");
		const busy = root.state.busy;
		viewer.send("again", "steer");
		await until(() => root.state.busy > busy, "second turn");
		viewer.send("same", "followUp");
		viewer.send("same", "steer");
		const held = root.state.hold;
		root.state.hold = gate();
		held.open();
		await until(() => owner.agents.conversation(fullId).messages.some((message) => message.content === "same"), "steer received");
		viewer.editor.setText("draft");
		viewer.editor.onEscape();
		again = await until(() => viewer.editor.getText() !== "draft" && viewer.editor.getText(), "restored follow-up");
		// A follow-up the Agent receives after its history shrinks, as on compaction, is no longer queued.
		await until(() => owner.agents.counts(fullId).state === "idle", "aborted");
		viewer.send("third", "steer");
		await until(() => root.state.busy > busy + 2, "third turn");
		viewer.send("fourth", "followUp");
		const session = owner.agents.conversation(fullId).session;
		session.agent.state.messages = session.messages.slice(0, 2);
		const third = root.state.hold;
		root.state.hold = gate();
		third.open();
		await until(() => session.messages.some((message) => message.content === "fourth"), "follow-up received");
		assert.deepEqual(owner.agents.userQueue(fullId), []);
		viewer.editor.setText("draft");
		viewer.editor.onEscape();
		assert.equal(viewer.editor.getText(), "draft");
		viewer.dispose();
	};
	const runner = root.session.extensionRunner;
	await runner.getCommand("tasks").handler("", { ...runner.createCommandContext(), ui: { notify: noop, custom } });
	assert.equal(text, "now\n\nlater\n\ndraft");
	assert.equal(again, "same\n\ndraft");
	root.state.hold.open();
	await root.close();
});

test("a user's steer withdrawn from a running turn ends at once, so it can be sent again while the turn stops", async () => {
	const root = await startRoot({ maxConcurrent: 1, maxOutstanding: 2 });
	root.state.hold = gate();
	root.state.stuck = true;
	const id = idOf(await root.call({ action: "spawn", name: "worker", message: "one" }));
	await root.waitBusy(1);
	const owner = globalThis[Symbol.for("pi-agents:runtime")].nodes.get(root.session.sessionManager.getSessionId());
	const fullId = owner.agents.ownedTarget(id).record.id;
	owner.agents.prompt(fullId, "now", "steer");
	assert.deepEqual(owner.agents.userQueue(fullId, true), [{ text: "now", delivery: "steer" }]);
	const aborting = owner.agents.abortAgent(fullId);
	owner.agents.prompt(fullId, "now", "steer");
	root.state.stuck = false;
	root.state.hold.open();
	assert.equal(await aborting, true);
	await root.close();
});

test("a user's steer sent while a turn stops stays queued and goes with the next turn, as in Pi", async () => {
	const root = await startRoot();
	const stopping = gate();
	root.state.hold = stopping;
	root.state.stuck = true;
	const id = idOf(await root.call({ action: "spawn", name: "worker", message: "one" }));
	await root.waitBusy(1);
	const owner = globalThis[Symbol.for("pi-agents:runtime")].nodes.get(root.session.sessionManager.getSessionId());
	const fullId = owner.agents.ownedTarget(id).record.id;
	const aborting = owner.agents.abortAgent(fullId);
	owner.agents.prompt(fullId, "during", "steer");
	assert.deepEqual(owner.agents.userQueue(fullId), [{ text: "during", delivery: "steer" }]);
	root.state.hold = gate();
	root.state.stuck = false;
	stopping.open();
	assert.equal(await aborting, true);
	await new Promise((resolve) => setTimeout(resolve, 100));
	// The steer starts no turn by itself.
	assert.equal(root.state.busy, 1);
	assert.equal(owner.agents.counts(fullId).state, "idle");
	assert.deepEqual(owner.agents.userQueue(fullId), [{ text: "during", delivery: "steer" }]);
	owner.agents.prompt(fullId, "two", "steer");
	await root.waitBusy(2);
	assert.deepEqual(owner.agents.userQueue(fullId), []);
	root.state.hold.open();
	await until(() => owner.agents.counts(fullId).state === "idle", "second turn");
	const last = owner.agents.conversation(fullId).messages.at(-1);
	assert.match(textOf(last.content), /^answer:during\|seen:one,two,during$/);
	await root.close();
});

test("after a held message, a notification still does not start a turn", async () => {
	const root = await startRoot();
	const stopping = gate();
	root.state.hold = stopping;
	root.state.stuck = true;
	const id = idOf(await root.call({ action: "spawn", name: "worker", message: "one" }));
	await root.waitBusy(1);
	const owner = globalThis[Symbol.for("pi-agents:runtime")].nodes.get(root.session.sessionManager.getSessionId());
	const fullId = owner.agents.ownedTarget(id).record.id;
	const aborting = owner.agents.abortAgent(fullId);
	owner.agents.prompt(fullId, "held", "steer");
	root.state.hold = gate();
	root.state.stuck = false;
	stopping.open();
	await aborting;
	assert.deepEqual(owner.agents.accept(fullId, "result", "steer", { fromOwner: false, notice: { results: [] } }), { queued: false });
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.equal(root.state.busy, 1);
	assert.deepEqual(owner.agents.counts(fullId), { state: "idle", pending: 1, since: undefined, spent: undefined });
	assert.deepEqual(owner.agents.userQueue(fullId), [{ text: "held", delivery: "steer" }]);
	root.state.hold.open();
	await root.close();
});

test("a turn that does not stop within the abort timeout is abandoned, and the tree becomes idle; the next turn starts once it returns", async () => {
	const root = await startRoot();
	root.state.hold = gate();
	root.state.stuck = true;
	const id = idOf(await root.call({ action: "spawn", name: "worker", message: "one" }));
	await root.waitBusy(1);
	await assert.rejects(root.call({ action: "interrupt", target: "worker" }), /did not stop within the timeout/);
	assert.equal(await root.call({ action: "wait", target: "worker", timeout: 10 }), "Nothing to wait for.");
	assert.equal(globalThis.piAgentsTree.treeIdle(root.session.sessionManager.getSessionId()), true);
	// An input sent meanwhile waits for the abandoned turn instead of joining it.
	await root.call({ action: "send", target: "worker", message: "two" });
	const owner = globalThis[Symbol.for("pi-agents:runtime")].nodes.get(root.session.sessionManager.getSessionId());
	const inputs = owner.agents.ownedTarget(id).record.inputs;
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.equal(inputs[1].state, "queued");
	root.state.stuck = false;
	root.state.hold.open();
	await root.call({ action: "wait", target: "worker", timeout: 10 });
	assert.match(inputs[1].result, /^answer:two\|/);
	await root.close();
});


test("an Agent message queued in a busy root is listed until taken in and survives clearing the queue; after the user stops the turn, Agent messages start no turn until the user's next input", async () => {
	const cwd = mkdtempSync(join(agentDir, "cwd-"));
	let hold = gate();
	let turns = 0;
	const route = async (context, options) => {
		turns += 1;
		if (textOf(context.messages.at(-1).content) !== "hold") return ai.fauxAssistantMessage("ok");
		await Promise.race([hold.promise, new Promise((resolve) => options?.signal?.addEventListener("abort", resolve, { once: true }))]);
		return ai.fauxAssistantMessage("", { stopReason: options?.signal?.aborted ? "aborted" : "stop" });
	};
	const sessionManager = pi.SessionManager.create(cwd, join(cwd, "sessions"));
	const session = await createSession({ cwd, route, extensions: [EXTENSION, fileURLToPath(new URL("./fixtures/tree-extension.ts", import.meta.url))], sessionManager, tools: ["agent"] });
	const widgets = new Map();
	const noop = () => {};
	const uiContext = { notify: noop, setStatus: noop, setWidget: (key, content) => widgets.set(key, content), setFooter: noop, setTitle: noop, setWorkingMessage: noop, select: noop, confirm: noop, input: noop, editor: noop, custom: noop, onTerminalInput: () => noop };
	await session.bindExtensions({ mode: "interactive", uiContext });
	const lines = () => widgets.get("pi-agents-queue")({ requestRender: noop }, { fg: (_color, text) => text }).render(80).map((line) => line.trim());
	const node = globalThis.piAgentsTree.nodes.get(sessionManager.getSessionId());
	const message = '<agent-message name="peer" id="ab" note="Reply with send">\nhello\nthere\n</agent-message>';

	const last = () => session.messages.at(-1);

	// Clearing the queue, as Pi's dequeue does, leaves it queued; stopping the turn adds it without a turn.
	let turn = session.prompt("hold");
	await until(() => session.isStreaming, "turn started");
	node.receive(message, "followUp", undefined, { id: "ab", name: "peer" });
	assert.deepEqual(lines(), ["Follow-up: [peer] hello there"]);
	session.clearQueue();
	assert.deepEqual(lines(), ["Follow-up: [peer] hello there"]);
	// One that arrives while the turn stops is added as well.
	const stopping = session.abort();
	node.receive(message, "steer", undefined, { id: "ab", name: "peer" });
	await stopping;
	await turn;
	assert.equal(session.messages.filter((entry) => entry.content === message).length, 2);
	assert.deepEqual(lines(), []);
	assert.equal(last().role, "custom");
	assert.equal(last().content, message);
	assert.equal(turns, 1);

	// One that arrives later is added without a turn too.
	node.receive(message, "steer", undefined, { id: "ab", name: "peer" });
	await session.waitForIdle();
	assert.equal(last().content, message);
	assert.equal(turns, 1);

	// After the user's input, a turn takes it in.
	hold = gate();
	turn = session.prompt("hold");
	await until(() => session.isStreaming, "second turn started");
	node.receive(message, "followUp", undefined, { id: "ab", name: "peer" });
	hold.open();
	await turn;
	await session.waitForIdle();
	assert.deepEqual(lines(), []);
	assert.equal(turns, 3);
	assert.equal(session.messages.at(-2).content, message);
	await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	session.dispose();
});

test("TreeScheduler.resume waits for an in-flight resume and preserves newer or nested suspended state on abort", async () => {
	const s = new TreeScheduler();

	// Parallel whileSuspended: second resume must wait for the slot instead of returning early.
	await s.acquireQueued("r1", "a", 1);
	assert.equal(s.suspend("r1", "a"), true);
	await s.acquireQueued("r1", "b", 1);
	const first = s.resume("r1", "a", 1);
	assert.equal(s.suspend("r1", "a"), true);
	let secondDone = false;
	const second = s.resume("r1", "a", 1).then(() => { secondDone = true; });
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(secondDone, false);
	s.release("r1", "b");
	await Promise.all([first, second]);
	assert.equal(secondDone, true);
	assert.equal(s.hasCapacity("r1", 1), false);
	s.release("r1", "a");

	// Catch with suspended.get(id) !== state must not delete a newer suspended state.
	await s.acquireQueued("r2", "a", 1);
	assert.equal(s.suspend("r2", "a"), true);
	await s.acquireQueued("r2", "b", 1);
	const stale = s.resume("r2", "a", 1);
	s.release("r2", "a");
	s.release("r2", "b");
	await s.acquireQueued("r2", "a", 1);
	assert.equal(s.suspend("r2", "a"), true);
	await stale;
	await s.acquireQueued("r2", "b", 1);
	let resumed = false;
	const newer = s.resume("r2", "a", 1).then(() => { resumed = true; });
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(resumed, false);
	s.release("r2", "b");
	await newer;
	assert.equal(resumed, true);
	s.release("r2", "a");

	// Catch with signal.aborted and state.count > 0 must not delete an active nested suspend.
	await s.acquireQueued("r3", "a", 1);
	assert.equal(s.suspend("r3", "a"), true);
	await s.acquireQueued("r3", "b", 1);
	const ac = new AbortController();
	const aborted = s.resume("r3", "a", 1, ac.signal);
	assert.equal(s.suspend("r3", "a"), true);
	ac.abort();
	await aborted;
	assert.equal(s.hasCapacity("r3", 1), false);
	let nestedDone = false;
	const nested = s.resume("r3", "a", 1).then(() => { nestedDone = true; });
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(nestedDone, false);
	s.release("r3", "b");
	await nested;
	assert.equal(nestedDone, true);
	s.release("r3", "a");

	// Independent abort of a second waiter awaiting state.resuming returns immediately without waiting for the first.
	await s.acquireQueued("r4", "a", 1);
	assert.equal(s.suspend("r4", "a"), true);
	await s.acquireQueued("r4", "b", 1);
	const primary = s.resume("r4", "a", 1);
	assert.equal(s.suspend("r4", "a"), true);
	const ac2 = new AbortController();
	let waiterDone = false;
	const waiter = s.resume("r4", "a", 1, ac2.signal).then(() => { waiterDone = true; });
	ac2.abort();
	await waiter;
	assert.equal(waiterDone, true);
	assert.equal(s.hasCapacity("r4", 1), false);
	s.release("r4", "b");
	await primary;
	assert.equal(s.hasCapacity("r4", 1), false);
	s.release("r4", "a");
});

test("spawn and create reject during shutdown without leaking permits, locks, or outbox entries", async () => {
	const root = await startRoot({ maxConcurrent: 2, maxOutstanding: 2 });
	const rootId = root.session.sessionManager.getSessionId();
	const owner = globalThis[Symbol.for("pi-agents:runtime")].nodes.get(rootId);
	const { scheduler } = globalThis[Symbol.for("pi-agents:runtime")];
	root.state.hold = gate();
	root.state.stuck = true;
	await root.call({ action: "spawn", name: "a", message: "hold" });
	await root.waitBusy(1);
	const closing = root.close();
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.throws(() => owner.agents.spawn({ name: "late-spawn", message: "nope" }), /offline/i);
	assert.throws(() => owner.agents.create({ name: "late-create" }), /offline/i);
	assert.equal(scheduler.outstanding(rootId), 1);
	assert.equal(readMailbox(rootId).outbox.some((entry) => entry.name === "late-spawn"), false);
	root.state.stuck = false;
	root.state.hold.open();
	await closing;
	assert.equal(scheduler.outstanding(rootId), 0);
});

test("userQueue withdraw aborts an unstarted turn whose only input was the user's", async () => {
	const root = await startRoot({ maxConcurrent: 1, maxOutstanding: 4 });
	const rootId = root.session.sessionManager.getSessionId();
	const owner = globalThis[Symbol.for("pi-agents:runtime")].nodes.get(rootId);
	const bId = owner.agents.ownedTarget(idOf(await root.call({ action: "spawn", name: "b", message: "init" }))).record.id;
	await root.call({ action: "wait", target: "b", timeout: 10 });
	root.state.hold = gate();
	await root.call({ action: "spawn", name: "a", message: "hold" });
	await root.waitBusy(1);
	const busyBefore = root.state.busy;
	owner.agents.prompt(bId, "withdrawn", "followUp");
	assert.deepEqual(owner.agents.userQueue(bId, true), [{ text: "withdrawn", delivery: "followUp" }]);
	root.state.hold.open();
	await root.call({ action: "wait", target: "a", timeout: 10 });
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(root.state.busy, busyBefore);
	assert.equal(owner.agents.counts(bId).state, "idle");
	await root.close();
});
