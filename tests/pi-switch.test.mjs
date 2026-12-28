import "./isolated.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import net from "node:net";
import { join } from "node:path";
import { mock, test } from "node:test";
import { pathToFileURL } from "node:url";

const home = mkdtempSync("/tmp/pa-switch-");
process.env.PI_AGENTS_STATE_DIR = join(home, "state");
process.on("exit", () => rmSync(home, { recursive: true, force: true }));
const { pi, until, PI_PACKAGE } = await import("./pi.mjs");
const { nextPi, notePiPackage } = await import("../src/pi.mjs");
const { FRAME, frame } = await import("../src/host/frames.mjs");
const { statePaths } = await import("../src/roots/paths.mjs");
const paths = statePaths();
const PACKAGE = "@earendil-works/pi-coding-agent";
registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === PACKAGE) return { url: pathToFileURL(join(PI_PACKAGE, "dist/index.js")).href, shortCircuit: true };
		return nextResolve(specifier, context);
	},
});

const IDLE = 5 * 60_000;
const REPLY = "The Session is restarting on updated code; send it again.";
// The words of Pi's own warning, from the Pi that has them.
const piWords = readFileSync(join(PI_PACKAGE, "dist/config.js"), "utf8").includes("export function detectInstallChange");
const piNotice = (version, id) => `${piWords
	? version ? `Pi was updated to ${version} while this session was running (${pi.VERSION})` : "The Pi installation this session runs from was removed or replaced"
	: version ? `Pi ${version} is installed; this session runs ${pi.VERSION}` : `The Pi this session runs (${pi.VERSION}) was removed or replaced`}. Quit and reopen it with \`pd attach ${id}\` to switch.`;

const fakePi = (name, version) => {
	const dir = join(home, name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "package.json"), JSON.stringify({ name: PACKAGE, version }));
	return dir;
};

test("a Pi is out of date once its directory holds another version or none, or a later session ran another version elsewhere", () => {
	const remember = join(home, "remember");
	const own = fakePi("own", "1.0.0");
	assert.equal(nextPi(remember, own, "1.0.0"), undefined);
	// A copy of the same version in another directory is not another Pi.
	notePiPackage(remember, fakePi("copy", "1.0.0"));
	assert.equal(nextPi(remember, own, "1.0.0"), undefined);
	const next = fakePi("next", "1.1.0");
	notePiPackage(remember, next);
	assert.deepEqual(nextPi(remember, own, "1.0.0"), { dir: next, version: "1.1.0" });
	// The Pi that later session ran is current, also for an older one when that is the latest.
	assert.equal(nextPi(remember, next, "1.1.0"), undefined);
	assert.deepEqual(nextPi(remember, fakePi("newer", "1.2.0"), "1.2.0"), { dir: next, version: "1.1.0" });
	// A noted directory that is gone says nothing.
	rmSync(next, { recursive: true });
	assert.equal(nextPi(remember, own, "1.0.0"), undefined);
	// Its own directory replaced in place, or removed.
	writeFileSync(join(own, "package.json"), JSON.stringify({ name: PACKAGE, version: "1.2.0" }));
	assert.deepEqual(nextPi(remember, own, "1.0.0"), { dir: own, version: "1.2.0" });
	rmSync(join(own, "package.json"));
	assert.deepEqual(nextPi(remember, own, "1.0.0"), {});
	const later = fakePi("later", "1.3.0");
	notePiPackage(remember, later);
	assert.deepEqual(nextPi(remember, own, "1.0.0"), { dir: later, version: "1.3.0" });
	// Without a directory of its own, only a later session tells.
	assert.equal(nextPi(remember, undefined, "1.3.0"), undefined);
	assert.deepEqual(nextPi(remember, undefined, "1.0.0"), { dir: later, version: "1.3.0" });
});

let instances = 0;
/**
 * Loads the host extension in a host of its own, on the fake clock, and starts a Session `id` in it. `state` drives what
 * the extension sees; `begin` runs as a hand-over begins.
 */
