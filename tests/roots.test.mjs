import "./isolated.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fixture, killAndWait, readJsonl, sessionHeader, sessionStatus, spawnLockHolder } from "./helpers.mjs";

// Everything a woken root needs is inherited through the environment.
const home = mkdtempSync("/tmp/pa-roots-");
const agentDir = join(home, "agent");
const sessionDir = join(agentDir, "sessions");
const model = fixture("model.ts");
mkdirSync(agentDir, { recursive: true });
writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ extensions: [model] }));
Object.assign(process.env, {
	PI_CODING_AGENT_DIR: agentDir,
	PI_AGENTS_STATE_DIR: join(home, "state"),
	PI_OFFLINE: "1",
	PI_SKIP_VERSION_CHECK: "1",
	PI_TELEMETRY: "0",
});
const { pi, PI_PACKAGE, EXTENSION: extension, textOf, until, closeSession, execTool } = await import("./pi.mjs");
const { statePaths } = await import("../src/roots/paths.mjs");
const { ensureDaemon, sendViaDaemon } = await import("../src/daemon/client.mjs");
const { openStream, request } = await import("../src/roots/transport.mjs");
const { hostSessionFile, listHosts } = await import("../src/host/client.mjs");
const { reserve } = await import("../src/roots/locks.mjs");
const { default: lockExtension } = await import("../src/roots/lock-extension.mjs");
const paths = statePaths();
const cli = join(PI_PACKAGE, "dist/bundle/cli.js");

/** Writes a root Session that is not loaded anywhere. */
function offlineRoot(id, name) {
	const cwd = mkdtempSync(join(home, "cwd-"));
	const dir = join(sessionDir, `--${id}--`);
	mkdirSync(dir, { recursive: true });
	const file = join(dir, `${id}.jsonl`);
	const timestamp = new Date().toISOString();
	writeFileSync(file, [
		{ type: "session", version: 3, id, cwd, timestamp },
		{ type: "model_change", id: "m", parentId: null, provider: "agents-test", modelId: "fake", timestamp },
		{ type: "session_info", id: "n", parentId: "m", name, timestamp },
	].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
	return { id, cwd, file };
}

const children = [];
function runPi(args, cwd) {
	const child = spawn(process.execPath, [cli, "--mode", "rpc", "-e", extension, ...args], { cwd, stdio: ["pipe", "pipe", "pipe"] });
	let output = "";
	child.stdout.setEncoding("utf8").on("data", (text) => { output += text; });
	child.stderr.setEncoding("utf8").on("data", (text) => { output += text; });
	const exited = new Promise((resolve) => child.once("exit", resolve));
	children.push(child);
	return { child, exited, output: () => output };
}

/** A root Agent in this process that calls the `agent` tool directly. */
async function startRoot() {
	const cwd = mkdtempSync(join(home, "cwd-"));
	const settingsManager = pi.SettingsManager.create(cwd, agentDir, { projectTrusted: true });
	const resourceLoader = new pi.DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, additionalExtensionPaths: [extension, model] });
	await resourceLoader.reload();
	const sessionManager = pi.SessionManager.create(cwd, join(sessionDir, "--sender--"));
	const { session } = await pi.createAgentSession({ cwd, agentDir, settingsManager, resourceLoader, sessionManager, tools: ["agent"] });
	await session.setModel(session.modelRuntime.getModel("agents-test", "fake"));
	await session.bindExtensions({ mode: "print" });
	sessionManager.appendSessionInfo("sender");
	let calls = 0;
	const call = async (args) => textOf((await execTool(session, "agent", args, { id: `test-${++calls}` })).content);
	return { session, sessionManager, call };
}

const sender = await startRoot();

after(async () => {
	for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	try {
		const daemon = await request(paths.daemon, { action: "status" }, { timeoutMs: 1000 });
		process.kill(daemon.pid, "SIGTERM");
	} catch { /* the daemon did not start */ }
	for (const host of await listHosts(paths)) process.kill(host.pid, "SIGTERM");
	await closeSession(sender.session);
	rmSync(home, { recursive: true, force: true });
});

