// Runs `node` with the given arguments, as `node --test ...`, behind three gates, as pi-domo's tests run:
// - credentials: an environment built from scratch, of this process's variables only PATH and those named in PASS, none
//   of them a credential's;
// - network: `net-gate.mjs` in NODE_OPTIONS of every Node process, which reach only this machine, and on PATH programs
//   that refuse in place of the network clients, `git` given a remote URL too; a refusal anywhere fails the run;
// - directories: a temporary HOME, TMPDIR, XDG directories, Pi agent directory, and npm configuration and cache, with
//   PI_OFFLINE; and stand-ins for the clipboard, openers, editors, notifications, the keychain, and service managers.
// Test files import `isolated.mjs`, which refuses to run them without these.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Variables a test explicitly opts into.
const PASS = [];
const PROGRAMS = ["pbcopy", "pbpaste", "wl-copy", "wl-paste", "xclip", "xsel", "open", "xdg-open", "osascript", "security", "launchctl", "systemctl", "notify-send", "terminal-notifier", "editor"];
// The network clients tests could run.
const NETWORK = ["ssh", "scp", "sftp", "curl", "wget", "nc", "telnet", "gh"];
const CREDENTIAL = /(_API_KEY|_TOKEN|_SECRET|_SECRET_ACCESS_KEY)$|^AWS_(ACCESS_KEY_ID|BEARER_TOKEN_BEDROCK|PROFILE)$/;
if (PASS.some((name) => CREDENTIAL.test(name))) throw new Error("PASS must not name a credential's variable");
// Network clients a test that needs them opts into.
const allowNetwork = [];
// Short, for Unix socket paths, which have at most 103 bytes on macOS.
const root = mkdtempSync("/tmp/pt-");
const dir = (name) => (mkdirSync(join(root, name), { recursive: true }), join(root, name));
const bin = dir("bin");
const [log, clipboard, netLog, npmrc] = [join(root, "programs.log"), join(root, "clipboard"), join(root, "network.log"), join(root, "npmrc")];
const program = `#!/bin/sh
name=$(basename "$0")
printf '%s\\n' "$name $*" >> '${log}'
case "$name" in
pbcopy|wl-copy) cat > '${clipboard}' ;;
pbpaste|wl-paste) cat '${clipboard}' 2>/dev/null ;;
xclip|xsel) case " $* " in *" -o "*|*" -out "*|*" --output "*) cat '${clipboard}' 2>/dev/null ;; *) cat > '${clipboard}' ;; esac ;;
esac
exit 0
`;
for (const name of PROGRAMS) writeFileSync(join(bin, name), program, { mode: 0o755 });
const refuse = `printf '%s\\n' "$$ $(basename "$0") $*" >> "\${PI_TEST_NET_LOG:-${netLog}}"
echo "$(basename "$0"): no network in tests" >&2
exit 126
`;
for (const name of NETWORK.filter((name) => !allowNetwork.includes(name))) writeFileSync(join(bin, name), `#!/bin/sh\n${refuse}`, { mode: 0o755 });
// git, but with a remote URL, as `https://…`, `ssh://…`, or `user@host:path`, and its network commands unless they name
// a local path, as they may name a configured remote.
const git = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
writeFileSync(join(bin, "git"), `#!/bin/sh
network=
local=
for arg in "$@"; do
	case "$arg" in
	file://*|/*|./*|../*) local=1 ;;
	*://*|*@*:*) ${refuse.replaceAll("\n", "\n\t\t")};;
	clone|fetch|pull|push|ls-remote) [ -z "$network" ] && network=1 ;;
	esac
done
if [ -n "$network" ] && [ -z "$local" ]; then
	${refuse.replaceAll("\n", "\n\t")}
fi
exec '${git}' "$@"
`, { mode: 0o755 });
const noNative = join(bin, "no-native-clipboard.cjs");
writeFileSync(noNative, `const Module = require("node:module");
const load = Module._load;
Module._load = function (request, ...rest) {
	if (/-platform(-x11)?\\.node$/.test(request)) throw new Error("no native clipboard in tests");
	return load.call(this, request, ...rest);
};
`);
writeFileSync(npmrc, "");
writeFileSync(`${npmrc}-global`, "");
const gate = pathToFileURL(fileURLToPath(new URL("./net-gate.mjs", import.meta.url))).href;

const env = {
	PATH: `${bin}:${process.env.PATH}`,
	LANG: "en_US.UTF-8",
	HOME: dir("home"),
	TMPDIR: dir("tmp"),
	XDG_CONFIG_HOME: dir("config"),
	XDG_DATA_HOME: dir("data"),
	XDG_STATE_HOME: dir("state"),
	XDG_CACHE_HOME: dir("cache"),
	PI_CODING_AGENT_DIR: dir("pi-agent"),
	PI_OFFLINE: "1",
	GIT_CONFIG_NOSYSTEM: "1",
	EDITOR: join(bin, "editor"),
	VISUAL: join(bin, "editor"),
	WAYLAND_DISPLAY: "pi-test",
	// npm reads no configuration of the user's, whose .npmrc may hold a registry's token, and writes no cache of theirs.
	NPM_CONFIG_USERCONFIG: npmrc,
	NPM_CONFIG_GLOBALCONFIG: `${npmrc}-global`,
	npm_config_cache: dir("npm-cache"),
	npm_config_offline: "true",
	npm_config_update_notifier: "false",
	npm_config_audit: "false",
	npm_config_fund: "false",
	NODE_OPTIONS: `--require ${noNative} --import ${gate}`,
	PI_TEST_NET_GATE: gate,
	PI_TEST_NET_LOG: netLog,
	PI_TEST_ISOLATED: root,
	...Object.fromEntries(PASS.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]])),
};
const child = spawn(process.execPath, process.argv.slice(2), { env, stdio: "inherit" });
// A signal for this process goes to the tests, which end before it cleans up.
for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(name, () => child.kill(name));
const cleanup = () => rmSync(root, { recursive: true, force: true });
child.on("error", (error) => {
	cleanup();
	throw error;
});
child.on("exit", (code) => {
	// A refusal fails the run, even one the code that was refused swallowed.
	const refused = existsSync(netLog) ? readFileSync(netLog, "utf8").trim() : "";
	if (refused) process.stderr.write(`Refused network access (tests/net-gate.mjs):\n${refused}\n`);
	cleanup();
	process.exit(refused ? code || 1 : code ?? 1);
});