async function hosted(t, { id = `s${instances + 1}`, attached = false, begin } = {}) {
	const n = ++instances;
	const socketPath = join(home, `h-${n}.sock`);
	let peer;
	const connected = Promise.withResolvers();
	const server = net.createServer((socket) => { peer = socket; connected.resolve(); });
	await new Promise((resolve) => server.listen(socketPath, resolve));
	const saved = ["PI_AGENTS_HOST", "PI_AGENTS_HOST_PID", "PI_AGENTS_HOST_ATTACHED"].map((name) => [name, process.env[name]]);
	Object.assign(process.env, { PI_AGENTS_HOST: socketPath, PI_AGENTS_HOST_PID: String(process.ppid), PI_AGENTS_HOST_ATTACHED: attached ? "1" : "0" });
	const sessionFile = join(home, `${id}.jsonl`);
	writeFileSync(sessionFile, "");
	const state = { idle: true, pending: false, treeIdle: true, rpcClients: 1, busy: false, awaited: [], inflight: false, next: undefined, shutdowns: 0, notices: [], begun: [], ended: 0 };
	const handlers = new Map();
	const pi = {
		on: (event, fn) => handlers.set(event, fn),
		registerCommand: () => {},
		getSessionName: () => undefined,
		events: { emit: (event, query) => { if (event === "session:busy" && state.busy) { query.busy = true; query.awaitedJobs?.push(...state.awaited); } } },
	};
	const handOver = {
		next: () => state.next,
		busy: () => state.inflight,
		begin: (reply) => { state.begun.push(reply); begin?.(state); },
		end: () => { state.ended++; },
	};
	let host;
	try {
		const { hostExtension } = await import(`../src/host/extension.ts?switch=${n}`);
		host = hostExtension(pi, { treeIdle: () => state.treeIdle, rpcClients: () => state.rpcClients, handOver });
	} finally { for (const [name, value] of saved) if (value === undefined) delete process.env[name]; else process.env[name] = value; }
	const ctx = {
		cwd: home,
		isIdle: () => state.idle,
		hasPendingMessages: () => state.pending,
		shutdown: () => { state.shutdowns++; },
		ui: { notify: (message, type) => state.notices.push([message, type]) },
		sessionManager: { getSessionId: () => id, getSessionFile: () => sessionFile, getEntries: () => [] },
	};
	handlers.get("session_start")({}, ctx);
	await connected.promise;
	let stopped = false;
	const stop = () => { if (!stopped) { stopped = true; handlers.get("session_shutdown")({}, ctx); } };
	t.after(() => { stop(); peer?.destroy(); server.close(); });
	return {
		state, stop,
		endTurn: (messages) => handlers.get("agent_end")({ type: "agent_end", messages }),
		async setAttached(value) {
			peer.write(frame(FRAME.control, { type: "attached", attached: value }));
			await until(() => host.attached() === value, "attached state");
		},
	};
}

/** The fake clock, for setInterval and Date. */
function clock(t) {
	mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_000_000 });
	t.after(() => mock.timers.reset());
	return (ms) => { for (let i = 0; i < ms / 1000; i++) mock.timers.tick(1000); };
}

test("a detached Session out of date switches once idle for 5 minutes, with an RPC client connected, which otherwise keeps it", async (t) => {
	const tick = clock(t);
	const { state } = await hosted(t);
	tick(11 * 60_000);
	assert.equal(state.shutdowns, 0);
	state.next = { version: "9.9.9" };
	tick(IDLE);
	assert.deepEqual([state.shutdowns, state.begun], [0, []]);
	tick(1000);
	assert.deepEqual([state.shutdowns, state.ended], [1, 0]);
	assert.deepEqual(state.begun, [REPLY]);
	// Once it switches, nothing more happens.
	tick(60_000);
	assert.deepEqual([state.shutdowns, state.begun.length, state.ended], [1, 1, 0]);
});

test("a Session out of date does not switch while a turn runs, input waits, an owned Agent works, a command is handled, or an extension is busy", async (t) => {
	const tick = clock(t);
	const blockers = {
		"a running turn": (state, on) => { state.idle = !on; },
		"pending input": (state, on) => { state.pending = on; },
		"a busy owned Agent": (state, on) => { state.treeIdle = !on; },
		"a command or message being handled": (state, on) => { state.inflight = on; },
		// As pi-exec answers while a background command runs.
		"a background command": (state, on) => { state.busy = on; },
	};
	for (const [name, block] of Object.entries(blockers)) {
		const { state } = await hosted(t);
		state.next = {};
		const set = () => block(state, true), clear = () => block(state, false);
		set();
		tick(5 * 60_000);
		assert.equal(state.shutdowns, 0, name);
		// It must stay clear for 5 minutes.
		clear();
		tick(15_000);
		set();
		tick(1000);
		clear();
		tick(IDLE);
		assert.equal(state.shutdowns, 0, name);
		tick(1000);
		assert.equal(state.shutdowns, 1, name);
		assert.deepEqual(state.begun, [REPLY]);
	}
});

test("a hand-over is called off when work arrives as it begins", async (t) => {
	const tick = clock(t);
	let arrive = true;
	const { state } = await hosted(t, { begin: (s) => { if (arrive) { arrive = false; s.inflight = true; } } });
	state.next = { version: "9.9.9" };
	tick(IDLE + 1000);
	assert.deepEqual([state.begun.length, state.ended, state.shutdowns], [1, 1, 0]);
	state.inflight = false;
	tick(IDLE);
	assert.equal(state.shutdowns, 0);
	tick(1000);
	assert.deepEqual([state.begun.length, state.ended, state.shutdowns], [2, 1, 1]);
});

test("an attached terminal gets one notice and keeps its Session, which switches once detached", async (t) => {
	const tick = clock(t);
	const { state, setAttached } = await hosted(t, { attached: true });
	state.next = { version: "9.9.9" };
	tick(1000);
	assert.deepEqual(state.notices, [[piNotice("9.9.9", `s${instances}`), "warning"]]);
	tick(20 * 60_000);
	await setAttached(false);
	await setAttached(true);
	tick(60_000);
	assert.deepEqual([state.notices.length, state.shutdowns], [1, 0]);
	await setAttached(false);
	tick(IDLE + 1000);
	assert.deepEqual([state.notices.length, state.shutdowns], [1, 1]);
	// Without the other Pi's version.
	const other = await hosted(t, { attached: true });
	other.state.next = {};
	tick(1000);
	assert.deepEqual(other.state.notices, [[piNotice(undefined, `s${instances}`), "warning"]]);
});

