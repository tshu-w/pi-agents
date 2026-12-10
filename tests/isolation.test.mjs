import "./isolated.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Each gate of run.mjs, checked through run.mjs itself: a probe it runs, with a credential, a network client, and a
// remote host in reach, reports what it sees. Removing any gate fails one of these.
const run = fileURLToPath(new URL("./run.mjs", import.meta.url));
const SENTINEL = "sk-probe-0123456789abcdef";

function probe() {
	const dir = mkdtempSync(join(tmpdir(), "probe-"));
	const script = join(dir, "probe.mjs");
	// Its refusals go to a log of its own, so that run.mjs sees none of them.
	writeFileSync(script, `
import { spawnSync } from "node:child_process";
import net from "node:net";
import { readFileSync } from "node:fs";
const log = ${JSON.stringify(join(dir, "refused.log"))};
process.env.PI_TEST_NET_LOG = log;
const connect = () => new Promise((resolve) => {
	const socket = net.connect({ host: "192.0.2.1", port: 80 });
	socket.on("error", (error) => resolve(error.code));
	socket.on("connect", () => (socket.destroy(), resolve("connected")));
});
const child = spawnSync(process.execPath, ["-e", "require('node:net').connect({ host: '192.0.2.1', port: 80 }).on('error', (e) => console.log(e.code)).on('connect', () => console.log('connected'))"], { encoding: "utf8", env: { ...process.env, PI_TEST_NET_LOG: log } });
const curl = spawnSync("curl", ["https://example.com"], { env: { ...process.env, PI_TEST_NET_LOG: log } });
const git = spawnSync("git", ["ls-remote", "https://example.com/repo.git"], { env: { ...process.env, PI_TEST_NET_LOG: log } });
console.log(JSON.stringify({ env: process.env, npmrc: readFileSync(process.env.NPM_CONFIG_USERCONFIG, "utf8"), connect: await connect(), child: child.stdout.trim(), curl: curl.status, git: git.status }));
`);
	const result = spawnSync(process.execPath, [run, script], { encoding: "utf8", env: { ...process.env, PROBE_API_KEY: SENTINEL, GH_TOKEN: SENTINEL, HOME: userInfo().homedir } });
	assert.equal(result.status, 0, result.stderr);
	return JSON.parse(result.stdout.trim().split("\n").at(-1));
}

test("run.mjs gives tests no credentials, no network but this machine, and none of the user's directories", () => {
	const { env, npmrc, connect, child, curl, git } = probe();
	// Credentials.
	assert.deepEqual(Object.entries(env).filter(([, value]) => value === SENTINEL), []);
	// Network: Node, in the test process and the Node processes it starts, and network clients on PATH.
	assert.equal(connect, "ERR_TEST_NET_DENIED");
	assert.equal(child, "ERR_TEST_NET_DENIED");
	assert.equal(curl, 126);
	assert.equal(git, 126);
	// Directories: none of the user's home, and npm without the user's configuration or cache.
	const home = userInfo().homedir;
	for (const name of ["HOME", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "PI_CODING_AGENT_DIR", "NPM_CONFIG_USERCONFIG", "npm_config_cache"]) {
		assert.ok(env[name] && env[name] !== home && !env[name].startsWith(`${home}/`), `${name} is ${env[name]}`);
	}
	assert.equal(npmrc, "");
	assert.equal(env.npm_config_offline, "true");
	assert.equal(env.PI_OFFLINE, "1");
});

test("a refusal fails the run, even one the refused code swallowed", () => {
	const dir = mkdtempSync(join(tmpdir(), "probe-"));
	const script = join(dir, "swallow.mjs");
	writeFileSync(script, `import net from "node:net"; net.connect({ host: "192.0.2.1", port: 80 }).on("error", () => {});`);
	const result = spawnSync(process.execPath, [run, script], { encoding: "utf8", env: process.env });
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /Refused network access/);
});

test("every test file starts behind the gates", () => {
	const dir = fileURLToPath(new URL(".", import.meta.url));
	const unguarded = readdirSync(dir).filter((name) => /\.test\.(mjs|ts)$/.test(name) && !readFileSync(join(dir, name), "utf8").startsWith('import "./isolated.mjs";'));
	assert.deepEqual(unguarded, []);
});

test("this test process is behind the same gates", () => {
	assert.deepEqual(Object.keys(process.env).filter((name) => /(_API_KEY|_TOKEN|_SECRET)$/.test(name)), []);
	assert.ok(process.env.NODE_OPTIONS.includes(process.env.PI_TEST_NET_GATE));
	assert.ok(execFileSync("sh", ["-c", "command -v curl"], { encoding: "utf8" }).trim().startsWith(process.env.PI_TEST_ISOLATED));
});

test("a test file run without run.mjs refuses to run", () => {
	const result = spawnSync(process.execPath, ["--test", fileURLToPath(import.meta.url)], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: userInfo().homedir } });
	assert.notEqual(result.status, 0);
	assert.match(result.stdout + result.stderr, /run them with `npm test`/);
});
