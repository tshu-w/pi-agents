import "./isolated.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { createRequire } from "node:module";
import net from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { fixture, killAndWait, sessionStatus, spawnLockHolder } from "./helpers.mjs";

const require = createRequire(import.meta.url);
const pty = require("@lydell/node-pty");
const { Terminal } = require("@xterm/headless");

const home = mkdtempSync("/tmp/pa-host-");
const agentDir = join(home, "agent");
mkdirSync(agentDir);
const model = fixture("model.ts");
const extension = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const dialog = fixture("dialog-extension.mjs");
writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ extensions: [model, extension, dialog], defaultProvider: "agents-test", defaultModel: "fake", quietStartup: true, radiusIntroShown: true }));
// Pi in the host runs 100 times faster, so its 10 minute idle limit takes 6 seconds.
const clock = join(home, "clock.mjs");
writeFileSync(clock, `if (process.env.PI_AGENTS_HOST) {
  const now = Date.now, start = now();
  Date.now = () => start + (now() - start) * 100;
  const interval = globalThis.setInterval;
  globalThis.setInterval = (fn, ms, ...args) => interval(fn, ms / 100, ...args);
}`);
Object.assign(process.env, {
	PI_CODING_AGENT_DIR: agentDir,
	PI_AGENTS_STATE_DIR: join(home, "state"),
	PI_OFFLINE: "1",
	PI_SKIP_VERSION_CHECK: "1",
	PI_TELEMETRY: "0",
	// The network gate stays, before the clock.
	NODE_OPTIONS: `--import=${process.env.PI_TEST_NET_GATE} --import=${clock}`,
	TERM: "xterm-256color",
	AGENTS_TEST_RELEASE: join(home, "release"),
});
const plainEnv = { ...process.env, NODE_OPTIONS: `--import=${process.env.PI_TEST_NET_GATE}` };
const { until, PI_PACKAGE } = await import("./pi.mjs");
const { sessionDir, statePaths } = await import("../src/roots/paths.mjs");
const { sendViaDaemon } = await import("../src/daemon/client.mjs");
const { findExecutableOnPath } = await import("../src/pi.mjs");
const { attach, hostSessionFile, listHosts, startHost } = await import("../src/host/client.mjs");
const { FRAME, frame, json, readFrames } = await import("../src/host/frames.mjs");
const { openStream, request } = await import("../src/roots/transport.mjs");
const { readSessionId } = await import("../src/roots/guard.mjs");
const paths = statePaths();
const client = fileURLToPath(new URL("../bin/pd.mjs", import.meta.url));

/** Runs the `pi` client in a terminal of its own. */
function terminal(args, env = process.env, cwd = home) {
	const [cols, rows] = [100, 30];
	const screen = new Terminal({ cols, rows, allowProposedApi: true });
	const child = pty.spawn(process.execPath, [client, ...args], { cols, rows, cwd, env });
	let output = "";
	child.onData((data) => { output += data; screen.write(data); });
	// The terminal answers what Pi asks of it.
	screen.onData((data) => child.write(data));
	const exited = new Promise((resolve) => child.onExit(resolve));
	const text = () => {
		const buffer = screen.buffer.active;
		return Array.from({ length: buffer.length }, (_, i) => buffer.getLine(i)?.translateToString(true) ?? "").join("\n");
	};
	return { child, exited, text, output: () => output };
}

const waitHost = (match = (entry) => entry.session, label = "host") =>
	until(async () => (await listHosts(paths)).find(match), label);

async function detach(term) {
	term.child.write("\x1a");
	assert.equal((await term.exited).exitCode, 0);
}

