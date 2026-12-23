import "./isolated.mjs";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { isolatedAgentDir } from "./helpers.mjs";

const agentDir = isolatedAgentDir();
const { ai, EXTENSION, createSession, closeSession } = await import("./pi.mjs");

// A root's exit is bounded by a kill of its own process; a test process that goes on after closing a root records it.
test("the grace kill armed by closing a root leaves the test process running", async () => {
	const cwd = mkdtempSync(join(agentDir, "cwd-"));
	const session = await createSession({ cwd, route: () => ai.fauxAssistantMessage("ok"), extensions: [EXTENSION] });
	await session.bindExtensions({ mode: "print" });
	const armed = [], setTimeout0 = globalThis.setTimeout;
	// The 30 s timers are captured, never scheduled.
	globalThis.setTimeout = (fn, ms, ...args) => { if (ms !== 30_000) return setTimeout0(fn, ms, ...args); armed.push(fn); return setTimeout0(() => {}, 0); };
	try {
		await closeSession(session);
		assert.equal(armed.length, 1);
		// Only through the recording stub, never for real; it asks again later.
		assert.equal(process.kill, globalThis[Symbol.for("pi-tests.record-self-kill")]);
		armed[0]();
		assert.equal(armed.length, 2);
	} finally { globalThis.setTimeout = setTimeout0; }
	assert.deepEqual(globalThis[Symbol.for("pi-tests.self-kills")], ["SIGKILL"]);
});