test("an input starts the offline root in a host on its active branch, which answers", async () => {
	const target = offlineRoot("offline-a", "reviewer");
	const timestamp = new Date().toISOString();
	appendFileSync(target.file, [
		{ type: "model_change", id: "abandoned", parentId: "n", provider: "unavailable", modelId: "missing", timestamp },
		{ type: "session_info", id: "active", parentId: "n", name: "reviewer", timestamp },
	].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
	// The model is the one the active branch sets, not the abandoned branch's later change.
	assert.match(await sender.call({ action: "list", query: "reviewer" }), /reviewer \(offline-\)  idle  agents-test\/fake  \//);
	assert.equal(await sender.call({ action: "send", target: "reviewer", message: "hello" }), "Input accepted by reviewer (offline-).");
	const answered = await until(() => readJsonl(target.file).find((entry) => entry.type === "message" && entry.message.role === "assistant"), "answer");
	assert.match(textOf(answered.message.content), /^answer:<agent-message name="sender" [^>]*note="The sender does not see your answer; use send to reply">\nhello\n/);
	const [host] = (await listHosts(paths)).filter((entry) => entry.session?.id === target.id);
	assert.equal(host.attached, false);
	// The host gives up the Session once Pi exits.
	process.kill(host.pid, "SIGTERM");
	await until(() => {
		try {
			reserve(paths.locks, target.file, target.id).release();
			return true;
		} catch (error) {
			if (error.code !== "SESSION_OCCUPIED") throw error;
		}
	}, "host exit");
	assert.equal(existsSync(paths.session(target.id)), false);
});

test("the daemon recovers launch paths supplied by a sender whose installation was removed", async () => {
	const target = offlineRoot("upgraded-root", "upgraded-root");
	const message = { id: "upgraded-message", sender: { id: "sender" }, recipient: target.id, body: "hello" };
	const receipt = await sendViaDaemon(paths, message, {
		sessionDir,
		launch: { command: join(home, "removed-node"), args: [join(home, "removed-cli.js"), "-e", extension], env: process.env },
	});
	assert.equal(receipt.messageId, message.id);
	assert.equal(receipt.accepted, true);
	await until(() => readJsonl(target.file).some((entry) => entry.type === "message" && entry.message.role === "assistant"), "upgraded root answer");
	const host = (await listHosts(paths)).find((entry) => entry.session?.id === target.id);
	process.kill(host.pid, "SIGTERM");
});

test("a Pi that exits before accepting the message reports a startup failure", async () => {
	const target = offlineRoot("failed-start", "failed-start");
	const script = join(home, "broken-pi.mjs");
	writeFileSync(script, 'import "./missing-module.mjs";');
	await assert.rejects(sendViaDaemon(paths, {
		id: "failed-start-message", sender: { id: "sender" }, recipient: target.id, body: "hello",
	}, {
		sessionDir, timeoutMs: 5000,
		launch: { command: process.execPath, args: [script], env: process.env },
	}), { code: "HOST_START_FAILED", remote: true });
});

test("a disowned Agent is a root in a host of its own, which replies to its spawner", async () => {
	const cwd = mkdtempSync(join(home, "cwd-"));
	await assert.rejects(sender.call({ action: "spawn", name: "x", message: "m", disown: true, context: "fork" }), /Only an owned Agent can fork the caller's context/);
	assert.match(await sender.call({ action: "spawn", name: "keeper", message: "hello", cwd, disown: true }), /^Agent keeper \(\S+\) started\.$/);
	const listed = await until(async () => (await listHosts(paths)).find((entry) => entry.session?.name === "keeper"), "host");
	assert.deepEqual([listed.session.cwd, listed.attached], [cwd, false]);
	const file = hostSessionFile(listed);
	assert.equal(readJsonl(file)[0].cwd, cwd);
	assert.ok(!readJsonl(file).some((entry) => entry.customType === "pi-agents-tree"));
	const answered = await until(() => readJsonl(file).find((entry) => entry.type === "message" && entry.message.role === "assistant"), "answer");
	assert.match(textOf(answered.message.content), /^answer:<agent-message name="sender" [^>]*note="The sender does not see your answer; use send to reply">\nhello\n/);
	process.kill(listed.pid, "SIGTERM");
	await until(async () => !(await listHosts(paths)).some((entry) => entry.pid === listed.pid), "host exit");
});

test("a root whose Session another process holds without answering is busy", async () => {
	const target = offlineRoot("held-d", "held");
	const holder = await spawnLockHolder(paths.locks, target.file, "held-d");
	children.push(holder);
	assert.match(await sender.call({ action: "list", query: "held" }), /held \(held-d\)\s+running/);
	await killAndWait(holder);
	assert.match(await sender.call({ action: "list", query: "held" }), /held \(held-d\)\s+idle/);
});

test("a write to an offline root is rejected and does not wake it", async () => {
	const target = offlineRoot("offline-w", "dormant");
	await assert.rejects(sender.call({ action: "send", target: "dormant", message: "note", deliverAs: "write" }), /dormant \(\S+\) is offline, and a write does not start it\. Send an input instead\./);
	reserve(paths.locks, target.file, target.id).release();
	assert.equal(existsSync(paths.session(target.id)), false);
	assert.equal(readJsonl(target.file).length, 3);
});

test("with PI_AGENTS_NO_WAKE=1, inputs reach a live root directly and never wake an offline one", async () => {
	const live = offlineRoot("nowake-live", "nowake-live");
	const release = join(home, "nowake-release");
	process.env.AGENTS_TEST_RELEASE = release;
	const { child } = runPi(["--session", live.file], live.cwd);
	delete process.env.AGENTS_TEST_RELEASE;
	const status = () => sessionStatus(paths.session(live.id));
	await until(async () => (await status())?.ready, "live root");
	child.stdin.write(`${JSON.stringify({ type: "prompt", message: "hold" })}\n`);
	await until(async () => (await status())?.state === "running", "held turn");
	const dormant = offlineRoot("nowake-off", "nowake-off");
	// A stopped daemon routes nothing, so every send below bypasses it.
	const daemon = await ensureDaemon(paths, { sessionDir });
	process.kill(daemon.pid, "SIGSTOP");
	process.env.PI_AGENTS_NO_WAKE = "1";
	try {
		assert.match(await sender.call({ action: "send", target: "nowake-live", message: "second" }), /^Input accepted by nowake-live \(\S+\), queued: its current turn is in progress\.$/);
		assert.match(await sender.call({ action: "send", target: "nowake-live", message: "third", deliverAs: "steer" }), /^Input accepted by nowake-live \(\S+\)\.$/);
		for (const deliverAs of ["followUp", "steer"]) await assert.rejects(sender.call({ action: "send", target: "nowake-off", message: "hi", deliverAs }), /nowake-off \(\S+\) is offline\.$/);
	} finally {
		delete process.env.PI_AGENTS_NO_WAKE;
		process.kill(daemon.pid, "SIGCONT");
	}
	writeFileSync(release, "");
	const answered = (text) => readJsonl(live.file).some((entry) => entry.type === "message" && entry.message.role === "assistant" && textOf(entry.message.content).includes(`\n${text}\n`));
	await until(() => answered("third") && answered("second"), "steer and followUp answers");
	reserve(paths.locks, dormant.file, dormant.id).release();
	assert.equal(existsSync(paths.session(dormant.id)), false);
	assert.equal(readJsonl(dormant.file).length, 3);
	child.kill("SIGTERM");
	// Spawning a disowned Agent still starts it.
	process.env.PI_AGENTS_NO_WAKE = "1";
	try {
		assert.match(await sender.call({ action: "spawn", name: "nowake-kid", message: "hello", disown: true }), /^Agent nowake-kid \(\S+\) started\.$/);
	} finally {
		delete process.env.PI_AGENTS_NO_WAKE;
	}
	const kid = await until(async () => (await listHosts(paths)).find((entry) => entry.session?.name === "nowake-kid"), "kid host");
	await until(() => readJsonl(hostSessionFile(kid)).some((entry) => entry.type === "message" && entry.message.role === "assistant"), "kid answer");
	process.kill(kid.pid, "SIGTERM");
});

test("an offline root the workbench marks by its real path behind a symlinked session directory is listed once", async () => {
	const real = mkdtempSync(join(home, "real-"));
	symlinkSync(real, join(sessionDir, "--linked--"));
	const file = join(real, "linked-e.jsonl");
	writeFileSync(file, sessionHeader("linked-e", real));
	mkdirSync(paths.state, { recursive: true });
	const marks = existsSync(paths.workbench) ? JSON.parse(readFileSync(paths.workbench, "utf8")) : { version: 1, sessions: {} };
	marks.sessions["linked-e"] = { sessionFile: file };
	writeFileSync(paths.workbench, JSON.stringify(marks));
	assert.equal((await sender.call({ action: "list", query: "linked-e" })).match(/linked-e/g)?.length, 1);
	await assert.rejects(sender.call({ action: "send", target: "linked", message: "note", deliverAs: "write" }), / linked-e is offline, and a write/);
});

test("a root in another process is listed with its state and cannot be opened twice", async () => {
	const target = offlineRoot("live-c", "live");
	const first = runPi(["--session", target.file], target.cwd);
	await until(async () => (await sessionStatus(paths.session(target.id)))?.ready, "live root");
	assert.match(await sender.call({ action: "list", query: "live" }), /live \(live-c\)\s+idle/);

	const second = runPi(["--session", target.file], target.cwd);
	await second.exited;
	assert.match(second.output(), /Session live-c is in use/);
	assert.equal(first.child.exitCode, null);

	const handlers = new Map();
	lockExtension({ on: (event, handler) => handlers.set(event, handler) });
	let notice, dialog = false, shutdown = false;
	await handlers.get("session_start")({ reason: "startup" }, {
		mode: "tui", hasUI: true,
		sessionManager: { getSessionFile: () => target.file, getSessionId: () => target.id },
		ui: {
			notify(message) { notice = message; },
			select() { dialog = true; return new Promise(() => {}); },
		},
		shutdown() { shutdown = true; },
	});
	assert.match(notice ?? "", /Session live-c is in use/);
	assert.equal(dialog, false);
	assert.equal(shutdown, true);

	await sender.call({ action: "send", target: "live-c", message: "note", deliverAs: "write" });
	await until(() => readJsonl(target.file).some((entry) => entry.type === "custom_message" && entry.content.startsWith('<agent-message name="sender" ') && entry.content.includes("\nnote\n")), "write");
});

test("a followUp to a root in a turn reports that it is queued", async () => {
	const target = offlineRoot("busy-f", "busy");
	const release = join(home, "busy-release");
	process.env.AGENTS_TEST_RELEASE = release;
	const { child } = runPi(["--session", target.file], target.cwd);
	delete process.env.AGENTS_TEST_RELEASE;
	const status = () => sessionStatus(paths.session(target.id));
	await until(async () => (await status())?.ready, "busy root");
	const answered = (text) => readJsonl(target.file).some((entry) => entry.type === "message" && entry.message.role === "assistant" && textOf(entry.message.content).includes(`\n${text}\n`));
	assert.equal(await sender.call({ action: "send", target: "busy-f", message: "first" }), "Input accepted by busy (busy-f).");
	await until(async () => answered("first") && (await status())?.state === "idle", "first answer");
	child.stdin.write(`${JSON.stringify({ type: "prompt", message: "hold" })}\n`);
	await until(async () => (await status())?.state === "running", "held turn");
	assert.equal(await sender.call({ action: "send", target: "busy-f", message: "second" }), "Input accepted by busy (busy-f), queued: its current turn is in progress.");
	assert.equal(await sender.call({ action: "send", target: "busy-f", message: "third", deliverAs: "steer" }), "Input accepted by busy (busy-f).");
	writeFileSync(release, "");
	await until(() => answered("second"), "queued answer");
	child.kill("SIGTERM");
});

test("a resumed root shows its last reply in the workbench before its next turn", async () => {
	const target = offlineRoot("resumed-e", "resumed");
	const timestamp = new Date().toISOString();
	appendFileSync(target.file, JSON.stringify({ type: "message", id: "r", parentId: "n", timestamp, message: {
		role: "assistant", content: [{ type: "text", text: "earlier reply" }], api: "agents-test-api", provider: "agents-test", model: "fake",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop", timestamp: Date.now(),
	} }) + "\n");
	runPi(["--session", target.file], target.cwd);
	let rows = [];
	const workbench = await until(async () => {
		try { return await openStream(paths.daemon, { action: "stream", role: "workbench" }, { onMessage: (message) => { rows = message.sessions ?? rows; } }); }
		catch (error) { if (!["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error; }
	}, "daemon");
	try {
		const row = await until(() => rows.find((entry) => entry.id === target.id && entry.running), "running row");
		assert.equal(row.reply, "earlier reply");
	} finally { workbench.close(); }
});
