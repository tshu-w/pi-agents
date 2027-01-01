import "./isolated.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const { default: lockExtension } = await import("../src/roots/lock-extension.mjs");
import { killAndWait, spawnLockHolder } from "./helpers.mjs";
const { statePaths } = await import("../src/roots/paths.mjs");

const dir = mkdtempSync("/tmp/pa-lock-input-");
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
const session = (id) => {
	const file = join(dir, `${id}.jsonl`);
	writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd: dir })}\n`);
	return file;
};

/** The extension with its handlers, and a context that records what the user sees. */
function start(id) {
	const handlers = new Map();
	lockExtension({ on: (event, handler) => handlers.set(event, handler) });
	const seen = { notices: [], editor: [], shutdown: false };
	const file = session(id);
	const ctx = {
		mode: "tui", hasUI: true,
		sessionManager: { getSessionFile: () => file, getSessionId: () => id },
		ui: { notify: (message, level) => seen.notices.push([message, level]), setEditorText: (text) => seen.editor.push(text) },
		shutdown() { seen.shutdown = true; },
	};
	const input = (text, source = "interactive") => handlers.get("input")({ type: "input", text, source }, ctx);
	return { handlers, ctx, seen, input, file };
}

test("input before the Session is ready goes back to the editor with a notice, and passes once it is ready", async () => {
	const { handlers, ctx, seen, input } = start("starting");
	assert.deepEqual(input("first words"), { action: "handled" });
	assert.deepEqual(seen.editor, ["first words"]);
	assert.deepEqual(seen.notices, [["The Session is still starting. Try again shortly.", "info"]]);
	await handlers.get("session_start")({ reason: "startup" }, ctx);
	assert.equal(input("now"), undefined);
	assert.deepEqual(seen.editor, ["first words"]);
	await handlers.get("session_shutdown")({ reason: "quit" }, ctx);
});

test("input while the Session switches goes back to the editor and does not pass", async () => {
	const { handlers, ctx, seen, input } = start("switching");
	await handlers.get("session_start")({ reason: "startup" }, ctx);
	const target = session("switch-target");
	assert.deepEqual(handlers.get("session_before_switch")({ reason: "resume", targetSessionFile: target }, ctx), { cancel: true });
	assert.deepEqual(input("while switching"), { action: "handled" });
	assert.deepEqual(seen.editor, ["while switching"]);
	assert.deepEqual(seen.notices.at(-1), ["Wait for the Session switch to finish before sending a message.", "info"]);
	await handlers.get("session_shutdown")({ reason: "quit" }, ctx);
});

test("input to a Session another Pi holds is refused with the error, as before", async () => {
	const { handlers, ctx, seen, input, file } = start("held");
	const holder = await spawnLockHolder(statePaths().locks, file, "held");
	try {
		await handlers.get("session_start")({ reason: "startup" }, ctx);
		assert.equal(seen.shutdown, true);
		seen.notices.length = 0;
		assert.deepEqual(input("lost?"), { action: "handled" });
		assert.deepEqual(seen.editor, []);
		assert.equal(seen.notices.length, 1);
		assert.match(seen.notices[0][0], /is in use/);
		assert.equal(seen.notices[0][1], "error");
	} finally { await killAndWait(holder); }
});

test("input that did not come from the editor is not put back there", () => {
	const { seen, input } = start("from-extension");
	assert.deepEqual(input("queued", "extension"), { action: "handled" });
	assert.deepEqual(seen.editor, []);
	assert.deepEqual(seen.notices, [["The Session is still starting. Try again shortly.", "info"]]);
});
