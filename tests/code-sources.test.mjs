import "./isolated.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { codeChanges, codeSource, gitHead, trackCode } from "../src/host/code.mjs";

const home = realpathSync(mkdtempSync("/tmp/pa-code-"));
process.on("exit", () => rmSync(home, { recursive: true, force: true }));
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main", ...args], { cwd, encoding: "utf8" }).trim();
function write(dir, files) {
	for (const [name, text] of Object.entries(files)) { mkdirSync(join(dir, name, ".."), { recursive: true }); writeFileSync(join(dir, name), text); }
}
function repo(name, files) {
	const dir = join(home, name);
	mkdirSync(dir, { recursive: true });
	git(dir, "init", "-q");
	write(dir, files);
	git(dir, "add", "-A");
	git(dir, "commit", "-qm", "first");
	return dir;
}
const commit = (dir, files) => { write(dir, files); git(dir, "add", "-A"); git(dir, "commit", "-qm", "next"); return git(dir, "rev-parse", "HEAD"); };
/** The changes of the sources named `name`, once `ready` holds for them, polled while a `git rev-parse` may answer. */
async function changesOf(name, ready = () => true) {
	for (let i = 0; i < 100; i++) {
		const changes = codeChanges().filter((c) => c.name === name);
		if (ready(changes)) return changes;
		await delay(20);
	}
	return codeChanges().filter((c) => c.name === name);
}

test("a git checkout's HEAD names its code, read from its files, also in a worktree and from packed refs", () => {
	const dir = repo("checkout", { "package.json": "{}", "src/index.ts": "" });
	const head = git(dir, "rev-parse", "HEAD");
	assert.equal(gitHead(dir), head);
	assert.deepEqual(codeSource(join(dir, "src/index.ts")), { kind: "git", root: dir, name: "checkout" });
	git(dir, "pack-refs", "--all");
	assert.equal(gitHead(dir), head);
	const worktree = join(home, "checkout-wt");
	git(dir, "worktree", "add", "-q", "-b", "other", worktree);
	const next = commit(worktree, { "src/index.ts": "// next" });
	assert.equal(gitHead(worktree), next);
	assert.equal(gitHead(dir), head);
	// Detached.
	git(dir, "checkout", "-q", "--detach", next);
	assert.equal(gitHead(dir), next);
});

test("a commit to a checkout makes its code out of date, and changes it has not committed do not", async () => {
	const dir = repo("plugin", { "package.json": JSON.stringify({ name: "plugin", version: "1.0.0" }), "index.ts": "" });
	const before = git(dir, "rev-parse", "HEAD");
	trackCode([join(dir, "index.ts")]);
	assert.deepEqual(codeChanges().filter((c) => c.name === "plugin"), []);
	write(dir, { "index.ts": "// dirty" });
	assert.deepEqual(codeChanges().filter((c) => c.name === "plugin"), []);
	const after = commit(dir, {});
	assert.deepEqual(codeChanges().filter((c) => c.name === "plugin"), [{ name: "plugin", from: before.slice(0, 7), to: after.slice(0, 7) }]);
	// Tracked from when this process first loaded it.
	trackCode([join(dir, "index.ts")]);
	assert.equal(codeChanges().filter((c) => c.name === "plugin").length, 1);
});

test("a commit to a larger checkout makes a directory's code out of date only when it changes that directory", async () => {
	const dir = repo("dotfiles", { "README.md": "", "config/pi/plugins/telegram/index.ts": "", "config/pi/extensions/loose.ts": "" });
	const base = git(dir, "rev-parse", "HEAD");
	trackCode([join(dir, "config/pi/plugins/telegram/index.ts"), join(dir, "config/pi/extensions/loose.ts")]);
	assert.deepEqual(codeSource(join(dir, "config/pi/plugins/telegram/index.ts")), { kind: "subdir", root: dir, subdir: "config/pi/plugins/telegram", name: "telegram" });
	commit(dir, { "README.md": "unrelated" });
	assert.deepEqual(await changesOf("telegram", () => false), []);
	const next = commit(dir, { "config/pi/plugins/telegram/index.ts": "// next" });
	assert.deepEqual(await changesOf("telegram", (c) => c.length > 0), [{ name: "telegram", from: base.slice(0, 7), to: next.slice(0, 7) }]);
	// A loose file goes by the directory it is in.
	assert.deepEqual(await changesOf("extensions"), []);
	commit(dir, { "config/pi/extensions/loose.ts": "// next" });
	assert.equal((await changesOf("extensions", (c) => c.length > 0)).length, 1);
});

test("an npm package's version names its code, also inside a checkout, and loose files are not tracked", () => {
	const outer = repo("config", { "README.md": "" });
	const pkg = join(outer, "npm/node_modules/@scope/status");
	write(pkg, { "package.json": JSON.stringify({ name: "@scope/status", version: "1.0.0" }), "index.js": "" });
	trackCode([join(pkg, "index.js")]);
	assert.deepEqual(codeSource(join(pkg, "index.js")), { kind: "npm", root: pkg, name: "@scope/status" });
	assert.deepEqual(codeChanges().filter((c) => c.name === "@scope/status"), []);
	write(pkg, { "package.json": JSON.stringify({ name: "@scope/status", version: "1.1.0" }) });
	assert.deepEqual(codeChanges().filter((c) => c.name === "@scope/status"), [{ name: "@scope/status", from: "1.0.0", to: "1.1.0" }]);
	const loose = join(home, "loose");
	write(loose, { "ext.ts": "" });
	assert.equal(codeSource(join(loose, "ext.ts")), undefined);
});

test("a directory removed from a larger checkout makes its code out of date, and a checkout that cannot be read has no HEAD", async () => {
	const dir = repo("dotfiles-removed", { "README.md": "", "plugins/gone/index.ts": "" });
	trackCode([join(dir, "plugins/gone/index.ts")]);
	git(dir, "rm", "-rq", "plugins/gone");
	git(dir, "commit", "-qm", "remove");
	assert.equal((await changesOf("gone", (c) => c.length > 0)).length, 1);
	// A worktree whose common directory is not a file.
	const broken = join(home, "broken");
	mkdirSync(join(broken, "gitdir/commondir"), { recursive: true });
	writeFileSync(join(broken, ".git"), `gitdir: ${join(broken, "gitdir")}\n`);
	assert.equal(gitHead(broken), undefined);
});

test("a source is named by its package.json name, else by its directory", () => {
	const live = repo("pi-roam-attach-live", { "package.json": JSON.stringify({ name: "pi-roam-attach" }), "index.ts": "" });
	assert.deepEqual(codeSource(join(live, "index.ts")), { kind: "git", root: live, name: "pi-roam-attach" });
	const dir = repo("dotfiles-named", { "plugins/web/package.json": JSON.stringify({ name: "@dotfiles/web" }), "plugins/web/pi/index.ts": "" });
	assert.deepEqual(codeSource(join(dir, "plugins/web/pi/index.ts")), { kind: "subdir", root: dir, subdir: "plugins/web", name: "@dotfiles/web" });
	// A blank name goes by the directory.
	const blank = repo("blank-name", { "package.json": JSON.stringify({ name: " " }), "index.ts": "" });
	assert.equal(codeSource(join(blank, "index.ts")).name, "blank-name");
});
