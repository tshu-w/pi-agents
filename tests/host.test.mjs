import "./isolated.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

const require = createRequire(import.meta.url);
const pty = require("@lydell/node-pty");
const { Terminal } = require("@xterm/headless");

const home = mkdtempSync("/tmp/pa-host-");
const agentDir = join(home, "agent");
mkdirSync(agentDir);
const model = fileURLToPath(new URL("./fixtures/model.ts", import.meta.url));
const extension = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const dialog = fileURLToPath(new URL("./fixtures/dialog-extension.mjs", import.meta.url));
writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ extensions: [model, extension, dialog], defaultProvider: "agents-test", defaultModel: "fake", quietStartup: true }));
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
const { until, PI_PACKAGE } = await import("./pi.mjs");
const { statePaths } = await import("../src/roots/paths.mjs");
const { hostSessionFile, listHosts } = await import("../src/host/client.mjs");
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

after(async () => {
	for (const host of await listHosts(paths)) process.kill(host.pid, "SIGTERM");
	try { process.kill((await request(paths.daemon, { action: "status" }, { timeoutMs: 1000 })).pid, "SIGTERM"); }
	catch { /* the daemon did not start */ }
	rmSync(home, { recursive: true, force: true });
});

test("Pi keeps running in its host when another terminal takes over or the terminal detaches, and exits once idle and detached", async () => {
	const opener = terminal([]);
	const host = await until(async () => (await listHosts(paths)).find((entry) => entry.session), "host");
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
	second.child.write("\x1a");
	assert.equal((await second.exited).exitCode, 0);
	assert.match(stripVTControlCharacters(second.output()), /Pi keeps running\. To reattach: pd attach \S+/);
	await until(async () => (await listHosts(paths)).length === 0, "idle exit", 15000);
});

test("a detached host outlives the idle limit while an extension answers that it is busy", async () => {
	const opener = terminal([]);
	const host = await until(async () => (await listHosts(paths)).find((entry) => entry.session), "host");
	const busy = `${process.env.AGENTS_TEST_RELEASE}-busy`;
	writeFileSync(busy, "");
	opener.child.write("\x1a");
	assert.equal((await opener.exited).exitCode, 0);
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
	const host = await until(async () => (await listHosts(paths)).find((entry) => entry.session), "host");
	opener.child.write("spawn\r");
	await until(() => opener.text().includes("answer:"), "root reply");
	await until(() => readFileSync(hostSessionFile(host), "utf8").includes('"status":"completed"'), "owned Agent reply");
	opener.child.write("\x1a");
	assert.equal((await opener.exited).exitCode, 0);
	await delay(7000);
	assert.deepEqual((await listHosts(paths)).map((entry) => entry.pid), [host.pid]);
	rmSync(busy);
	await until(async () => (await listHosts(paths)).length === 0, "idle exit after owned work ends", 15000);
});

test("the workbench opens a Session once when Enter is pressed again while it opens", async () => {
	const opener = terminal(["--name", "twice"]);
	const host = await until(async () => (await listHosts(paths)).find((entry) => entry.session?.name === "twice"), "host");
	opener.child.write("\x1a");
	assert.equal((await opener.exited).exitCode, 0);
	const workbench = terminal(["agents"]);
	await until(() => workbench.text().includes("twice"), "listed");
	// Other tests' Sessions may be listed first.
	for (let i = 0; i < 30 && !/❯ \S+ twice/.test(workbench.text()); i++) {
		workbench.child.write("\x1b[B");
		await delay(50);
	}
	workbench.child.write("\r\r");
	await until(async () => (await listHosts(paths)).find((entry) => entry.pid === host.pid)?.attached, "attached");
	// A second attach would take the terminal over from the first, which would return to the list.
	await delay(500);
	assert.doesNotMatch(stripVTControlCharacters(workbench.output()), /Attached in another terminal/);
	workbench.child.write("\x1a");
	await until(() => workbench.text().includes("Pi Agents ·"), "back to the list");
	workbench.child.write("\x1a");
	await workbench.exited;
	process.kill(host.pid, "SIGTERM");
	await until(async () => !(await listHosts(paths)).some((entry) => entry.pid === host.pid), "host exit");
});

