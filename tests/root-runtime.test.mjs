import "./isolated.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fixture } from "./helpers.mjs";

const home = mkdtempSync("/tmp/pa-root-runtime-");
Object.assign(process.env, { PI_CODING_AGENT_DIR: home, PI_AGENTS_STATE_DIR: join(home, "state") });
process.on("exit", () => rmSync(home, { recursive: true, force: true }));
const { pi, gate, until } = await import("./pi.mjs");
const { statePaths } = await import("../src/roots/paths.mjs");
const { listen, request } = await import("../src/roots/transport.mjs");
const loader = new pi.DefaultResourceLoader({
	cwd: home, agentDir: home, noExtensions: true, additionalExtensionPaths: [fixture("tree-extension.ts")],
});
await loader.reload();
assert.deepEqual(loader.getExtensions().errors, []);
const { createRootRuntime, createReporter, treeChanged, treeIdle } = globalThis.piAgentsTree;

/** Starts a root runtime on `manager` whose Session holds the messages `inSession` names. */
async function startRuntime(t, manager, receive = () => {}, { inSession = () => [], isTreeIdle = () => true } = {}) {
	const events = new Map();
	const runtime = createRootRuntime({ on: (event, handler) => events.set(event, handler), getSessionName: () => undefined, getAllTools: () => [{ name: "agent", sourceInfo: { path: "/agents/index.ts" } }] }, {
		receivedIds: inSession,
		treeIdle: isTreeIdle,
		receive,
	});
	t.after(() => runtime.stop());
	await runtime.start({
		cwd: home, sessionManager: manager, model: { provider: "test", id: "fake" },
		isIdle: () => true, hasPendingMessages: () => false, isProjectTrusted: () => true,
	});
	events.get("resources_discover")();
	return { runtime, events };
}

test("a root stays busy while it receives a message from another root", async (t) => {
	const manager = pi.SessionManager.create(home, join(home, "sessions"));
	const id = manager.getSessionId();
	const entered = gate();
	const receiving = gate();
	await startRuntime(t, manager, async () => {
		entered.open();
		await receiving.promise;
	}, { isTreeIdle: () => treeIdle(id) });
	const socket = statePaths().session(id);
	const receipt = request(socket, { action: "deliver", message: { id: "message", sender: { id: "sender" }, recipient: id, body: "work" } });
	await entered.promise;
	assert.equal((await request(socket, { action: "status" })).state, "running");
	receiving.open();
	await receipt;
	assert.equal((await request(socket, { action: "status" })).state, "idle");
});

test("a reporter whose end frame fails at shutdown stops reporting until the next start", async (t) => {
	t.after(async () => process.kill((await request(statePaths().daemon, { action: "status" })).pid, "SIGTERM"));
	const events = new Map();
	let reports = 0;
	createReporter({ on: (event, handler) => events.set(event, handler), getSessionName: () => undefined }, {
		treeIdle: () => true,
		liveWork: () => { reports++; return 0; },
		browsing: () => false,
	});
	// Like Pi's, a context throws once its extension is reloaded; the first one also fails the end frame.
	const context = (sessionManager) => ({
		cwd: home,
		stale: false,
		failing: false,
		get sessionManager() {
			if (this.stale) throw new Error("stale ctx");
			if (this.failing) throw new Error("end frame failed");
			return sessionManager;
		},
		isIdle: () => true,
		hasPendingMessages: () => false,
	});
	const first = context(pi.SessionManager.create(home, join(home, "sessions")));
	events.get("session_start")({}, first);
	await until(() => reports > 0, "the first report");
	events.get("agent_start")();
	first.failing = true;
	await assert.rejects(events.get("session_shutdown")(), /end frame failed/);
	first.stale = true;
	treeChanged();
	const before = reports;
	await delay(200);
	assert.equal(reports, before);

	events.get("session_start")({}, context(pi.SessionManager.create(home, join(home, "sessions"))));
	await until(() => reports > before, "a report after the next start");
});