async function stopHosts(hosts) {
	const targets = hosts ?? await listHosts(paths);
	for (const host of targets) {
		try { process.kill(host.pid, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") throw error; }
	}
	const pids = hosts && new Set(hosts.map((entry) => entry.pid));
	await until(async () => pids ? (await listHosts(paths)).every((entry) => !pids.has(entry.pid)) : (await listHosts(paths)).length === 0, "host exit");
}

async function selectRow(workbench, pattern) {
	for (let i = 0; i < 30 && !pattern.test(workbench.text()); i++) {
		workbench.child.write("\x1b[B");
		await delay(50);
	}
}

after(async () => {
	for (const host of await listHosts(paths)) process.kill(host.pid, "SIGTERM");
	try { process.kill((await request(paths.daemon, { action: "status" }, { timeoutMs: 1000 })).pid, "SIGTERM"); }
	catch { /* the daemon did not start */ }
	rmSync(home, { recursive: true, force: true });
});

test("Pi keeps running in its host when another terminal takes over or the terminal detaches, and exits once idle and detached", async () => {
	const opener = terminal([]);
	const host = await waitHost();
	// Opening the Session by its ID takes it over, before it has a file and after.
	const first = terminal(["--session-id", host.session.id]);
	assert.equal((await opener.exited).exitCode, 0);
	first.child.write("hello");
	await until(() => first.text().includes("hello"), "typed");
	first.child.write("\r");
	await until(() => first.text().includes("answer:hello"), "answer");

	// A message given to a running Session reaches it, and the terminal attaches before the message is accepted.
	const second = terminal(["--session-id", host.session.id, "gate again"]);
	assert.equal((await first.exited).exitCode, 0);
	assert.match(stripVTControlCharacters(first.output()), /Attached in another terminal\.\r?\nPi keeps running\. To reattach: pd attach \S+/);
	await until(() => second.text().includes("answer:hello"), "restored screen");
	writeFileSync(`${process.env.AGENTS_TEST_RELEASE}-gate`, "");
	await until(() => second.text().includes("answer:gate again"), "answer to the message");
	assert.ok(!second.output().includes("without applying"));

	// An attached host outlives the idle limit.
	await delay(7000);
	assert.deepEqual((await listHosts(paths)).map((entry) => entry.pid), [host.pid]);

	// The detach key works while a dialog has the keyboard.
	second.child.write("/ask\r");
	await until(() => second.text().includes("Proceed?"), "editor dialog");
	await detach(second);
	assert.match(stripVTControlCharacters(second.output()), /Pi keeps running\. To reattach: pd attach \S+/);
	await until(async () => (await listHosts(paths)).length === 0, "idle exit", 15000);
});

test("a detached host outlives the idle limit while an extension answers that it is busy", async () => {
	const opener = terminal([]);
	const host = await waitHost();
	const busy = `${process.env.AGENTS_TEST_RELEASE}-busy`;
	writeFileSync(busy, "");
	await detach(opener);
	await delay(7000);
	assert.deepEqual((await listHosts(paths)).map((entry) => entry.pid), [host.pid]);
	rmSync(busy);
	await until(async () => (await listHosts(paths)).length === 0, "idle exit", 15000);
});

test("an idle owned Agent's extension keeps its detached host alive until its work ends", async (t) => {
	const settingsFile = join(agentDir, "settings.json");
	const settings = readFileSync(settingsFile, "utf8");
	writeFileSync(settingsFile, JSON.stringify({ ...JSON.parse(settings), "pi-agents": { extensions: [dialog] } }));
	t.after(() => writeFileSync(settingsFile, settings));
	const busy = `${process.env.AGENTS_TEST_RELEASE}-kid-busy`;
	writeFileSync(busy, "");
	t.after(() => rmSync(busy, { force: true }));
	const opener = terminal([]);
	const host = await waitHost();
	opener.child.write("spawn\r");
	await until(() => opener.text().includes("answer:"), "root reply");
	await until(() => readFileSync(hostSessionFile(host), "utf8").includes('"status":"completed"'), "owned Agent reply");
	await detach(opener);
	await delay(7000);
	assert.deepEqual((await listHosts(paths)).map((entry) => entry.pid), [host.pid]);
	rmSync(busy);
	await until(async () => (await listHosts(paths)).length === 0, "idle exit after owned work ends", 15000);
});

test("the workbench opens a Session once when Enter is pressed again while it opens", async () => {
	const opener = terminal(["--name", "twice"]);
	const host = await waitHost((entry) => entry.session?.name === "twice");
	await detach(opener);
	const workbench = terminal(["agents"]);
	await until(() => workbench.text().includes("twice"), "listed");
	// Other tests' Sessions may be listed first.
	await selectRow(workbench, /❯ \S+ twice/);
	workbench.child.write("\r\r");
	await until(async () => (await listHosts(paths)).find((entry) => entry.pid === host.pid)?.attached, "attached");
	// A second attach would take the terminal over from the first, which would return to the list.
	await delay(500);
	assert.doesNotMatch(stripVTControlCharacters(workbench.output()), /Attached in another terminal/);
	workbench.child.write("\x1a");
	await until(() => workbench.text().includes("Pi Agents ·"), "back to the list");
	workbench.child.write("\x1a");
	await workbench.exited;
	await stopHosts([host]);
});

test("closing a preview marks its Session seen, and the next Session takes its row", async (t) => {
	const workbench = terminal(["agents"]);
	const names = ["alpha", "beta", "gamma"];
	t.after(async () => {
		workbench.child.kill();
		await stopHosts((await listHosts(paths)).filter((entry) => names.includes(entry.session?.name)));
	});
	await until(() => workbench.text().includes("needs attention"), "connected");
	// Other tests' Sessions may need attention too, as "spawn" does with a turn that ends after its terminal detached, and
	// the hosts' fast clocks may sort them among these, so they are seen first.
	let listed, closed = false;
	const viewer = await openStream(paths.daemon, { action: "stream", role: "workbench" }, {
		onMessage: (m) => { if (m?.type === "sessions") listed ??= m.sessions; },
		onClose: () => { closed = true; },
	});
	try {
		const sessions = await until(() => { if (!listed && closed) throw new Error("The workbench stream closed before listing Sessions"); return listed; }, "Sessions listed");
		for (const session of sessions) if (session.attention) viewer.send({ type: "see", id: session.id });
	} finally {
		await viewer.end(1000);
	}
	await until(() => workbench.text().includes("· 0 needs attention"), "others seen");
	const ids = {};
	for (const name of names) {
		const { code, stdout } = await run(["--name", name, "--mode", "json", name]);
		assert.equal(code, 0);
		ids[name] = JSON.parse(stdout.split("\n")[0]).id;
	}
	const mark = (name) => JSON.parse(readFileSync(paths.workbench, "utf8")).sessions[ids[name]];
	const seen = (name) => (mark(name).seen ?? 0) >= mark(name).last.at;
	await until(() => names.every((name) => mark(name)?.last && !seen(name)), "unread");
	const [, , second, third] = await until(() => /Needs attention\n.* (alpha|beta|gamma) .*\n.* (?!\1)(alpha|beta|gamma) .*\n.* (?!\1|\2)(alpha|beta|gamma) /.exec(workbench.text()), "all need attention");
	const pointer = () => workbench.text().split("\n").findIndex((line) => line.startsWith("❯ "));
	await selectRow(workbench, new RegExp(`❯ \\S+ ${second}`));
	const row = pointer();
	workbench.child.write(" ");
	await until(() => workbench.text().includes(`@${second}`), "preview");
	await delay(500);
	assert.equal(seen(second), false);
	// A turn reported after the preview last read the file, which already holds it.
	const reporter = await openStream(paths.daemon, { action: "stream", role: "session" }, {});
	const at = mark(second).last.at + 1;
	reporter.send({ type: "state", state: { id: ids[second], attached: false, turn: { at, failed: false } } });
	reporter.send({ type: "end", id: ids[second] });
	reporter.close();
	await until(() => mark(second).last.at === at, "the later turn");
	await delay(1000);
	workbench.child.write(" ");
	await until(() => seen(second), "seen by the daemon");
	await until(() => new RegExp(`❯ \\S+ ${third}`).test(workbench.text()) && pointer() === row, "the third Session on the row");
	await detach(workbench);
});

test("a message given to a running Session reaches Pi only once the terminal is attached", async () => {
	const opener = terminal([]);
	const host = await waitHost();
	await detach(opener);
	// The host pauses as the terminal connects, so a message sent then would find no terminal for its dialog.
	const pause = join(home, "pause.mjs");
	writeFileSync(pause, `const setRawMode = process.stdin.setRawMode;
process.stdin.setRawMode = function (mode) {
  if (mode) {
    process.kill(${host.pid}, "SIGSTOP");
    setTimeout(() => process.kill(${host.pid}, "SIGCONT"), 1000);
  }
  return setRawMode.call(this, mode);
};`);
	const asking = terminal(["--session-id", host.session.id, "/ask"], { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS} --import=${pause}` });
	await until(() => asking.text().includes("Proceed?"), "the dialog");
	await detach(asking);
	await stopHosts([host]);
});

test("pd main opens the one main Agent, named main and started in ~, from any directory", async () => {
	const first = terminal(["main"]);
	const host = await waitHost();
	assert.equal(host.session.cwd, realpathSync(homedir()));
	assert.equal(host.session.name, "main");
	assert.equal(JSON.parse(readFileSync(paths.mainSession, "utf8")).main, hostSessionFile(host));
	await detach(first);
	// Opened again, it is the same Session, even before it has a file.
	const second = terminal(["main"]);
	await until(() => second.text().includes("main"), "attached");
	assert.deepEqual((await listHosts(paths)).map((entry) => entry.session.id), [host.session.id]);
	second.child.write("hello\r");
	await until(() => second.text().includes("answer:hello"), "answer");
	// Its prompt carries the main Agent's instructions.
	assert.match(readFileSync(hostSessionFile(host), "utf8"), /"main_agent":"<main_agent>\\nYou are the user's main Agent\./);
	await detach(second);
	await stopHosts([host]);
	// Once it stopped, it continues from its file.
	const third = terminal(["main"]);
	await until(() => third.text().includes("answer:hello"), "continued");
	const continued = await waitHost(undefined, "continued host");
	assert.deepEqual([continued.session.id, continued.session.name], [host.session.id, "main"]);
	await detach(third);
	await stopHosts([continued]);
});

test("pd main --name opens the main Agent of that entry", async () => {
	const file = JSON.parse(readFileSync(paths.mainSession, "utf8")).main;
	const first = terminal(["main"]);
	const main = await waitHost();
	assert.equal(hostSessionFile(main), file);
	await detach(first);
	// Another entry starts another main Agent, named after it and started in the current directory.
	const project = mkdtempSync(join(home, "project-"));
	const second = terminal(["main", "--name", "work"], process.env, project);
	const work = await waitHost((entry) => entry.session && entry.pid !== main.pid, "work host");
	assert.notEqual(work.session.id, main.session.id);
	assert.deepEqual([work.session.name, work.session.cwd], ["work", realpathSync(project)]);
	assert.deepEqual(JSON.parse(readFileSync(paths.mainSession, "utf8")), { main: file, work: hostSessionFile(work) });
	await detach(second);
	// Opened again by its entry, it is the same Session.
	const third = terminal(["main", "--name", "work"]);
	await until(() => third.text().includes("work"), "attached");
	assert.deepEqual((await listHosts(paths)).map((entry) => entry.session.id).sort(), [main.session.id, work.session.id].sort());
	await detach(third);
	await stopHosts([main, work]);
});

test("pd main --id prints the main Agent's Session ID, and --new starts the next main Agent of the entry", async () => {
	const first = await run(["main", "--id"]);
	assert.deepEqual(first, { code: 0, stdout: `${readSessionId(JSON.parse(readFileSync(paths.mainSession, "utf8")).main)}\n`, stderr: "" });
	// An entry whose Session has no file and no host has none.
	const none = await run(["main", "--name", "work", "--id"]);
	assert.deepEqual([none.code, none.stdout, stripVTControlCharacters(none.stderr)], [1, "", 'No main Agent for "work".\n']);
	// Options choosing another Session do not combine with them.
	for (const [flag, option] of [["--new", "--continue"], ["--id", "--session"]]) {
		const rejected = await run(["main", flag, option, "x"]);
		assert.deepEqual([rejected.code, rejected.stdout, stripVTControlCharacters(rejected.stderr)], [2, "", `pd main ${flag} does not take ${option}.\n`]);
	}
	// A message after `--new` stays a message.
	assert.deepEqual(await run(["main", "-p", "--new", "fresh"]), { code: 0, stdout: "answer:fresh\n", stderr: "" });
	const host = (await listHosts(paths)).find((entry) => entry.session);
	assert.deepEqual([host.session.name, host.session.cwd], ["main", realpathSync(homedir())]);
	assert.notEqual(host.session.id, first.stdout.trim());
	assert.deepEqual(await run(["main", "--id"]), { code: 0, stdout: `${host.session.id}\n`, stderr: "" });
	// Without a message, it starts the Session with no file yet, which `--id` and `pd main` find in its host.
	assert.equal((await run(["main", "--new", "--mode", "json"])).code, 0);
	const next = (await listHosts(paths)).find((entry) => entry.session && entry.pid !== host.pid);
	assert.deepEqual(await run(["main", "--id"]), { code: 0, stdout: `${next.session.id}\n`, stderr: "" });
	assert.deepEqual(await run(["main", "-p", "again"]), { code: 0, stdout: "answer:again\n", stderr: "" });
	assert.match(readFileSync(hostSessionFile(next), "utf8"), /answer:again/);
	await stopHosts([host, next]);
});

test("pd groups arguments as Pi reads them, so an option's value is never taken for an option", async () => {
	const { argGroups } = await import("../src/host/rpc-client.mjs");
	const { parseArgs } = await import(join(PI_PACKAGE, "dist/cli/args.js"));
	// `--thinking` takes `-p` and reports it as an invalid level.
	assert.deepEqual(argGroups(parseArgs, ["--thinking", "-p", "hello", "--append-system-prompt", "-c", "-p", "-c", "--", "-c"]),
		[["--thinking", "-p"], ["hello"], ["--append-system-prompt", "-c"], ["-p"], ["-c"], ["--", "-c"]]);
});

test("a terminal attaching to a background host gets Pi's startup queries and status, even when split across chunks", async () => {
	const script = join(home, "split.mjs");
	writeFileSync(script, `for (const text of ${JSON.stringify(["\x1b[?", "u\x1b]7501;state=working\x1b\\", "\x1b]7501;state=", "clear\x1b\\\x1b]7501;state=bl", "ocked\x1b\\"])}) {
		process.stdout.write(text);
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	setInterval(() => {}, 1000);`);
	const socket = await startHost(paths, { pi: process.execPath, args: [script], cwd: home, env: plainEnv });
	await delay(800);
	const connection = net.connect(socket);
	let output = "";
	readFrames(connection, (type, body) => { if (type === FRAME.data) output += body.toString(); });
	connection.write(frame(FRAME.attach, { cols: 80, rows: 24 }));
	await until(() => output.includes("\x1b[?u"), "the replayed query");
	assert.ok(output.includes("\x1b]7501;state=blocked\x1b\\"));
	assert.ok(!output.includes("state=working"));
	connection.destroy();
	process.kill(Number(/h-(\d+)\.sock$/.exec(socket)[1]), "SIGTERM");
});

/** Runs `pd args` in `cwd` with `input` piped to it. */
function run(args, input = "", cwd = home) {
	const child = spawn(process.execPath, [client, ...args], { cwd, env: process.env });
	let stdout = "", stderr = "";
	child.stdout.on("data", (data) => { stdout += data; });
	child.stderr.on("data", (data) => { stderr += data; });
	child.stdin.end(input);
	return new Promise((resolve) => child.on("exit", (code) => resolve({ code, stdout, stderr })));
}

/** Runs `pd --mode rpc args`. */
function rpc(args) {
	const child = spawn(process.execPath, [client, "--mode", "rpc", ...args], { cwd: home, env: process.env, stdio: ["pipe", "pipe", "inherit"] });
	const records = [];
	let buffer = "";
	child.stdout.on("data", (data) => {
		buffer += data;
		for (let at; (at = buffer.indexOf("\n")) >= 0; buffer = buffer.slice(at + 1)) records.push(JSON.parse(buffer.slice(0, at)));
	});
	let id = 0;
	return {
		records,
		write: (line) => child.stdin.write(line),
		find: (check, label) => until(() => records.find(check), label),
		async call(command) {
			const request = { id: `r${++id}`, ...command };
			child.stdin.write(`${JSON.stringify(request)}\n`);
			return until(() => records.find((record) => record.type === "response" && record.id === request.id), command.type);
		},
		end() {
			child.stdin.end();
			return new Promise((resolve) => child.on("exit", resolve));
		},
	};
}

const answered = (records, text) => records.some((record) => record.type === "message_end" && record.message.content[0]?.text === text);
const notified = (message) => (record) => record.type === "extension_ui_request" && record.message === message;

test("-p and --mode json run on the Session in a host, beside the attached terminal", async () => {
	const printed = await run(["-p", "hello"]);
	assert.deepEqual(printed, { code: 0, stdout: "answer:hello\n", stderr: "" });
	const host = (await listHosts(paths)).find((entry) => entry.session);
	assert.equal(host.attached, false);

	const screen = terminal(["attach", host.session.id]);
	await until(() => screen.text().includes("answer:hello"), "attached");
	const json = await run(["--mode", "json", "-c"], "again\n");
	assert.equal(json.code, 0);
	const records = json.stdout.trim().split("\n").map((line) => JSON.parse(line));
	assert.equal(records[0].type, "session");
	assert.equal(records[0].id, host.session.id);
	assert.ok(answered(records, "answer:again"));
	await until(() => screen.text().includes("answer:again"), "the terminal shows the prompt");

	await detach(screen);
	await stopHosts([host]);
});

test("-c finds the Session running in a host when the project keeps Sessions in a relative directory", async () => {
	const project = join(home, "project");
	mkdirSync(join(project, ".pi"), { recursive: true });
	writeFileSync(join(project, ".pi", "settings.json"), JSON.stringify({ sessionDir: "project-sessions" }));
	assert.deepEqual(await run(["--approve", "-p", "hello"], "", project), { code: 0, stdout: "answer:hello\n", stderr: "" });
	const host = (await listHosts(paths)).find((entry) => entry.session);
	assert.deepEqual(await run(["-p", "-c", "again"], "", project), { code: 0, stdout: "answer:again\n", stderr: "" });
	assert.deepEqual((await listHosts(paths)).map((entry) => entry.pid), [host.pid]);
	await stopHosts([host]);
});

test("--mode rpc --session joins a Session a Pi outside a host holds, or reports it occupied, without starting a host", async () => {
	assert.equal((await run(["-p", "hello"])).code, 0);
	const [host] = await listHosts(paths);
	const sessionFile = hostSessionFile(host);
	await stopHosts([host]);

	const plain = spawn(process.execPath, [join(PI_PACKAGE, "dist/bundle/cli.js"), "--mode", "rpc", "--session", sessionFile], { cwd: home, env: process.env, stdio: ["pipe", "ignore", "ignore"] });
	await until(async () => (await sessionStatus(paths.session(host.session.id)))?.ready, "plain Pi");
	const joined = rpc(["--session", sessionFile]);
	assert.equal((await joined.call({ type: "get_state" })).data.sessionId, host.session.id);
	assert.equal(await joined.end(), 0);
	assert.deepEqual(await listHosts(paths), []);
	await killAndWait(plain, "SIGTERM");

	const holder = await spawnLockHolder(paths.locks, sessionFile, host.session.id, { env: plainEnv });
	const occupied = await run(["--mode", "rpc", "--session", sessionFile]);
	await killAndWait(holder);
	assert.equal(occupied.code, 1);
	assert.match(occupied.stderr, new RegExp(`Session ${host.session.id} is open in a Pi started without pd\\. Quit it there, then open it here\\.`));
	assert.deepEqual(await listHosts(paths), []);
});

test("-p and --mode json run their own turns once the Session is idle, and a signal withdraws or stops them", async () => {
	const release = () => writeFileSync(process.env.AGENTS_TEST_RELEASE, "");
	const gate = () => writeFileSync(`${process.env.AGENTS_TEST_RELEASE}-gate`, "");
	const other = rpc([]);
	const { sessionFile, sessionId } = (await other.call({ type: "get_state" })).data;
	const start = (args) => {
		const child = spawn(process.execPath, [client, "--session", sessionFile, ...args], { cwd: home, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "", stderr = "";
		child.stdout.on("data", (data) => { stdout += data; });
		child.stderr.on("data", (data) => { stderr += data; });
		const exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)));
		return { child, exited, output: () => stdout + stderr, records: () => stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) };
	};
	const since = (at, check, label) => until(() => other.records.slice(at).find(check), label);
	const user = (text) => (record) => record.type === "message_end" && record.message.role === "user" && record.message.content[0]?.text === text;
	const reply = (reason) => (record) => record.type === "message_end" && record.message.role === "assistant" && record.message.stopReason === reason;

	// It waits for another client's turn without output, then outputs only its own turns.
	await other.call({ type: "prompt", message: "hold" });
	const json = start(["--mode", "json", "mine"]);
	await delay(1000);
	assert.equal(json.output(), "");
	release();
	assert.equal(await json.exited, 0);
	const records = json.records();
	assert.equal(records[0].type, "session");
	assert.ok(answered(records, "answer:mine"));
	assert.ok(!answered(records, "answer:hold"));
	assert.equal(records.filter((record) => record.type === "agent_settled").length, 1);
	assert.equal(records.at(-1).type, "agent_settled");

	// The turn an extension command starts is its own, even when its prompt is admitted after the command returns.
	const relayed = start(["--mode", "json", "/relay gate relayed"]);
	await delay(1000);
	assert.equal(relayed.child.exitCode, null);
	gate();
	assert.equal(await relayed.exited, 0);
	assert.ok(answered(relayed.records(), "answer:gate relayed"));

	// A signal stops its turn, including input another client added to it, with Pi's exit code.
	let at = other.records.length;
	const joined = start(["-p", "hold"]);
	await since(at, user("hold"), "its turn started");
	assert.equal((await other.call({ type: "steer", message: "hold" })).success, true);
	release();
	await since(at, reply("stop"), "the first reply");
	await until(() => other.records.slice(at).filter(user("hold")).length === 2, "the other client's input joined");
	joined.child.kill("SIGTERM");
	assert.equal(await joined.exited, 143);
	await since(at, reply("aborted"), "its turn stopped");

	// Input another client sent during its turn, which an input hook holds past the turn, starts a turn after it.
	at = other.records.length;
	const crossed = start(["--mode", "json", "hold"]);
	await since(at, user("hold"), "its turn started");
	const outside = other.call({ type: "prompt", message: "gate outside", streamingBehavior: "followUp" });
	await delay(300);
	release();
	assert.equal(await crossed.exited, 0);
	gate();
	assert.equal((await outside).success, true);
	const outsideAnswer = await since(at, (record) => answered([record], "answer:gate outside"), "the other client's turn");
	assert.ok(answered(crossed.records(), "answer:hold"));
	// Its agent_settled handlers have run by the time clients get agent_settled, so they do not see the next pause.
	await since(other.records.indexOf(outsideAnswer), (record) => record.type === "agent_settled", "the other client's turn settled");

	// An Agent's message that arrives while its turn settles starts a turn after it, also after the turn that its
	// turn's extension starts then, which a signal stops.
	at = other.records.length;
	const pause = `${process.env.AGENTS_TEST_RELEASE}-pause`;
	writeFileSync(pause, "");
	writeFileSync(`${process.env.AGENTS_TEST_RELEASE}-chain`, "");
	const settling = start(["--mode", "json", "mine again"]);
	await since(at, (record) => answered([record], "answer:mine again"), "its reply");
	const message = { id: "outside-message", sender: { id: "sender" }, recipient: sessionId, body: "outside" };
	assert.equal((await request(paths.session(sessionId), { action: "deliver", message })).accepted, true);
	rmSync(pause);
	const chain = (record) => record.type === "message_end" && record.message.customType === "chain";
	await since(at, chain, "its chained turn started");
	settling.child.kill("SIGTERM");
	assert.equal(await settling.exited, 143);
	const outsider = (record) => record.type === "message_end" && record.message.role === "assistant" && record.message.content[0]?.text.includes("outside");
	const outsiderAnswer = await since(at, outsider, "the Agent's turn");
	assert.equal(outsiderAnswer.message.stopReason, "stop");
	assert.ok(settling.records().some(chain));
	assert.ok(!settling.records().some(outsider));
	await since(other.records.indexOf(outsiderAnswer), (record) => record.type === "agent_settled", "the Agent's turn settled");

	// A signal also stops a turn that its turn's extension starts once it settles.
	at = other.records.length;
	writeFileSync(`${process.env.AGENTS_TEST_RELEASE}-chain`, "");
	const chained = start(["-p", "hold"]);
	await since(at, user("hold"), "its turn started");
	chained.child.kill("SIGTERM");
	assert.equal(await chained.exited, 143);
	// The model holds both turns until they are aborted.
	await until(() => other.records.slice(at).filter((record) => record.type === "agent_settled").length === 2, "both turns stopped");

	// While it waits for another client's turn, a signal withdraws its prompt and leaves that turn alone.
	at = other.records.length;
	await other.call({ type: "prompt", message: "hold" });
	const waiting = start(["-p", "later"]);
	await delay(1000);
	waiting.child.kill("SIGINT");
	assert.equal(await waiting.exited, 130);
	release();
	await since(at, (record) => record.type === "agent_settled", "the other turn finished");
	await delay(500);
	assert.ok(!other.records.slice(at).some(reply("aborted")));
	assert.ok(!other.records.slice(at).some(user("later")));

	// `/program` prints its output, or its error with status 1.
	writeFileSync(join(home, "ok.js"), "return 'program output'");
	writeFileSync(join(home, "fail.js"), "throw new Error('program failure')");
	const ok = start(["-p", "/program ok.js"]);
	assert.equal(await ok.exited, 0);
	assert.equal(ok.output(), "program output\n");
	// A failed run keeps status 1 when a reply follows it.
	const failed = start(["-p", "/program fail.js", "mine"]);
	assert.equal(await failed.exited, 1);
	assert.match(failed.output(), /answer:mine/);
	assert.match(failed.output(), /program failure/);
	assert.equal(await other.end(), 0);
	await stopHosts();
});

test("RPC clients share a Session, dialogs wait only for an attached terminal, and fork moves only its caller", async () => {
	const first = rpc([]);
	const { sessionId, sessionFile } = (await first.call({ type: "get_state" })).data;
	const second = rpc(["--session", sessionFile]);
	assert.equal((await second.call({ type: "get_state" })).data.sessionId, sessionId);
	await first.call({ type: "prompt", message: "one" });
	await second.find((record) => answered([record], "answer:one"), "the other client sees the answer");

	// Without a terminal a dialog is cancelled at once; with one it waits, until the terminal detaches.
	await first.call({ type: "prompt", message: "/ask" });
	await second.find(notified("edited:undefined"), "cancelled dialog");
	const screen = terminal(["attach", sessionId]);
	await until(() => screen.text().includes("answer:one"), "attached");
	const asking = first.call({ type: "prompt", message: "/ask" });
	await until(() => screen.text().includes("Proceed?"), "dialog");
	assert.equal(second.records.filter(notified("edited:undefined")).length, 1);
	screen.child.write("\x1a");
	await screen.exited;
	await until(() => second.records.filter(notified("edited:undefined")).length === 2, "dialog cancelled on detach");
	await asking;

	// A host with an RPC client outlives the idle limit.
	const [host] = await listHosts(paths);
	await delay(7000);
	assert.deepEqual((await listHosts(paths)).map((entry) => entry.pid), [host.pid]);

	const { messages } = (await first.call({ type: "get_fork_messages" })).data;
	const fork = await first.call({ type: "fork", entryId: messages[0].entryId });
	assert.deepEqual(fork.data, { text: "one", cancelled: false });
	const forked = (await first.call({ type: "get_state" })).data;
	assert.notEqual(forked.sessionId, sessionId);
	assert.equal((await second.call({ type: "get_state" })).data.sessionId, sessionId);

	// A client whose Pi stops opens its Session again, and sends again a read still waiting for its answer.
	const pi = Number(execFileSync("pgrep", ["-P", String(host.pid)], { encoding: "utf8" }));
	process.kill(pi, "SIGSTOP");
	const reading = second.call({ type: "get_state" });
	await delay(300);
	process.kill(pi, "SIGKILL");
	const state = await reading;
	assert.equal(state.success, true);
	const reopened = state.data;
	assert.equal(reopened.sessionId, sessionId);
	assert.ok(reopened.messageCount > 0);

	assert.equal(await first.end(), 0);
	assert.equal(await second.end(), 0);
	await until(async () => (await listHosts(paths)).length === 0, "idle exit without clients", 15000);
});

test("dialogs follow the terminal attached to a host an RPC client started, after an owned Agent loads the extension", async () => {
	const client = rpc([]);
	const { sessionId } = (await client.call({ type: "get_state" })).data;
	await client.call({ type: "prompt", message: "spawn" });
	// The second turn takes in the owned Agent's result, so the Agent has loaded the extension.
	await until(() => client.records.filter((record) => record.type === "agent_end").length === 2, "the owned Agent's result");
	const screen = terminal(["attach", sessionId]);
	await until(() => screen.text().includes("answer:"), "attached");
	const asking = client.call({ type: "prompt", message: "/ask" });
	await until(() => screen.text().includes("Proceed?"), "dialog");
	screen.child.write("\x1a");
	await screen.exited;
	await client.find(notified("edited:undefined"), "dialog cancelled on detach");
	await asking;
	assert.equal(await client.end(), 0);
	await stopHosts();
});

test("host redraw timer preserves newer resize and post-exit resize keeps FRAME.exited", async () => {
	// 1. A resize arriving during the 100ms attach redraw window is not overwritten by the old attach size.
	const resizeScript = join(home, "resize.mjs");
	writeFileSync(resizeScript, `process.stdout.on("resize", () => process.stdout.write(\`SIZE:\${process.stdout.columns}x\${process.stdout.rows}\\n\`));
	process.stdout.write("READY\\n");
	setInterval(() => {}, 1000);`);
	const resizeSocket = await startHost(paths, { pi: process.execPath, args: [resizeScript], cwd: home, cols: 80, rows: 24, env: plainEnv });
	await delay(150);
	const c1 = net.connect(resizeSocket);
	let out = "";
	readFrames(c1, (type, body) => { if (type === FRAME.data) out += body.toString(); });
	c1.write(frame(FRAME.attach, { cols: 80, rows: 24 }));
	await delay(20);
	c1.write(frame(FRAME.resize, { cols: 110, rows: 35 }));
	await delay(200);
	const sizes = [...out.matchAll(/SIZE:(\d+x\d+)/g)].map((m) => m[1]);
	assert.equal(sizes.at(-1), "110x35");
	c1.destroy();
	process.kill(Number(/h-(\d+)\.sock$/.exec(resizeSocket)[1]), "SIGTERM");

	// 2. A FRAME.resize arriving within 100ms after child exit does not crash the host or lose FRAME.exited.
	const exitScript = join(home, "exit-soon.mjs");
	writeFileSync(exitScript, `setTimeout(() => process.exit(7), 50);`);
	const exitSocket = await startHost(paths, { pi: process.execPath, args: [exitScript], cwd: home, cols: 80, rows: 24, env: plainEnv, waitForTerminal: true });
	const c2 = net.connect(exitSocket);
	let exited;
	const closed = new Promise((resolve) => c2.on("close", resolve));
	readFrames(c2, (type, body) => { if (type === FRAME.exited) exited = json(body); });
	c2.write(frame(FRAME.attach, { cols: 80, rows: 24 }));
	await delay(70);
	c2.write(frame(FRAME.resize, { cols: 90, rows: 30 }));
	await closed;
	assert.equal(exited?.exitCode, 7);
});

test("attach handles split ALT_SCREEN and Kitty detach sequences across chunks", async () => {
	const { EventEmitter } = await import("node:events");
	const socketPath = join(home, "mock-host.sock");
	let detached = false;
	const received = [];
	const server = net.createServer((socket) => {
		readFrames(socket, (type, body) => {
			if (type === FRAME.attach) {
				socket.write(frame(FRAME.data, "\x1b[?10"));
				socket.write(frame(FRAME.data, "49hhello"));
			} else if (type === FRAME.data) {
				received.push(body.toString("latin1"));
			} else if (type === FRAME.detached) {
				detached = true;
				socket.end(frame(FRAME.detached, { reason: "detach" }));
			}
		});
	});
	await new Promise((resolve) => server.listen(socketPath, resolve));
	const stdin = Object.assign(new EventEmitter(), { setRawMode() {}, resume() {}, pause() {} });
	let written = "";
	const stdout = Object.assign(new EventEmitter(), { columns: 80, rows: 24, write(chunk) { written += chunk.toString(); } });
	const attached = Promise.withResolvers();
	const result = attach(socketPath, {
		isDetach: (seq) => seq === "\x1b[122;5u",
		onAttach: () => attached.resolve(),
		drainInput: false,
		stdin,
		stdout,
	});
	await attached.promise;
	await delay(20);
	stdin.emit("data", Buffer.from("\x1b"));
	await delay(10);
	stdin.emit("data", Buffer.from("x"));
	await delay(10);
	stdin.emit("data", Buffer.from("\x1b[122;"));
	stdin.emit("data", Buffer.from("5u"));
	assert.deepEqual(await result, { reason: "detach" });
	assert.deepEqual(received, ["\x1b", "x"]);
	assert.equal(detached, true);
	assert.ok(written.includes("\x1b[?1049l"));
	server.close();
});

// Another Pi, of another version, that a later Session ran.
const nextPiDir = join(home, "next-pi");
mkdirSync(nextPiDir);
writeFileSync(join(nextPiDir, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "0.0.1-next" }));
function startNextPi(t) {
	const seen = join(paths.state, "pi", "seen.json"), saved = readFileSync(seen, "utf8");
	writeFileSync(seen, JSON.stringify({ dir: nextPiDir, id: randomUUID() }));
	t.after(() => writeFileSync(seen, saved));
}
// Each Pi's clock runs fast from its own start, so the time from one to the other can come out negative, logged as 0.0s.
const SWITCH_LINE = /^\[pi-agents\] Session \S+ switched to updated code \([^)]+\) in \d+\.\ds\.$/gm;
const switchLines = () => readFileSync(paths.hostLog, "utf8").match(SWITCH_LINE)?.length ?? 0;

test("an RPC client's idle Session out of date switches to a new host once a background command ends, keeping its Session", async (t) => {
	const client = rpc([]);
	const { sessionId, sessionFile } = (await client.call({ type: "get_state" })).data;
	await client.call({ type: "prompt", message: "one" });
	await client.find((record) => answered([record], "answer:one"), "answer");
	const [host] = await listHosts(paths);
	const busy = `${process.env.AGENTS_TEST_RELEASE}-busy`;
	writeFileSync(busy, "");
	t.after(() => rmSync(busy, { force: true }));
	const logged = switchLines();
	startNextPi(t);
	// Over 5 minutes pass in Pi's clock.
	await delay(4000);
	assert.deepEqual((await listHosts(paths)).map((entry) => entry.pid), [host.pid]);
	rmSync(busy);
	const next = await until(async () => (await listHosts(paths)).find((entry) => entry.session?.id === sessionId && entry.pid !== host.pid), "the new host");
	const state = (await client.call({ type: "get_state" })).data;
	assert.deepEqual([state.sessionId, state.sessionFile], [sessionId, sessionFile]);
	assert.ok(state.messageCount > 0);
	// Its first turn there ends the line.
	await client.call({ type: "prompt", message: "two" });
	await until(() => switchLines() === logged + 1, "the switch logged");
	assert.match(readFileSync(paths.hostLog, "utf8"), /switched to updated code \(pi \S+→0\.0\.1-next\)/);
	assert.equal(await client.end(), 0);
	await stopHosts([next]);
});

test("an RPC client's idle Session switches to a new host once an extension it loaded has a new commit, not an uncommitted change", async (t) => {
	const plugin = join(home, "switch-plugin");
	const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: plugin, encoding: "utf8" });
	mkdirSync(plugin);
	writeFileSync(join(plugin, "package.json"), JSON.stringify({ name: "switch-plugin", version: "1.0.0" }));
	writeFileSync(join(plugin, "index.mjs"), "export default function () {}\n");
	git("init", "-q");
	git("add", "-A");
	git("commit", "-qm", "first");
	const settingsFile = join(agentDir, "settings.json");
	const settings = readFileSync(settingsFile, "utf8");
	writeFileSync(settingsFile, JSON.stringify({ ...JSON.parse(settings), extensions: [...JSON.parse(settings).extensions, join(plugin, "index.mjs")] }));
	t.after(() => writeFileSync(settingsFile, settings));
	const client = rpc([]);
	const { sessionId } = (await client.call({ type: "get_state" })).data;
	await client.call({ type: "prompt", message: "one" });
	await client.find((record) => answered([record], "answer:one"), "answer");
	const [host] = await listHosts(paths);
	const logged = switchLines();
	writeFileSync(join(plugin, "index.mjs"), "export default function () {} // edited\n");
	await delay(4000);
	assert.deepEqual((await listHosts(paths)).map((entry) => entry.pid), [host.pid]);
	git("commit", "-qam", "next");
	const next = await until(async () => (await listHosts(paths)).find((entry) => entry.session?.id === sessionId && entry.pid !== host.pid), "the new host");
	await client.call({ type: "prompt", message: "two" });
	await until(() => switchLines() === logged + 1, "the switch logged");
	assert.match(readFileSync(paths.hostLog, "utf8"), /switched to updated code \(plugin switch-plugin [0-9a-f]{7}→[0-9a-f]{7}\)/);
	assert.equal(await client.end(), 0);
	await stopHosts([next]);
});

test("a prompt and a message that reach a Session as it switches enter the reopened Session, each once", async (t) => {
	const settingsFile = join(agentDir, "settings.json");
	const settings = readFileSync(settingsFile, "utf8");
	writeFileSync(settingsFile, JSON.stringify({ ...JSON.parse(settings), extensions: [model, fixture("shutdown-extension.mjs"), extension, dialog] }));
	t.after(() => writeFileSync(settingsFile, settings));
	const hold = `${process.env.AGENTS_TEST_RELEASE}-hold-shutdown`, stopping = `${process.env.AGENTS_TEST_RELEASE}-stopping`;
	t.after(() => { rmSync(hold, { force: true }); rmSync(stopping, { force: true }); });
	const client = rpc([]);
	const { sessionId, sessionFile } = (await client.call({ type: "get_state" })).data;
	await client.call({ type: "prompt", message: "one" });
	await client.find((record) => answered([record], "answer:one"), "answer");
	const [host] = await listHosts(paths);
	writeFileSync(hold, "");
	startNextPi(t);
	// The hand-over has begun and the Session is shutting down.
	await until(() => existsSync(stopping), "the hand-over");
	const prompting = client.call({ type: "prompt", message: "during" });
	const delivering = sendViaDaemon(paths, { id: randomUUID(), user: true, recipient: sessionId, body: "delivered" }, {
		sessionDir: sessionDir(), launch: { command: findExecutableOnPath("pi"), args: [], env: process.env },
	});
	let delivered = false;
	void delivering.then(() => { delivered = true; });
	await delay(500);
	// Neither has gone in, nor has the client heard back.
	assert.equal(client.records.some((record) => record.type === "response" && record.id === "r3"), false);
	assert.equal(readFileSync(sessionFile, "utf8").includes("during"), false);
	assert.equal(delivered, false);
	rmSync(hold);
	assert.equal((await prompting).success, true);
	await delivering;
	const next = await until(async () => (await listHosts(paths)).find((entry) => entry.session?.id === sessionId && entry.pid !== host.pid), "the new host");
	const users = (text) => readFileSync(sessionFile, "utf8").trim().split("\n").map((line) => JSON.parse(line))
		.filter((entry) => entry.type === "message" && entry.message.role === "user" && entry.message.content.some((part) => part.text === text)).length;
	await until(() => users("during") && users("delivered") && readFileSync(sessionFile, "utf8").includes("answer:delivered"), "both in the Session");
	await delay(500);
	assert.deepEqual([users("during"), users("delivered")], [1, 1]);
	assert.equal(client.records.filter((record) => record.type === "response" && record.success === false).length, 0);
	assert.equal(await client.end(), 0);
	await stopHosts([next]);
});

test("a terminal attached to a Session out of date gets one notice and keeps it, and the Session switches once detached", async (t) => {
	const opener = terminal([]);
	const host = await waitHost();
	opener.child.write("hello");
	await until(() => opener.text().includes("hello"), "typed");
	opener.child.write("\r");
	await until(() => opener.text().includes("answer:hello"), "answer");
	startNextPi(t);
	// The rest of it may wrap.
	// pd's own notice, not Pi's, which a failed tool call may show too; spaces taken out, as it may wrap.
	const notice = /Piwasupdatedto0\.0\.1-next.*?Run\/quit,then`pdattach/g, shown = () => opener.text().replace(/\s+/g, "");
	await until(() => notice.test(shown()), "the notice");
	await delay(4000);
	assert.equal(shown().match(notice).length, 1);
	assert.deepEqual((await listHosts(paths)).map((entry) => entry.pid), [host.pid]);
	await detach(opener);
	// Before the 10 minutes of an idle exit, 6 seconds here.
	await until(async () => !(await listHosts(paths)).some((entry) => entry.pid === host.pid), "the switch", 5500);
	assert.ok(existsSync(join(paths.state, "switches", `${host.session.id}.json`)));
});

test("RPC client returns errors for JSON null and switch_session without sessionPath", async () => {
	const rpcClient = rpc([]);
	rpcClient.write("null\n");
	rpcClient.write(`${JSON.stringify({ id: "bad-switch", type: "switch_session" })}\n`);
	assert.equal((await rpcClient.call({ type: "get_state" })).success, true);
	assert.equal(rpcClient.records.find((r) => r.type === "response" && r.command === "parse")?.success, false);
	assert.equal(rpcClient.records.find((r) => r.type === "response" && r.id === "bad-switch")?.success, false);
	assert.equal(await rpcClient.end(), 0);
	await stopHosts();
});

test("hostExtension onChange invokes remaining listeners when one unsubscribes", async () => {
	const { registerHooks } = await import("node:module");
	const { pathToFileURL } = await import("node:url");
	const hooks = registerHooks({
		resolve(specifier, context, nextResolve) {
			if (specifier === "@earendil-works/pi-coding-agent") return { url: pathToFileURL(join(PI_PACKAGE, "dist/index.js")).href, shortCircuit: true };
			return nextResolve(specifier, context);
		},
	});
	const socketPath = join(home, "ext-host.sock");
	let peer;
	const connected = Promise.withResolvers();
	const server = net.createServer((socket) => { peer = socket; connected.resolve(); });
	await new Promise((resolve) => server.listen(socketPath, resolve));
	const prevHost = process.env.PI_AGENTS_HOST, prevPid = process.env.PI_AGENTS_HOST_PID;
	process.env.PI_AGENTS_HOST = socketPath;
	process.env.PI_AGENTS_HOST_PID = String(process.ppid);
	try {
		const { hostExtension } = await import(`../src/host/extension.ts?test=${Date.now()}`);
		const handlers = new Map();
		const pi = {
			on: (event, fn) => handlers.set(event, fn),
			registerCommand: () => {},
			getSessionName: () => "test",
			events: { emit: () => {} },
		};
		const host = hostExtension(pi, { treeIdle: () => true, rpcClients: () => 0, handOver: { next: () => undefined, busy: () => false, begin() {}, end() {} } });
		assert.ok(host);
		handlers.get("session_start")({}, {
			cwd: home,
			isIdle: () => true,
			hasPendingMessages: () => false,
			sessionManager: { getSessionId: () => "s1", getSessionFile: () => undefined, getEntries: () => [] },
		});
		await connected.promise;
		const called = [];
		const offFirst = host.onChange(() => { called.push("first"); offFirst(); });
		host.onChange(() => { called.push("second"); });
		peer.write(frame(FRAME.control, { type: "attached", attached: !host.attached() }));
		await until(() => called.length === 2, "both listeners called");
		assert.deepEqual(called, ["first", "second"]);
		handlers.get("session_shutdown")({}, {});
	} finally {
		hooks.deregister();
		peer?.destroy();
		if (prevHost === undefined) delete process.env.PI_AGENTS_HOST; else process.env.PI_AGENTS_HOST = prevHost;
		if (prevPid === undefined) delete process.env.PI_AGENTS_HOST_PID; else process.env.PI_AGENTS_HOST_PID = prevPid;
		server.close();
	}
});
