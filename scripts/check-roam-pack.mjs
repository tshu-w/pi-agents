// Checks the Roam plugin as the npm package ships it: packs the repository, unpacks it, and runs `pi-roam plugin check`
// on the unpacked package, so a `files` list that leaves out `roam/` fails before a release. `plugin check` builds no
// facet, so every file the plugin imports outside `roam/` (`core/`) is checked to be in the package too.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

const work = mkdtempSync(join(tmpdir(), "roam-pack-"));
try {
	const tarball = execFileSync("npm", ["pack", "--silent", "--pack-destination", work], { encoding: "utf8" }).trim().split("\n").at(-1);
	execFileSync("tar", ["-xzf", join(work, tarball), "-C", work]);
	const pkg = join(work, "package");
	execFileSync("npx", ["--no-install", "pi-roam", "plugin", "check", pkg], { stdio: "inherit" });
	// The relative imports of the plugin's own files (tests left out), each found in the package.
	const missing = [];
	const walk = (dir) =>
		readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
			entry.isDirectory() ? (entry.name === "test" ? [] : walk(join(dir, entry.name))) : [join(dir, entry.name)],
		);
	const seen = new Set();
	const queue = walk(join(pkg, "roam")).filter((file) => /\.tsx?$/.test(file));
	while (queue.length > 0) {
		const file = queue.shift();
		if (seen.has(file)) continue;
		seen.add(file);
		for (const [, spec] of readFileSync(file, "utf8").matchAll(/from\s+"(\.{1,2}\/[^"]+)"/g)) {
			const target = resolve(dirname(file), spec);
			if (!existsSync(target)) missing.push(`${relative(pkg, file)} imports ${spec}`);
			else if (/\.tsx?$/.test(target)) queue.push(target);
		}
	}
	if (missing.length > 0) throw new Error(`The package lacks files the Roam plugin imports:\n${missing.join("\n")}`);
	console.log(`The package holds every file the Roam plugin imports (${seen.size} files).`);
} finally {
	rmSync(work, { recursive: true, force: true });
}
