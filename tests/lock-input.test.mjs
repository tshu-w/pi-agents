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
const session = (id, name = id) => {
	const file = join(dir, `${name}.jsonl`);
	writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd: dir })}\n`);
	return file;
};

/** The extension with its handlers, and a context that records what the user sees. */
function start(id, name = id) {
	const handlers = new Map();
	lockExtension({ on: (event, handler) => handlers.set(event, handler) });
	const seen = { notices: [], editor: [], draft: "", shutdown: false };
	const file = session(id, name);
	const ctx = {
		mode: "tui", hasUI: true,
		sessionManager: { getSessionFile: () => file, getSessionId: () => id },
		ui: { notify: (message, level) => seen.notices.push([message, level]), setEditorText: (text) => { seen.editor.push(text); seen.draft = text; }, getEditorText: () => seen.draft },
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

test("input while the Session switches goes back to the editor and does not pass, though Pi has retired the old context", async () => {
	const { handlers, ctx, seen, input } = start("switching");
	await handlers.get("session_start")({ reason: "startup" }, ctx);
	const target = session("switch-target");
	assert.deepEqual(handlers.get("session_before_switch")({ reason: "resume", targetSessionFile: target }, ctx), { cancel: true });
	// Pi retires the old runner's context before the new Session is made; input may still reach this hook.
	const retired = { ...ctx };
	for (const key of ["hasUI", "ui", "mode"]) Object.defineProperty(retired, key, { get() { throw new Error("stale context"); } });
	assert.deepEqual(handlers.get("input")({ type: "input", text: "while switching", source: "interactive" }, retired), { action: "handled" });
	assert.deepEqual(seen.editor, ["while switching"]);
	assert.deepEqual(seen.notices.at(-1), ["Wait for the Session switch to finish before sending a message.", "info"]);
	await handlers.get("session_shutdown")({ reason: "quit" }, ctx);
});

test("input put back keeps what the user typed meanwhile, after it", () => {
	const { seen, input } = start("draft");
	seen.draft = "typed meanwhile";
	assert.deepEqual(input("first"), { action: "handled" });
	assert.equal(seen.draft, "first\ntyped meanwhile");
	// A second input put back goes after the first, in the order they were sent, before the draft.
	assert.deepEqual(input("second"), { action: "handled" });
	assert.equal(seen.draft, "first\nsecond\ntyped meanwhile");
	// Once the user edited what was put back, a later input goes before all of it.
	seen.draft = "first\nsecond!";
	assert.deepEqual(input("third"), { action: "handled" });
	assert.equal(seen.draft, "third\nfirst\nsecond!");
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
		assert.match(seen.notices[0][0], new RegExp(`^Session held is open in a Pi started without pd \\(PID ${holder.pid}\\)\\. Quit it there, then open it here\\.$`));
		assert.equal(seen.notices[0][1], "error");
	} finally { await killAndWait(holder); }
});

test("a Session a pd host holds says to attach it", async () => {
	const { default: net } = await import("node:net");
	const { mkdirSync } = await import("node:fs");
	const { frame, FRAME } = await import("../src/host/frames.mjs");
	// Under a file name other than its ID, which `pd attach` does not take.
	const { handlers, ctx, seen, file } = start("hosted-s", "renamed");
	const holder = await spawnLockHolder(statePaths().locks, file, "hosted-s");
	// A host that says it holds the Session, as a pd host answers its status.
	mkdirSync(statePaths().runtime, { recursive: true });
	const socket = join(statePaths().runtime, `h-${holder.pid}.sock`);
	const host = net.createServer((c) => c.on("data", () => c.end(frame(FRAME.status, { pid: holder.pid, session: { id: "hosted-s" } }))));
	await new Promise((resolve) => host.listen(socket, resolve));
	try {
		await handlers.get("session_start")({ reason: "startup" }, ctx);
		assert.deepEqual(seen.notices.at(-1), [`Session hosted-s is open in another Pi (PID ${holder.pid}). Run \`pd attach hosted-s\` to use it.`, "error"]);
	} finally { host.close(); rmSync(socket, { force: true }); await killAndWait(holder); }
});

test("a Session another Pi holds is named by who holds it, pd's host or a Pi started without pd", async () => {
	const { SessionOccupiedError } = await import("../src/roots/locks.mjs");
	assert.equal(new SessionOccupiedError("id:abc", { pid: 42 }, true).message, "Session abc is open in another Pi (PID 42). Run `pd attach abc` to use it.");
	assert.equal(new SessionOccupiedError("id:abc").message, "Session abc is open in a Pi started without pd. Quit it there, then open it here.");
});

test("tool calls and ! commands while the Session starts or switches are refused with the notices", async () => {
	const { handlers, ctx } = start("tools");
	assert.deepEqual(handlers.get("tool_call")({}, ctx), { block: true, reason: "The Session is still starting. Try again shortly.", terminate: true });
	assert.equal(handlers.get("user_bash")({}, ctx).result.output, "The Session is still starting. Try again shortly.");
	await handlers.get("session_start")({ reason: "startup" }, ctx);
	handlers.get("session_before_switch")({ reason: "resume", targetSessionFile: session("tools-target") }, ctx);
	assert.equal(handlers.get("tool_call")({}, ctx).reason, "Wait for the Session switch to finish.");
	assert.equal(handlers.get("user_bash")({}, ctx).result.output, "Wait for the Session switch to finish.");
	await handlers.get("session_shutdown")({ reason: "quit" }, ctx);
});

test("a resume that cannot hand over says to quit and attach, and one cancelled is info", async () => {
	const { handlers, ctx, seen } = start("resume-from");
	await handlers.get("session_start")({ reason: "startup" }, ctx);
	const target = session("resume-to");
	handlers.get("session_before_switch")({ reason: "resume", targetSessionFile: target }, ctx);
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.deepEqual(seen.notices.at(-1), ["Failed to resume the Session. Run /quit, then `pd attach resume-to` to open it.", "error"]);
	await handlers.get("session_shutdown")({ reason: "quit" }, ctx);
	const cancelled = start("resume-c");
	await cancelled.handlers.get("session_start")({ reason: "startup" }, cancelled.ctx);
	globalThis[Symbol.for("pi-agents.switch-session")].byManager.set(cancelled.ctx.sessionManager, async () => ({ cancelled: true }));
	cancelled.handlers.get("session_before_switch")({ reason: "resume", targetSessionFile: session("resume-c-to") }, cancelled.ctx);
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.deepEqual(cancelled.seen.notices.at(-1), ["Resume cancelled", "info"]);
	await cancelled.handlers.get("session_shutdown")({ reason: "quit" }, cancelled.ctx);
});

test("input that did not come from the editor is not put back there", () => {
	const { seen, input } = start("from-extension");
	assert.deepEqual(input("queued", "extension"), { action: "handled" });
	assert.deepEqual(seen.editor, []);
	assert.deepEqual(seen.notices, [["The Session is still starting. Try again shortly.", "info"]]);
});

test("without the Session's ID, a Session held elsewhere keeps the sentence for a Pi started without pd", async () => {
	const { SessionOccupiedError } = await import("../src/roots/locks.mjs");
	const { occupiedBy } = await import("../src/host/client.mjs");
	const e = new SessionOccupiedError("file:/x/locked.jsonl", { pid: 7 });
	assert.equal(await occupiedBy(statePaths(), e, undefined), e);
});