test("a switch logs why, how long the Session took to exit and to reopen, the commands its exit interrupted, and its first turn's cache use", async (t) => {
	const tick = clock(t);
	const log = () => existsSync(paths.hostLog) ? readFileSync(paths.hostLog, "utf8") : "";
	const record = join(paths.state, "switches", "logged.json");
	const first = await hosted(t, { id: "logged" });
	first.state.next = { version: "9.9.9" };
	tick(5000);
	first.state.next = undefined;
	tick(5000);
	// Out of date from here.
	first.state.next = { version: "9.9.9" };
	tick(IDLE + 1000);
	assert.equal(first.state.shutdowns, 1);
	first.state.busy = true;
	first.state.awaited = ["job-1", "job-2"];
	first.stop();
	assert.ok(existsSync(record));
	tick(2000);
	const second = await hosted(t, { id: "logged" });
	assert.equal(existsSync(record), false);
	assert.equal(log(), "");
	const usage = (cacheRead, cacheWrite) => ({ role: "assistant", usage: { input: 1, output: 1, cacheRead, cacheWrite } });
	second.endTurn([{ role: "user" }, usage(100, 5), usage(200, 0)]);
	second.endTurn([usage(1, 1)]);
	assert.equal(log(), `[pi-agents] switch reason="pi ${pi.VERSION}→9.9.9" stale_to_exit_ms=${IDLE} interrupted_commands=2 exit_to_reopen_ms=2000 first_turn_cache_read=300 first_turn_cache_write=5\n`);
	// One that stops before a turn logs without the cache.
	second.state.next = {};
	tick(IDLE + 1000);
	second.stop();
	(await hosted(t, { id: "logged" })).stop();
	assert.equal(log().split("\n")[1], `[pi-agents] switch reason="pi ${pi.VERSION}→?" stale_to_exit_ms=${IDLE} interrupted_commands=0 exit_to_reopen_ms=0`);
	// A Session that did not switch logs nothing.
	const plain = await hosted(t, { id: "plain" });
	plain.stop();
	await hosted(t, { id: "plain" });
	assert.equal(log().split("\n").length, 3);
});

test("a Session whose Node is gone, as after an upgrade, is out of date, and the switch logs it", async (t) => {
	const tick = clock(t);
	const log = () => existsSync(paths.hostLog) ? readFileSync(paths.hostLog, "utf8") : "";
	const { state, stop } = await hosted(t, { id: "node-gone" });
	tick(IDLE + 1000);
	assert.equal(state.shutdowns, 0);
	const execPath = process.execPath, gone = join(home, "gone/node");
	process.execPath = gone;
	t.after(() => { process.execPath = execPath; });
	tick(IDLE + 1000);
	assert.deepEqual([state.begun, state.shutdowns], [[REPLY], 1]);
	stop();
	process.execPath = execPath;
	(await hosted(t, { id: "node-gone" })).stop();
	assert.match(log(), new RegExp(`reason="node ${gone} gone" `));
});

test("an attached terminal gets one notice for extensions with new commits, naming them, and the Session switches once detached", async (t) => {
	const { execFileSync } = await import("node:child_process");
	const { trackCode } = await import("../src/host/code.mjs");
	const plugins = ["alpha", "beta"].map((name) => {
		const dir = join(home, `plugins/${name}`);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "index.mjs"), "");
		const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir });
		git("init", "-q"); git("add", "-A"); git("commit", "-qm", "first");
		trackCode([join(dir, "index.mjs")]);
		return () => { writeFileSync(join(dir, "index.mjs"), "// next"); git("commit", "-qam", "next"); };
	});
	const tick = clock(t);
	const { state, setAttached } = await hosted(t, { attached: true });
	tick(5000);
	assert.deepEqual(state.notices, []);
	for (const commit of plugins) commit();
	tick(1000);
	assert.deepEqual(state.notices, [[`alpha and beta were updated while this session was running. Quit and reopen it with \`pd attach s${instances}\` to load the updates.`, "warning"]]);
	tick(IDLE * 2);
	assert.deepEqual([state.notices.length, state.shutdowns], [1, 0]);
	await setAttached(false);
	tick(IDLE + 1000);
	assert.deepEqual([state.begun, state.shutdowns], [[REPLY], 1]);
});

test("a turn that starts and ends between two checks counts as one", async (t) => {
	const tick = clock(t);
	const { state, endTurn } = await hosted(t);
	state.next = {};
	tick(IDLE - 10_000);
	endTurn([]);
	tick(10_000);
	assert.equal(state.shutdowns, 0);
	tick(IDLE - 10_000);
	assert.equal(state.shutdowns, 1);
});