test("closing a preview marks its Session seen, and the next Session takes its row", async (t) => {
	const workbench = terminal(["agents"]);
	const names = ["alpha", "beta", "gamma"];
	t.after(async () => {
		workbench.child.kill();
		const hosts = (await listHosts(paths)).filter((entry) => names.includes(entry.session?.name));
		for (const host of hosts) process.kill(host.pid, "SIGTERM");
		await until(async () => !(await listHosts(paths)).some((entry) => hosts.some((host) => host.pid === entry.pid)), "host exit");
	});
	await until(() => workbench.text().includes("needs attention"), "connected");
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
	for (let i = 0; i < 30 && !new RegExp(`❯ \\S+ ${second}`).test(workbench.text()); i++) {
		workbench.child.write("\x1b[B");
		await delay(50);
	}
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
	workbench.child.write("\x1a");
	assert.equal((await workbench.exited).exitCode, 0);
});

test("a message given to a running Session reaches Pi only once the terminal is attached", async () => {
	const opener = terminal([]);
	const host = await until(async () => (await listHosts(paths)).find((entry) => entry.session), "host");
	opener.child.write("\x1a");
	assert.equal((await opener.exited).exitCode, 0);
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
	asking.child.write("\x1a");
	assert.equal((await asking.exited).exitCode, 0);
	process.kill(host.pid, "SIGTERM");
	await until(async () => (await listHosts(paths)).length === 0, "host exit");
});

