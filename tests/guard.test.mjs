import "./isolated.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { installGuard, releaseSession } from "../src/roots/guard.mjs";
import { sessionHeader } from "./helpers.mjs";
import { pi } from "./pi.mjs";

const { AgentSession, AgentSessionRuntime, parseSessionEntries, SessionManager } = pi;

const dir = mkdtempSync("/tmp/pa-guard-");
after(() => rmSync(dir, { recursive: true, force: true }));
installGuard({ SessionManager, AgentSession, AgentSessionRuntime, parseSessionEntries, stateDir: join(dir, "locks") });

test("forkFrom creates a session directory that does not exist yet", () => {
	const source = join(dir, "source.jsonl");
	writeFileSync(source, sessionHeader("source", dir));
	const manager = SessionManager.forkFrom(source, dir, join(dir, "missing", "sessions"));
	assert.ok(existsSync(manager.getSessionFile()));
	releaseSession(manager);
});
