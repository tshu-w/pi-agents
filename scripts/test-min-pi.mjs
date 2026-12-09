// Runs the tests against the lowest Pi that peerDependencies allow, in a copy of the repository whose development
// dependencies take that Pi, so that the working tree's node_modules and lock file keep the Pi of devDependencies.
// The type check runs only against the latest Pi, with `npm test`: Pi loads extensions without one.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
// Another version as the argument, to find the lowest one that passes.
const version = process.argv[2] ?? /^>=\s*(\d+\.\d+\.\d+)$/.exec(pkg.peerDependencies?.["@earendil-works/pi-coding-agent"] ?? "")?.[1];
if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) throw new Error("peerDependencies must give @earendil-works/pi-coding-agent as >=x.y.z, and a version argument must be x.y.z");

const copy = mkdtempSync(join(tmpdir(), "min-pi-"));
// Without Git's variables, which could point its commands at this repository.
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
const run = (command, args) => execFileSync(command, args, { cwd: copy, stdio: "inherit", env });
/** The dependencies a package's release declares, or undefined when there is no such release. */
const dependenciesOf = (name) => {
	try {
		return [JSON.parse(execFileSync("npm", ["view", `${name}@${version}`, "dependencies", "--json"], { encoding: "utf8", env, stdio: ["ignore", "pipe", "ignore"] }) || "{}")].flat()[0] ?? {};
	} catch {
		return undefined;
	}
};
try {
	const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
	for (const file of files) {
		mkdirSync(dirname(join(copy, file)), { recursive: true });
		cpSync(join(root, file), join(copy, file));
	}
	// Pi's packages of one release, resolved afresh, as Pi's own dependencies differ by release.
	const devDependencies = { ...pkg.devDependencies, "@earendil-works/pi-coding-agent": version };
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
	run("git", ["init", "--quiet"]);
	run("git", ["-c", "user.name=test", "-c", "user.email=test@localhost", "-c", "commit.gpgsign=false", "commit", "--quiet", "--allow-empty", "--message", "copy"]);
	console.log(`Pi ${version}`);
	run("npm", ["install", "--no-audit", "--no-fund"]);
	run("npm", ["test"]);
} finally {
	rmSync(copy, { recursive: true, force: true });
}