test("pd main opens the one main Agent, named main and started in ~, from any directory", async () => {
	const first = terminal(["main"]);
	const host = await until(async () => (await listHosts(paths)).find((entry) => entry.session), "host");
	assert.equal(host.session.cwd, realpathSync(homedir()));
	assert.equal(host.session.name, "main");
	assert.equal(JSON.parse(readFileSync(paths.mainSession, "utf8")).main, hostSessionFile(host));
	first.child.write("\x1a");
	assert.equal((await first.exited).exitCode, 0);
	// Opened again, it is the same Session, even before it has a file.
	const second = terminal(["main"]);
	await until(() => second.text().includes("main"), "attached");
	assert.deepEqual((await listHosts(paths)).map((entry) => entry.session.id), [host.session.id]);
	second.child.write("hello\r");
	await until(() => second.text().includes("answer:hello"), "answer");
	// Its prompt carries the main Agent's instructions.
	assert.match(readFileSync(hostSessionFile(host), "utf8"), /"main_agent":"<main_agent>\\nYou are the user's main Agent\./);
	second.child.write("\x1a");
	assert.equal((await second.exited).exitCode, 0);
	process.kill(host.pid, "SIGTERM");
	await until(async () => (await listHosts(paths)).length === 0, "host exit");
	// Once it stopped, it continues from its file.
	const third = terminal(["main"]);
	await until(() => third.text().includes("answer:hello"), "continued");
	const continued = await until(async () => (await listHosts(paths)).find((entry) => entry.session), "continued host");
	assert.deepEqual([continued.session.id, continued.session.name], [host.session.id, "main"]);
	third.child.write("\x1a");
	assert.equal((await third.exited).exitCode, 0);
	process.kill(continued.pid, "SIGTERM");
	await until(async () => (await listHosts(paths)).length === 0, "host exit");
});

test("pd main --name opens the main Agent of that entry", async () => {
	const file = JSON.parse(readFileSync(paths.mainSession, "utf8")).main;
	const first = terminal(["main"]);
	const main = await until(async () => (await listHosts(paths)).find((entry) => entry.session), "host");
	assert.equal(hostSessionFile(main), file);
	first.child.write("\x1a");
	assert.equal((await first.exited).exitCode, 0);
	// Another entry starts another main Agent, named after it and started in the current directory.
	const project = mkdtempSync(join(home, "project-"));
	const second = terminal(["main", "--name", "work"], process.env, project);
	const work = await until(async () => (await listHosts(paths)).find((entry) => entry.session && entry.pid !== main.pid), "work host");
	assert.notEqual(work.session.id, main.session.id);
	assert.deepEqual([work.session.name, work.session.cwd], ["work", realpathSync(project)]);
	assert.deepEqual(JSON.parse(readFileSync(paths.mainSession, "utf8")), { main: file, work: hostSessionFile(work) });
	second.child.write("\x1a");
	assert.equal((await second.exited).exitCode, 0);
	// Opened again by its entry, it is the same Session.
	const third = terminal(["main", "--name", "work"]);
	await until(() => third.text().includes("work"), "attached");
	assert.deepEqual((await listHosts(paths)).map((entry) => entry.session.id).sort(), [main.session.id, work.session.id].sort());
	third.child.write("\x1a");
	assert.equal((await third.exited).exitCode, 0);
	for (const host of [main, work]) process.kill(host.pid, "SIGTERM");
	await until(async () => (await listHosts(paths)).length === 0, "host exit");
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
	for (const entry of [host, next]) process.kill(entry.pid, "SIGTERM");
	await until(async () => (await listHosts(paths)).length === 0, "host exit");
});

test("pd groups arguments as Pi reads them, so an option's value is never taken for an option", async () => {
	const { argGroups } = await import("../src/host/rpc-client.mjs");
	const { parseArgs } = await import(join(PI_PACKAGE, "dist/cli/args.js"));
	// `--thinking` takes `-p` and reports it as an invalid level.
	assert.deepEqual(argGroups(parseArgs, ["--thinking", "-p", "hello", "--append-system-prompt", "-c", "-p", "-c", "--", "-c"]),
		[["--thinking", "-p"], ["hello"], ["--append-system-prompt", "-c"], ["-p"], ["-c"], ["--", "-c"]]);
});

test("a terminal attaching to a background host gets Pi's startup queries and status, even when split across chunks", async () => {
	const { startHost } = await import("../src/host/client.mjs");
	const { FRAME, frame, readFrames } = await import("../src/host/frames.mjs");
	const net = await import("node:net");
	const script = join(home, "split.mjs");
	writeFileSync(script, `for (const text of ${JSON.stringify(["\x1b[?", "u\x1b]7501;state=working\x1b\\", "\x1b]7501;state=", "clear\x1b\\\x1b]7501;state=bl", "ocked\x1b\\"])}) {
		process.stdout.write(text);
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	setInterval(() => {}, 1000);`);
	const socket = await startHost(paths, { pi: process.execPath, args: [script], cwd: home, env: { ...process.env, NODE_OPTIONS: `--import=${process.env.PI_TEST_NET_GATE}` } });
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

	screen.child.write("\x1a");
	assert.equal((await screen.exited).exitCode, 0);
	process.kill(host.pid, "SIGTERM");
	await until(async () => (await listHosts(paths)).length === 0, "host exit");
});

test("-c finds the Session running in a host when the project keeps Sessions in a relative directory", async () => {
	const project = join(home, "project");
	mkdirSync(join(project, ".pi"), { recursive: true });
	writeFileSync(join(project, ".pi", "settings.json"), JSON.stringify({ sessionDir: "project-sessions" }));
	assert.deepEqual(await run(["--approve", "-p", "hello"], "", project), { code: 0, stdout: "answer:hello\n", stderr: "" });
	const host = (await listHosts(paths)).find((entry) => entry.session);
	assert.deepEqual(await run(["-p", "-c", "again"], "", project), { code: 0, stdout: "answer:again\n", stderr: "" });
	assert.deepEqual((await listHosts(paths)).map((entry) => entry.pid), [host.pid]);
	process.kill(host.pid, "SIGTERM");
	await until(async () => (await listHosts(paths)).length === 0, "host exit");
});

test("--mode rpc --session joins a Session a Pi outside a host holds, or reports it occupied, without starting a host", async () => {
	assert.equal((await run(["-p", "hello"])).code, 0);
	const [host] = await listHosts(paths);
	const sessionFile = hostSessionFile(host);
	process.kill(host.pid, "SIGTERM");
	await until(async () => (await listHosts(paths)).length === 0, "host exit");

	const plain = spawn(process.execPath, [join(PI_PACKAGE, "dist/bundle/cli.js"), "--mode", "rpc", "--session", sessionFile], { cwd: home, env: process.env, stdio: ["pipe", "ignore", "ignore"] });
	await until(async () => {
		try { return (await request(paths.session(host.session.id), { action: "status" }, { timeoutMs: 1000 })).ready; }
		catch (error) { if (!["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error; }
	}, "plain Pi");
	const joined = rpc(["--session", sessionFile]);
	assert.equal((await joined.call({ type: "get_state" })).data.sessionId, host.session.id);
	assert.equal(await joined.end(), 0);
	assert.deepEqual(await listHosts(paths), []);
	plain.kill("SIGTERM");
	await new Promise((resolve) => plain.once("exit", resolve));

	const locks = fileURLToPath(new URL("../src/roots/locks.mjs", import.meta.url));
	const holder = spawn(process.execPath, ["--input-type=module", "-e",
		`const { reserve } = await import(${JSON.stringify(locks)}); reserve(${JSON.stringify(paths.locks)}, ${JSON.stringify(sessionFile)}, ${JSON.stringify(host.session.id)}); console.log("held"); setInterval(() => {}, 1000);`,
	], { env: { ...process.env, NODE_OPTIONS: `--import=${process.env.PI_TEST_NET_GATE}` }, stdio: ["ignore", "pipe", "inherit"] });
	await new Promise((resolve) => holder.stdout.once("data", resolve));
	const occupied = await run(["--mode", "rpc", "--session", sessionFile]);
	holder.kill("SIGKILL");
	assert.equal(occupied.code, 1);
	assert.match(occupied.stderr, new RegExp(`Session ${host.session.id} is in use`));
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
	for (const host of await listHosts(paths)) process.kill(host.pid, "SIGTERM");
	await until(async () => (await listHosts(paths)).length === 0, "host exit");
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
	for (const host of await listHosts(paths)) process.kill(host.pid, "SIGTERM");
	await until(async () => (await listHosts(paths)).length === 0, "host exit");
});

test("host redraw timer preserves newer resize and post-exit resize keeps FRAME.exited", async () => {
	const { startHost } = await import("../src/host/client.mjs");
	const { FRAME, frame, json, readFrames } = await import("../src/host/frames.mjs");
	const net = await import("node:net");

	// 1. A resize arriving during the 100ms attach redraw window is not overwritten by the old attach size.
	const resizeScript = join(home, "resize.mjs");
	writeFileSync(resizeScript, `process.stdout.on("resize", () => process.stdout.write(\`SIZE:\${process.stdout.columns}x\${process.stdout.rows}\\n\`));
	process.stdout.write("READY\\n");
	setInterval(() => {}, 1000);`);
	const resizeSocket = await startHost(paths, { pi: process.execPath, args: [resizeScript], cwd: home, cols: 80, rows: 24, env: { ...process.env, NODE_OPTIONS: `--import=${process.env.PI_TEST_NET_GATE}` } });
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
	const exitSocket = await startHost(paths, { pi: process.execPath, args: [exitScript], cwd: home, cols: 80, rows: 24, env: { ...process.env, NODE_OPTIONS: `--import=${process.env.PI_TEST_NET_GATE}` }, waitForTerminal: true });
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
	const { attach } = await import("../src/host/client.mjs");
	const { FRAME, frame, readFrames } = await import("../src/host/frames.mjs");
	const { EventEmitter } = await import("node:events");
	const net = await import("node:net");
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

test("RPC client returns errors for JSON null and switch_session without sessionPath", async () => {
	const client = rpc([]);
	assert.equal((await client.call({ type: "get_state" })).success, true);
	// Send JSON null directly.
	const child = spawn(process.execPath, [fileURLToPath(new URL("../bin/pd.mjs", import.meta.url)), "--mode", "rpc"], { cwd: home, env: process.env, stdio: ["pipe", "pipe", "pipe"] });
	const responses = [];
	let buf = "";
	child.stdout.on("data", (chunk) => {
		buf += chunk;
		for (let at; (at = buf.indexOf("\n")) >= 0; buf = buf.slice(at + 1)) responses.push(JSON.parse(buf.slice(0, at)));
	});
	child.stdin.write("null\n");
	child.stdin.write(`${JSON.stringify({ id: "bad-switch", type: "switch_session" })}\n`);
	child.stdin.write(`${JSON.stringify({ id: "ok", type: "get_state" })}\n`);
	await until(() => responses.some((r) => r.type === "response" && r.id === "ok"), "ok response");
	assert.equal(responses.find((r) => r.type === "response" && r.command === "parse")?.success, false);
	assert.equal(responses.find((r) => r.type === "response" && r.id === "bad-switch")?.success, false);
	assert.equal(responses.find((r) => r.type === "response" && r.id === "ok")?.success, true);
	child.stdin.end();
	assert.equal(await new Promise((resolve) => child.on("exit", resolve)), 0);
	assert.equal(await client.end(), 0);
	for (const host of await listHosts(paths)) process.kill(host.pid, "SIGTERM");
	await until(async () => (await listHosts(paths)).length === 0, "host exit");
});

test("hostExtension onChange invokes remaining listeners when one unsubscribes", async () => {
	const { FRAME, frame } = await import("../src/host/frames.mjs");
	const { registerHooks } = await import("node:module");
	const { pathToFileURL } = await import("node:url");
	const net = await import("node:net");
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
		const host = hostExtension(pi, { treeIdle: () => true, rpcClients: () => 0 });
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
