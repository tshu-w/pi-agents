import "./isolated.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { messageBody, messageText, resolveIn, shortId } from "../src/agents/registry.ts";
import { answered } from "../src/roots/report.ts";
import { TreeScheduler } from "../src/agents/scheduler.ts";
import { deferred, hold, waitFor } from "../src/agents/wait.ts";
import { readMailbox, updateMailbox } from "../src/roots/mailbox.ts";
import { fixture, isolatedAgentDir, readJsonl } from "./helpers.mjs";

const agentDir = isolatedAgentDir();
const { pi, ai, EXTENSION, textOf, gate, until, createSession, closeSession, execTool, notification, notificationsOf, plainTheme, noopUiContext, runtimeNode, renderNotice, openTasksViewer } = await import("./pi.mjs");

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
		state.agentCalls = (state.agentCalls ?? 0) + 1;
		state.agentContext = messages.map((message) => textOf(message.content));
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
	const session = await createSession({ cwd, route, extensions: [EXTENSION, fixture("tree-extension.ts")], sessionManager, tools: ["read", "agent"] });
	await session.bindExtensions({ mode: "print" });
	let calls = 0;
	const callResult = (args) => execTool(session, "agent", args, { id: `test-${++calls}` });
	const call = async (args) => textOf((await callResult(args)).content);
	const close = () => closeSession(session);
	const owner = () => runtimeNode(session);
	const fullId = (id) => owner().agents.ownedTarget(id).record.id;
	const waitBusy = (count) => until(() => state.busy >= count, `${count} held turns`);
	return { session, call, callResult, state, owner, fullId, waitBusy, close };
}

const idOf = (text) => /\((\S+)\)/.exec(text)[1];
// Short IDs as `root` shows them now: Agents spawned together share their IDs' time, so a later one can lengthen an earlier one's.
const shortIn = async (root) => {
	const ids = (await root.callResult({ action: "list" })).details.agents.map((agent) => agent.id).concat(root.session.sessionManager.getSessionId());
	return (id) => shortId(id, ids);
};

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

test("an input from its owner tells an owned Agent that its answer goes back, and a write does not", async () => {
	const { call, state, fullId, close } = await startRoot();
	try {
		await call({ action: "spawn", name: "worker", message: "first" });
		await call({ action: "wait", target: "worker" });
		const open = state.agentContext.find((text) => text.startsWith("<agent-message ")).match(/^<agent-message [^>]*?id="[^"]+"/)[0];
		const owned = (body, note) => `${open}${note ? ' note="The sender receives your final answer; do not also send it"' : ""}>\n${body}\n</agent-message>`;
		assert.ok(state.agentContext.includes(owned("first", true)), JSON.stringify(state.agentContext));
		await call({ action: "send", target: "worker", message: "note", deliverAs: "write" });
		await call({ action: "send", target: "worker", message: "second" });
		await call({ action: "wait", target: "worker" });
		assert.ok(state.agentContext.includes(owned("note", false)), "a write has no answer of its own");
		assert.ok(state.agentContext.includes(owned("second", true)));
		assert.ok(fullId("worker"));
	} finally { await close(); }
});