test("an accepted message survives the recipient's exit and enters its Session once", async (t) => {
	const manager = pi.SessionManager.create(home, join(home, "sessions"));
	const id = manager.getSessionId();
	const mailboxFile = join(statePaths().state, "mailboxes", `${id}.json`);
	const inboxIds = () => JSON.parse(readFileSync(mailboxFile, "utf8")).inbox.map((message) => message.id);
	const socket = statePaths().session(id);
	const message = (name) => ({ id: name, sender: { id: "sender" }, recipient: id, body: name });
	const first = await startRuntime(t, manager);
	for (const name of ["queued", "entered"]) await request(socket, { action: "deliver", message: message(name) });
	assert.deepEqual(inboxIds(), ["queued", "entered"]);
	// It exits before its turn takes either message in.
	await first.runtime.stop();

	const received = [];
	const inSession = ["entered"];
	const second = await startRuntime(t, manager, (delivered) => { received.push(delivered.id); }, { inSession: () => inSession });
	await until(() => received.length > 0, "redelivery");
	// Until Pi writes the Session file, its entries are only in memory.
	assert.deepEqual(inboxIds(), ["queued", "entered"]);
	manager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
	second.events.get("agent_end")();
	assert.deepEqual(inboxIds(), ["queued"]);
	assert.deepEqual(await request(socket, { action: "deliver", message: message("queued") }), { accepted: true, messageId: "queued" });
	assert.deepEqual(received, ["queued"]);
	inSession.push("queued");
	second.events.get("agent_end")();
	assert.equal(existsSync(mailboxFile), false);
});

test("a host startup failure is reported immediately without an offline-write hint", async (t) => {
	const target = "failed-start-recipient";
	let calls = 0;
	const server = await listen(statePaths().session(target), {
		status: () => ({}),
		accept: () => {
			calls++;
			throw Object.assign(new Error("Host launch failed: spawn /missing/node ENOENT"), { code: "HOST_START_FAILED" });
		},
	});
	t.after(() => server.close());
	const { runtime } = await startRuntime(t, pi.SessionManager.create(home, join(home, "sessions")));
	await assert.rejects(runtime.send({ id: target, label: "worker" }, "write", "hello"), {
		message: "worker could not start: Host launch failed: spawn /missing/node ENOENT",
	});
	assert.equal(calls, 1);
});

test("a send whose call is aborted before the recipient answers fails as Pi's aborted tool calls do", async (t) => {
	const target = "aborted-recipient";
	const held = gate(), reached = gate();
	const server = await listen(statePaths().session(target), {
		status: () => ({}),
		accept: async (message) => { reached.open(); await held.promise; return { accepted: true, messageId: message.id }; },
	});
	t.after(() => { held.open(); return server.close(); });
	const { runtime } = await startRuntime(t, pi.SessionManager.create(home, join(home, "sessions")));
	const controller = new AbortController();
	const sending = runtime.send({ id: target, label: "worker" }, "write", "hello", controller.signal);
	await reached.promise;
	controller.abort();
	await assert.rejects(sending, { message: "Operation aborted" });
});

test("a send whose delivery is uncertain is sent again once with the same message ID", async (t) => {
	const target = "uncertain-recipient";
	const ids = [];
	const server = await listen(statePaths().session(target), {
		status: () => ({}),
		accept: (message) => {
			ids.push(message.id);
			if (ids.length === 1) throw Object.assign(new Error("Acknowledgement lost"), { code: "ETIMEDOUT", uncertainDelivery: true });
			return { accepted: true, messageId: message.id };
		},
	});
	t.after(() => server.close());
	const { runtime } = await startRuntime(t, pi.SessionManager.create(home, join(home, "sessions")));
	await runtime.send({ id: target, label: target }, "write", "hello");
	assert.equal(ids.length, 2);
	assert.equal(ids[0], ids[1]);
});

test("a root switching Pi refuses messages before keeping them, and counts one it is taking in as work", async (t) => {
	const manager = pi.SessionManager.create(home, join(home, "sessions"));
	const id = manager.getSessionId();
	const mailboxFile = join(statePaths().state, "mailboxes", `${id}.json`);
	const socket = statePaths().session(id);
	const message = (name) => ({ id: name, sender: { id: "sender" }, recipient: id, body: name });
	const received = [], entered = gate(), receiving = gate();
	const { runtime } = await startRuntime(t, manager, async (delivered) => {
		received.push(delivered.id);
		entered.open();
		await receiving.promise;
	});
	runtime.handOver.begin("switching");
	await assert.rejects(request(socket, { action: "deliver", message: message("refused") }), { code: "SERVER_CLOSED", uncertainDelivery: false });
	assert.equal(existsSync(mailboxFile), false);
	assert.deepEqual(received, []);
	runtime.handOver.end();
	assert.equal(runtime.handOver.busy(), false);
	const receipt = request(socket, { action: "deliver", message: message("refused") });
	await entered.promise;
	assert.equal(runtime.handOver.busy(), true);
	receiving.open();
	await receipt;
	assert.equal(runtime.handOver.busy(), false);
	assert.deepEqual(received, ["refused"]);
});

