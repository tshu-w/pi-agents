// Runs the tests against the lowest Pi that peerDependencies allow, in a copy of the repository whose development
// dependencies take that Pi, so that the working tree's node_modules and lock file keep the Pi of devDependencies.
// The type check runs only against the latest Pi, with `npm test`: Pi loads extensions without one.
// It gives npm and the tests an environment of named variables alone, a temporary home, an empty npm user
// configuration, and a copy of the user's npm cache, which npm prefers; npm may reach only registry.npmjs.org, for what
// the cache lacks, and the script says whether it did. The tests then run behind tests/run.mjs's gates.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
// Another version as the argument, to find the lowest one that passes.
const version = process.argv[2] ?? /^>=\s*(\d+\.\d+\.\d+)$/.exec(pkg.peerDependencies?.["@earendil-works/pi-coding-agent"] ?? "")?.[1];
if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) throw new Error("peerDependencies must give @earendil-works/pi-coding-agent as >=x.y.z, and a version argument must be x.y.z");
const REGISTRY = "registry.npmjs.org";

const work = mkdtempSync(join(tmpdir(), "min-pi-"));
const dir = (name) => (mkdirSync(join(work, name), { recursive: true }), join(work, name));
const copy = dir("repo");
const [npmrc, refused, reached] = [join(work, "npmrc"), join(work, "refused.log"), join(work, "reached.log")];
writeFileSync(npmrc, "");
writeFileSync(`${npmrc}-global`, "");
// The user's npm cache, found without reading the user's .npmrc, as npm run gives it, else the XDG one, else npm's default.
const userCache = [process.env.npm_config_cache, join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "npm")].find((path) => path && existsSync(join(path, "_cacache"))) ?? join(homedir(), ".npm");
const cache = join(work, "npm-cache");
if (existsSync(userCache)) {
	// On APFS a clone, which copies no file's data.
	// Links followed, so that nothing in the copy leads back to the user's cache.
	try { execFileSync("cp", ["-cRL", userCache, cache], { stdio: "ignore" }); }
	catch { rmSync(cache, { recursive: true, force: true }); cpSync(userCache, cache, { recursive: true, dereference: true }); }
}
const gate = pathToFileURL(join(copy, "tests", "net-gate.mjs")).href;
// Named variables alone: no credential of the user's reaches npm, git, or the tests.
const base = { PATH: process.env.PATH, LANG: process.env.LANG ?? "en_US.UTF-8", HOME: dir("home"), TMPDIR: dir("tmp"), GIT_CONFIG_NOSYSTEM: "1" };
const npm = {
	...base,
	NPM_CONFIG_USERCONFIG: npmrc,
	NPM_CONFIG_GLOBALCONFIG: `${npmrc}-global`,
	// Installed packages run no scripts, which the gate does not reach.
	npm_config_ignore_scripts: "true",
	npm_config_cache: cache,
	npm_config_registry: `https://${REGISTRY}/`,
	npm_config_update_notifier: "false",
	npm_config_audit: "false",
	npm_config_fund: "false",
	NODE_OPTIONS: `--import ${gate}`,
	PI_TEST_NET_LOG: refused,
};
const online = { ...npm, npm_config_prefer_offline: "true", PI_TEST_NET_ALLOW: REGISTRY, PI_TEST_NET_USED: reached };
const run = (command, args, env) => execFileSync(command, args, { cwd: copy, stdio: "inherit", env });
try {
	const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
	for (const file of files) {
		mkdirSync(dirname(join(copy, file)), { recursive: true });
		cpSync(join(root, file), join(copy, file));
	}
	/** The dependencies a package's release declares, or undefined when there is no such release. */
	const dependenciesOf = (name) => {
		try {
			return [JSON.parse(execFileSync("npm", ["view", `${name}@${version}`, "dependencies", "--json"], { cwd: copy, encoding: "utf8", env: online, stdio: ["ignore", "pipe", "ignore"] }) || "{}")].flat()[0] ?? {};
		} catch {
			return undefined;
		}
	};
	// Pi's packages of one release, resolved afresh, as Pi's own dependencies differ by release.
	const devDependencies = { ...pkg.devDependencies, "@earendil-works/pi-coding-agent": version };
	// Pi Roam has releases of its own and only the Roam plugin's tests (roam/) take it: left out here.
	delete devDependencies["@earendil-works/pi-roam"];
	for (const name of Object.keys(devDependencies)) if (name.startsWith("@earendil-works/")) devDependencies[name] = version;
	// Older releases take Pi's other packages by caret ranges, which would resolve to the latest ones: each of them, at any
	// depth, that has a release of this version takes it.
	const overrides = {};
	const queue = ["@earendil-works/pi-coding-agent"];
	while (queue.length > 0) {
		for (const name of Object.keys(dependenciesOf(queue.shift()) ?? {})) {
			if (!name.startsWith("@earendil-works/pi-") || name in overrides || !dependenciesOf(name)) continue;
			overrides[name] = version;
			queue.push(name);
		}
	}
	// The tests alone, without the type check some test scripts start with.
	const scripts = { ...pkg.scripts, test: pkg.scripts.test.replace(/^(tsc -p tsconfig\.json|npm run typecheck) && /, "") };
	writeFileSync(join(copy, "package.json"), `${JSON.stringify({ ...pkg, scripts, devDependencies, overrides }, null, "\t")}\n`);
	rmSync(join(copy, "package-lock.json"), { force: true });
	// A repository of its own with a commit, as code that reads its version from Git expects one.
	run("git", ["init", "--quiet"], base);
	run("git", ["-c", "user.name=test", "-c", "user.email=test@localhost", "-c", "commit.gpgsign=false", "commit", "--quiet", "--allow-empty", "--message", "copy"], base);
	console.log(`Pi ${version}`);
	run("npm", ["install"], online);
	const hosts = existsSync(reached) ? [...new Set(readFileSync(reached, "utf8").trim().split("\n").map((line) => line.split(" ")[1]))] : [];
	console.log(hosts.length > 0 ? `npm went to ${hosts.join(", ")} for what its cache lacked.` : "npm installed from its cache alone.");
	run("npm", ["test"], { ...npm, npm_config_offline: "true" });
	const denied = existsSync(refused) ? readFileSync(refused, "utf8").trim() : "";
	if (denied) throw new Error(`Refused network access:\n${denied}`);
} finally {
	rmSync(work, { recursive: true, force: true });
}