test("an owned Agent keeps its prompt cache warm while it runs, not once its turn ends", { skip: !pi.SettingsManager.prototype.getCacheWarmingMode && "this Pi does not warm prompt caches" }, async () => {
	const { session, call, state, waitBusy, close } = await startRoot();
	try {
		// A cache that lives 12 s, refreshed after 2 s, and costs enough for idle warming to pay off.
		Object.assign(session.model, { promptCache: { short: 12 }, cost: { input: 1000, output: 1000, cacheRead: 100, cacheWrite: 100000 } });
		await call({ action: "spawn", name: "worker", message: "first" });
		await call({ action: "wait", target: "worker" });
		const calls = state.agentCalls;
		await new Promise((resolve) => setTimeout(resolve, 4000));
		assert.equal(state.agentCalls, calls, "no refresh after the turn");
		// While a turn runs, its request is refreshed.
		state.hold = gate();
		await call({ action: "send", target: "worker", message: "second" });
		await waitBusy(1);
		await until(() => state.agentCalls >= calls + 2, "a refresh while the turn runs", 8000);
		state.hold.open();
		state.hold = undefined;
		await call({ action: "wait", target: "worker" });
	} finally { await close(); }
});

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
	const root = await startRoot({ extensions: [fixture("slow-extension.mjs")] });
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
		const entries = readdirSync(dir).flatMap((file) => readJsonl(join(dir, file)));
		assert.equal(entries.find((entry) => entry.type === "session").cwd, root.session.sessionManager.getCwd());
		assert.deepEqual(entries.find((entry) => entry.customType === "listener-state").data, { cwd: "src" });
	} finally {
		await root.close();
	}
});

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const timeOfV7 = (id) => parseInt(id.replace(/-/g, "").slice(0, 12), 16);

test("owned and disowned Agents get UUIDv7 Session IDs, as Pi's own Sessions do, which date them", async () => {
	const root = await startRoot();
	try {
		const ids = [];
		root.session.resourceLoader.eventBus.on("agent:spawn", (child) => {
			ids.push(child.id);
			if (child.disown) child.error = "No disowned Agents here.";
		});
		const before = Date.now();
		await root.call({ action: "spawn", name: "one", message: "hello" });
		await root.call({ action: "spawn", name: "two", message: "hello" });
		await assert.rejects(root.call({ action: "spawn", name: "keeper", message: "hello", disown: true }), /No disowned Agents here/);
		const after = Date.now();
		assert.equal(ids.length, 3);
		for (const id of ids) {
			assert.match(id, UUID_V7);
			assert.ok(timeOfV7(id) >= before && timeOfV7(id) <= after, id);
		}
		const listed = await root.callResult({ action: "list" });
		const listedIds = listed.details.agents.map((agent) => agent.id);
		for (const id of ids.slice(0, 2)) assert.ok(listedIds.includes(id), id);
		// Each owned Agent's Session file has its ID.
		const dir = join(root.session.sessionManager.getSessionDir(), "subagents");
		for (const id of ids.slice(0, 2)) assert.equal(readJsonl(join(dir, readdirSync(dir).find((name) => name.endsWith(`_${id}.jsonl`)))).find((entry) => entry.type === "session").id, id);
		await root.call({ action: "wait", timeout: 10 });
	} finally {
		await root.close();
	}
});