test("a sender delivers again through the daemon a message its recipient refused while switching Pi", async (t) => {
	const { sendViaDaemon } = await import("../src/daemon/client.mjs");
	const { fault } = await import("../src/roots/paths.mjs");
	const target = "switching-recipient";
	let calls = 0;
	const server = await listen(statePaths().session(target), {
		status: () => ({}),
		accept: (message) => {
			if (++calls < 3) throw fault("SERVER_CLOSED", "The Session is switching to updated code; the message was not taken", { uncertainDelivery: false });
			return { accepted: true, messageId: message.id };
		},
	});
	t.after(async () => {
		await server.close();
		process.kill((await request(statePaths().daemon, { action: "status" })).pid, "SIGTERM");
	});
	const result = await sendViaDaemon(statePaths(), { id: "again", sender: { id: "sender" }, recipient: target, body: "hello" }, { sessionDir: join(home, "sessions") });
	assert.deepEqual([result.messageId, calls], ["again", 3]);
});

test("a server closing before it reads a request answers that it was not invoked, so that a sender may send it again", async () => {
	const net = await import("node:net");
	let accepted = 0;
	const socketPath = statePaths().session("closing-recipient");
	const server = await listen(socketPath, { status: () => ({}), accept: () => { accepted++; return {}; } });
	const socket = net.connect(socketPath);
	await new Promise((resolve) => socket.once("connect", resolve));
	await delay(50);
	let reply = "";
	socket.on("data", (data) => { reply += data; });
	const closed = new Promise((resolve) => socket.once("close", resolve));
	// Sent, but not read before the server closes.
	socket.write(`${JSON.stringify({ action: "deliver", message: { id: "late", sender: { id: "sender" }, recipient: "closing-recipient", body: "hello" } })}\n`);
	await server.close();
	await closed;
	assert.deepEqual(JSON.parse(reply), { ok: false, error: { code: "SERVER_CLOSED", message: "Server is closing; request was not invoked", uncertainDelivery: false } });
	assert.equal(accepted, 0);
});

test("a root whose Pi is out of date wakes another with the Pi a later Session ran, named also where Pi's override names one", async (t) => {
	const { writeFileSync, mkdirSync } = await import("node:fs");
	const next = join(home, "next-pi");
	mkdirSync(next, { recursive: true });
	writeFileSync(join(next, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "0.0.1-next" }));
	const launches = [];
	const daemon = await listen(statePaths().daemon, {
		status: () => ({ ready: true }),
		accept: (message, { launch }) => { launches.push(launch); return { accepted: true, messageId: message.id }; },
	});
	t.after(() => daemon.close());
	const saved = process.env.PI_PACKAGE_DIR;
	t.after(() => { if (saved === undefined) delete process.env.PI_PACKAGE_DIR; else process.env.PI_PACKAGE_DIR = saved; });
	const { runtime } = await startRuntime(t, pi.SessionManager.create(home, join(home, "sessions")));
	process.env.PI_PACKAGE_DIR = "/old/pi";
	await runtime.send({ id: "woken", label: "woken" }, "followUp", "hello");
	assert.notEqual(launches[0].args[0], join(next, "dist/cli.js"));
	assert.equal(launches[0].env.PI_PACKAGE_DIR, "/old/pi");
	mkdirSync(join(statePaths().state, "pi"), { recursive: true });
	writeFileSync(join(statePaths().state, "pi", "seen.json"), JSON.stringify({ dir: next, id: "later" }));
	await runtime.send({ id: "woken", label: "woken" }, "followUp", "hello");
	assert.deepEqual([launches[1].args[0], launches[1].env.PI_PACKAGE_DIR], [join(next, "dist/cli.js"), next]);
});

test("a failed send says why in whole sentences, and a timeout that may have delivered does not ask to send again", async () => {
	const { sendError } = await import("../src/roots/runtime.ts");
	const err = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });
	assert.equal(sendError('"main"', err("UNAVAILABLE", "it has no available model")), '"main" cannot take messages because it has no available model.');
	assert.equal(sendError('"main"', err("ETIMEDOUT", "Acknowledgement timed out")), '"main" did not confirm the message in time. It may have received it.');
	assert.equal(sendError('"main"', err("ETIMEDOUT", "Acknowledgement timed out", { uncertainDelivery: false })), '"main" did not accept the message in time. Try again later.');
	assert.equal(sendError('"main"', err("EOTHER", "boom")), 'Sending to "main" failed: boom');
});
