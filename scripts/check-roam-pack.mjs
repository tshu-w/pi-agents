// Checks the Roam plugin as the npm package ships it: packs the repository, unpacks it, and runs `pi-roam plugin check`
// on the unpacked package, so a `files` list that leaves out `roam/` or the `core/` it imports fails before a release.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const work = mkdtempSync(join(tmpdir(), "roam-pack-"));
try {
	const tarball = execFileSync("npm", ["pack", "--silent", "--pack-destination", work], { encoding: "utf8" }).trim().split("\n").at(-1);
	execFileSync("tar", ["-xzf", join(work, tarball), "-C", work]);
	execFileSync("npx", ["--no-install", "pi-roam", "plugin", "check", join(work, "package")], { stdio: "inherit" });
} finally {
	rmSync(work, { recursive: true, force: true });
}