test("IDs that share their time show the shortest prefixes that tell them apart, each of which addresses its Agent", () => {
	const ids = ["019b5a3c-1f2a-7a31-8000-000000000001", "019b5a3c-1f2a-7a32-9000-000000000002", "019b5a3c-2000-7000-a000-000000000003", "8c1f2e3d-0000-4000-8000-000000000004"];
	const entries = ids.map((id) => ({ id, cwd: "/", state: "idle" }));
	const shorts = ids.map((id) => shortId(id, ids));
	assert.deepEqual(shorts, ["019b5a3c-1f2a-7a31", "019b5a3c-1f2a-7a32", "019b5a3c-2", "8c1f2e3d"]);
	for (const [i, short] of shorts.entries()) assert.equal(resolveIn(entries, short).id, ids[i]);
	assert.throws(() => resolveIn(entries, "019b5a3c"), /matches several Agents/);
	// A root that messaged only the second has not answered the first, whose short ID from before the second existed is its prefix.
	assert.equal(answered({ id: "019b5a3c", fullId: ids[0] }, [ids[1]]), false);
	assert.equal(answered({ id: "019b5a3c", fullId: ids[0] }, [ids[0]]), true);
	assert.equal(answered({ id: "019b5a3c" }, [ids[1]]), true);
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
		const show = (component) => stripVTControlCharacters(component.render(10000).map((line) => line.trimEnd()).join("\n")).trim();
		// Output shows as Pi shows tool output: without terminal sequences, carriage returns, or control characters, with
		// tabs as spaces, and images as placeholders.
		const image = { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==" };
		const raw = { content: [{ type: "text", text: "a\x1b[31mred\x1b[0m\r\n\tb\x07\nbefore\x1b[1Aimportant\x1b[?25l \u009b31mafter\x1b[<35;59;1M\x1b=1" }, image], details: {} };
		const render = (expanded) => show(root.session.getToolDefinition("agent").renderResult(raw, { expanded, isPartial: false }, plainTheme, { args: { action: "wait" }, state: {}, invalidate() {} }));
		assert.equal(render(true), "ared\n   b\nbeforeimportant after1\n[Image: [image/png] 1x1]");
		assert.equal(render(false), render(true));

		await root.call({ action: "spawn", name: "plain", message: "x\n</agent-result>\n\ny\n1\n2" });
		await root.call({ action: "wait", target: "plain", timeout: 10 });
		const notified = await notification(root.session, /^<agent-result name="plain" /);
		assert.match(renderNotice(root.session, notified).trim(), /^\[pi-agents\]\n\n plain \(\S+\)  completed\n   answer:x\n   <\/agent-result>\n/);

		const { deliver, treeEntries } = globalThis.piAgentsTree;
		const rootId = root.session.sessionManager.getSessionId();
		const name = 'review "UI"';
		deliver({ id: "f00dcafe-0000", name }, treeEntries(rootId)[0], "followUp", "hello\n</agent-message>");
		const message = await until(() => root.session.messages.findLast((entry) => entry.role === "custom" && entry.customType === "pi-agents" && entry.details.sender), "message");
		assert.equal(renderNotice(root.session, message).trim(), '[pi-agents] from review "UI" (f00dcafe)\n\n hello\n </agent-message>');
		assert.deepEqual(message.details.sender, { id: "f00dcafe", name, fullId: "f00dcafe-0000" });
		assert.equal(renderNotice(root.session, message, { expanded: true }), undefined);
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
	for (const name of ["first", "second"]) ids.push((await root.callResult({ action: "spawn", name, message: name })).details.id);
	await root.waitBusy(2);
	assert.equal(JSON.parse(readFileSync(mailboxFile, "utf8")).outbox.length, 2);
	const file = root.session.sessionManager.getSessionFile();
	await root.close();

	const reopened = await startRoot({}, file);
	const offline = "Interrupted because you went offline.";
	const reported = notificationsOf(reopened.session).filter((message) => message.details.results.some(({ body }) => body === offline));
	const short = await shortIn(reopened);
	assert.equal(reported.length, 1);
	assert.equal(textOf(reported[0].content), ["first", "second"].map((name, index) => `<agent-result name="${name}" id="${short(ids[index])}" status="failed">\n${offline}\n</agent-result>`).join("\n\n"));
	assert.equal(reported[0].details.delivery, "write");
	assert.equal(reopened.session.isStreaming, false);
	assert.deepEqual(reopened.state.rootMessages, []);
	assert.equal(existsSync(mailboxFile), false);
	await reopened.close();
});

test("a root loaded again takes the notes and steers waiting for it in one turn, and each followUp and user message in its own", async () => {
	const root = await startRoot();
	await root.session.prompt("hello");
	const id = root.session.sessionManager.getSessionId(), file = root.session.sessionManager.getSessionFile();
	await root.close();
	// In the default settings, which take steering messages one at a time.
	const message = (name, deliverAs, extra = {}) => ({ id: name, sender: { id: "01sender", name: "sender" }, recipient: id, body: name, deliverAs, ...extra });
	// Another sender's message goes on its own; after a followUp, steers queue behind it in order, and a note stays a note.
	const other = { sender: { id: "01other", name: "other" } };
	updateMailbox(id, (m) => { m.inbox.push(message("s1", "steer"), message("w1", "write"), message("s2", "steer"), message("s4", "steer", other), message("f1", "followUp"), message("s3", "steer"), message("f2", "followUp"), message("w3", "write")); });
	const reopened = await startRoot({}, file);
	await until(() => readMailbox(id).inbox.length === 0, "the inbox taken in");
	await reopened.session.waitForIdle();
	const delivered = reopened.session.messages.filter((m) => m.role === "custom" && m.customType === "pi-agents" && !m.details.results).map((m) => textOf(m.content).match(/\n(s\d|w\d|f\d)\n/g).map((x) => x.trim()));
	// The note goes in at once, without a turn of its own.
	assert.deepEqual(delivered.filter((d) => d[0] !== "w3"), [["s1", "w1", "s2"], ["s4"], ["f1"], ["s3"], ["f2"]]);
	assert.ok(delivered.some((d) => d.join() === "w3"));
	// One model call for the first three, one for the other sender's steer in that turn, then one each, none for the note.
	assert.equal(reopened.state.rootMessages.length, 5);
	await reopened.close();
});

test("a result a wait holds when its owner goes offline is reported when the owner is loaded again", async () => {
	const root = await startRoot();
	await root.session.prompt("hello");
	const first = gate();
	root.state.hold = first;
	const done = (await root.callResult({ action: "spawn", name: "done", message: "one" })).details.id;
	await root.waitBusy(1);
	root.state.hold = gate();
	const running = (await root.callResult({ action: "spawn", name: "running", message: "two" })).details.id;
	await root.waitBusy(2);
	const waiting = root.call({ action: "wait", target: ["done", "running"], timeout: 30 });
	first.open();
	await until(async () => (await root.callResult({ action: "list" })).details.agents.find((agent) => agent.name === "done")?.state === "idle", "done answered");
	const file = root.session.sessionManager.getSessionFile();
	await root.close();
	await waiting.catch(() => {});

	const reopened = await startRoot({}, file);
	const [reported] = notificationsOf(reopened.session), short = await shortIn(reopened);
	assert.equal(textOf(reported.content), [
		`<agent-result name="done" id="${short(done)}" status="completed">\nanswer:one|seen:one\n</agent-result>`,
		`<agent-result name="running" id="${short(running)}" status="failed">\nInterrupted because you went offline.\n</agent-result>`,
	].join("\n\n"));
	await reopened.close();
});

const agentEntries = (file) => readJsonl(file).filter((entry) => entry.customType === "pi-agents-agent" || entry.customType === "pi-agents-input");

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
	// The root's own Session ID, a UUIDv7 of the same time, may share the first 8 characters.
	const short = (await shortIn(root))(id);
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
	await assert.rejects(root.call({ action: "read", target: "nobody" }), /^Error: No visible Agent matches "nobody"\. Use `list` to find Agents\.$/);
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
	const lines = readJsonl(file).map((entry) => {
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
	const owner = root.owner();
	const fullId = root.fullId(id);
	owner.agents.prompt(fullId, "two", "steer");
	await until(() => owner.agents.conversation(fullId).messages.filter((message) => message.role === "assistant").length === 2, "second answer");
	const messages = owner.agents.conversation(fullId).messages;
	assert.ok(messages.some((message) => message.role === "custom" && message.content === "two" && message.details.user), JSON.stringify(messages));
	assert.equal(messages.at(-1).role, "assistant");
	await root.session.waitForIdle();
	assert.equal(notificationsOf(root.session).length, 1);

	// The viewer shows the conversation as Pi's chat does: messages through their renderers, and `!` commands.
	owner.agents.conversation(fullId).session.recordBashResult("echo hi", { output: "hi\n", exitCode: 0, cancelled: false, truncated: false });
	const lines = await openTasksViewer(root.session, fullId, (viewer) => {
		const rendered = viewer.render(100).map((line) => stripVTControlCharacters(line).trimEnd()).join("\n");
		assert.match(rendered, /• worker .*back\n/);
		// A reply still streaming renders as streaming, as Pi tells Markdown transformers.
		viewer.streaming = { role: "assistant", content: [{ type: "text", text: "partial" }], timestamp: 0 };
		viewer.render(100);
		assert.equal(viewer.live.component.isStreaming, true);
		return rendered;
	});
	assert.match(lines, /\[pi-agents\] from \S+\n\n one\n/);
	assert.match(lines, /\n two\n/);
	assert.match(lines, /\$ echo hi\n[\s\S]*\bhi\n/);
	await root.close();
});

test("agent names the parameters a call lacks or its action does not take, and its limits in plain numbers", async (t) => {
	const root = await startRoot();
	t.after(() => root.close());
	const agentTool = root.session.getToolDefinition("agent");
	assert.match(agentTool.description, / share 3 execution slots and a limit of 8 inputs /);
	const param = (name) => agentTool.parameters.properties[name].description;
	assert.match(param("context"), /\(default: fresh\)\. `fresh` starts without the caller's conversation; `fork` snapshots it\.$/);
	assert.match(param("thinkingLevel"), /: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max` \(default/);
	assert.match(param("deliverAs"), /\(default: followUp\)\. `followUp`, for a new task: .* `steer`, to correct .* `write`, for notes it need not act on: like `steer`, but/);
	assert.match(param("state"), /: `running` \(processing an input\), `waiting` \(.*\), `queued` \(.*\), or `idle` \(nothing pending\)\.$/);
	await assert.rejects(root.call({ action: "spawn" }), /^Error: `name` and `message` are required for `spawn`\.$/);
	await assert.rejects(root.call({ action: "spawn", name: "a", message: " " }), /^Error: `message` is required for `spawn`\.$/);
	await assert.rejects(root.call({ action: "send", message: "x" }), /^Error: `target` is required for `send`\.$/);
	await assert.rejects(root.call({ action: "send", target: [] }), /^Error: `target` and `message` are required for `send`\.$/);
	await assert.rejects(root.call({ action: "read" }), /^Error: `target` is required for `read`\.$/);
	await assert.rejects(root.call({ action: "read", target: ["a", "b"] }), /^Error: `target` must name one Agent for `read`\.$/);
	await assert.rejects(root.call({ action: "interrupt" }), /^Error: `target` is required for `interrupt`\.$/);
	await assert.rejects(root.call({ action: "interrupt", target: [] }), /^Error: `target` is required for `interrupt`\.$/);
	await assert.rejects(root.call({ action: "interrupt", target: ["a", "b"] }), /^Error: `target` must name one Agent for `interrupt`\.$/);
	await assert.rejects(root.call({ action: "send", target: "a", message: "x", cwd: "/" }), /^Error: `cwd` is only valid for `spawn`\.$/);
	await assert.rejects(root.call({ action: "spawn", name: "a", message: "x", limit: 1 }), /^Error: `limit` is only valid for `list` and `read`\.$/);
	await assert.rejects(root.call({ action: "list", target: "a", timeout: 10 }), /^Error: `target` is only valid for `send`, `wait`, `read`, and `interrupt`\. `timeout` is only valid for `wait`\.$/);
});

test("an input carries the reply note in today's words, and a body is found under the notes inputs carried before", () => {
	const peer = { id: "ab", name: "peer" };
	assert.equal(messageText(peer, false, "followUp", "hi", ["ab"]), '<agent-message name="peer" id="ab" note="The sender does not see your answer; use `send` to reply">\nhi\n</agent-message>');
	for (const note of ["", ' note="Reply with send"', ' note="The sender does not see your answer; use send to reply"', ' note="The sender does not see your answer; use `send` to reply"'])
		assert.equal(messageBody(`<agent-message name="peer" id="ab"${note}>\nhi\n</agent-message>`, peer), "hi");
});

test("inputs queue for a slot and are rejected beyond the input limit", async () => {
	const root = await startRoot({ maxConcurrent: 1, maxOutstanding: 2 });
	root.state.hold = gate();
	assert.match(await root.call({ action: "spawn", name: "a", message: "one" }), /started\.$/);
	assert.match(await root.call({ action: "spawn", name: "b", message: "two" }), /queued: all 1 slots are busy\.$/);
	const listed = await root.call({ action: "list" });
	assert.match(listed, /^a \(\S+\)\s+running/m);
	assert.match(listed, /^b \(\S+\)\s+queued/m);
	await assert.rejects(root.call({ action: "send", target: "a", message: "three" }), /^Error: Input rejected: 2 inputs have not ended\. Wait for results or interrupt an Agent\.$/);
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

test("steer inputs that reach a running owned Agent go to its next model call together, whatever the user's steeringMode", async () => {
	// The default settings, which take steering messages one at a time.
	const root = await startRoot();
	root.state.hold = gate();
	await root.call({ action: "spawn", name: "worker", message: "one" });
	await root.waitBusy(1);
	await root.call({ action: "send", target: "worker", message: "two", deliverAs: "steer" });
	await root.call({ action: "send", target: "worker", message: "three", deliverAs: "steer" });
	root.state.hold.open();
	await root.call({ action: "wait", target: "worker", timeout: 10 });
	await root.session.waitForIdle();
	// The first turn's call, then one for both steers.
	assert.equal(root.state.agentCalls, 2);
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
	await delay(300);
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
	const owner = root.owner();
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
	const owner = root.owner();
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
	const owner = root.owner();
	const fullId = root.fullId(id);
	const { text, again } = await openTasksViewer(root.session, fullId, async (viewer) => {
		viewer.send("later", "followUp");
		viewer.send("now", "steer");
		// Another sender's input is not the user's to restore.
		await root.call({ action: "send", target: "worker", message: "other" });
		viewer.editor.setText("draft");
		viewer.editor.onEscape();
		// An Esc while the abort runs restores nothing again.
		viewer.editor.onEscape();
		const text = await until(() => viewer.editor.getText() !== "draft" && viewer.editor.getText(), "restored text");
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
		const again = await until(() => viewer.editor.getText() !== "draft" && viewer.editor.getText(), "restored follow-up");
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
		return { text, again };
	});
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
	const owner = root.owner();
	const fullId = root.fullId(id);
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
	const owner = root.owner();
	const fullId = root.fullId(id);
	const aborting = owner.agents.abortAgent(fullId);
	owner.agents.prompt(fullId, "during", "steer");
	assert.deepEqual(owner.agents.userQueue(fullId), [{ text: "during", delivery: "steer" }]);
	root.state.hold = gate();
	root.state.stuck = false;
	stopping.open();
	assert.equal(await aborting, true);
	await delay(100);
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
	const owner = root.owner();
	const fullId = root.fullId(id);
	const aborting = owner.agents.abortAgent(fullId);
	owner.agents.prompt(fullId, "held", "steer");
	root.state.hold = gate();
	root.state.stuck = false;
	stopping.open();
	await aborting;
	assert.deepEqual(owner.agents.accept(fullId, "result", "steer", { fromOwner: false, notice: { results: [] } }), { queued: false });
	await delay(100);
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
	const inputs = root.owner().agents.ownedTarget(id).record.inputs;
	await delay(100);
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
	const session = await createSession({ cwd, route, extensions: [EXTENSION, fixture("tree-extension.ts")], sessionManager, tools: ["agent"] });
	const widgets = new Map();
	await session.bindExtensions({ mode: "interactive", uiContext: noopUiContext({ setWidget: (key, content) => widgets.set(key, content) }) });
	const lines = () => widgets.get("pi-agents-queue")({ requestRender: () => {} }, plainTheme).render(80).map((line) => line.trim());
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
	await closeSession(session);
});

test("TreeScheduler.resume waits for an in-flight resume and preserves newer or nested suspended state on abort", async () => {
	const s = new TreeScheduler();
	const setupSuspended = async (root) => {
		await s.acquireQueued(root, "a", 1);
		assert.equal(s.suspend(root, "a"), true);
		await s.acquireQueued(root, "b", 1);
	};
	const expectWaitsForRelease = async (root, promise) => {
		let done = false;
		const tracked = promise.then(() => { done = true; });
		await delay(20);
		assert.equal(done, false);
		s.release(root, "b");
		await tracked;
		assert.equal(done, true);
	};

	// Parallel whileSuspended: second resume must wait for the slot instead of returning early.
	await setupSuspended("r1");
	const first = s.resume("r1", "a", 1);
	assert.equal(s.suspend("r1", "a"), true);
	await expectWaitsForRelease("r1", s.resume("r1", "a", 1));
	await first;
	assert.equal(s.hasCapacity("r1", 1), false);
	s.release("r1", "a");

	// Catch with suspended.get(id) !== state must not delete a newer suspended state.
	await setupSuspended("r2");
	const stale = s.resume("r2", "a", 1);
	s.release("r2", "a");
	s.release("r2", "b");
	await s.acquireQueued("r2", "a", 1);
	assert.equal(s.suspend("r2", "a"), true);
	await stale;
	await s.acquireQueued("r2", "b", 1);
	await expectWaitsForRelease("r2", s.resume("r2", "a", 1));
	s.release("r2", "a");

	// Catch with signal.aborted and state.count > 0 must not delete an active nested suspend.
	await setupSuspended("r3");
	const ac = new AbortController();
	const aborted = s.resume("r3", "a", 1, ac.signal);
	assert.equal(s.suspend("r3", "a"), true);
	ac.abort();
	await aborted;
	assert.equal(s.hasCapacity("r3", 1), false);
	await expectWaitsForRelease("r3", s.resume("r3", "a", 1));
	s.release("r3", "a");

	// Independent abort of a second waiter awaiting state.resuming returns immediately without waiting for the first.
	await setupSuspended("r4");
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
	const owner = root.owner();
	const { scheduler } = globalThis[Symbol.for("pi-agents:runtime")];
	root.state.hold = gate();
	root.state.stuck = true;
	await root.call({ action: "spawn", name: "a", message: "hold" });
	await root.waitBusy(1);
	const closing = root.close();
	await delay(20);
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
	const owner = root.owner();
	const bId = root.fullId(idOf(await root.call({ action: "spawn", name: "b", message: "init" })));
	await root.call({ action: "wait", target: "b", timeout: 10 });
	root.state.hold = gate();
	await root.call({ action: "spawn", name: "a", message: "hold" });
	await root.waitBusy(1);
	const busyBefore = root.state.busy;
	owner.agents.prompt(bId, "withdrawn", "followUp");
	assert.deepEqual(owner.agents.userQueue(bId, true), [{ text: "withdrawn", delivery: "followUp" }]);
	root.state.hold.open();
	await root.call({ action: "wait", target: "a", timeout: 10 });
	await delay(50);
	assert.equal(root.state.busy, busyBefore);
	assert.equal(owner.agents.counts(bId).state, "idle");
	await root.close();
});

test("an owned Agent whose extension fails to start fails its input, naming each extension on a line of its own", async () => {
	const dir = mkdtempSync(join(agentDir, "ext-"));
	const files = ["one", "two"].map((name) => {
		const file = join(dir, `${name}.mjs`);
		writeFileSync(file, `export default (pi) => { pi.on("session_start", () => { throw new Error("${name} broke"); }); };`);
		return file;
	});
	const root = await startRoot({ extensions: files });
	try {
		await root.call({ action: "spawn", name: "broken", message: "hello" });
		await root.call({ action: "wait", target: "broken", timeout: 30 });
		const result = textOf((await notification(root.session, /^<agent-result name="broken"/)).content);
		assert.ok(result.includes(`Failed to load extension "${files[0]}": one broke\nFailed to load extension "${files[1]}": two broke`), result);
	} finally {
		await root.close();
	}
});
