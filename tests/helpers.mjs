import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { request } from "../src/roots/transport.mjs";

export const moduleUrl = (relative) => new URL(relative, import.meta.url).href;
export const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
export const sessionHeader = (id, cwd = "/tmp") =>
	`${JSON.stringify({ type: "session", version: 3, id, cwd, timestamp: new Date().toISOString() })}\n`;
export const readJsonl = (file) =>
	readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));

export function isolatedAgentDir(prefix = "pi-agents-home-") {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	process.env.PI_CODING_AGENT_DIR = dir;
	process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

export async function tempDir(t, prefix) {
	const dir = await mkdtemp(prefix);
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

export async function runNode(args, options = {}) {
	const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"], ...options });
	let output = "";
	child.stdout.on("data", (chunk) => { output += chunk; });
	child.stderr.on("data", (chunk) => { output += chunk; });
	const [code, signal] = await once(child, "exit");
	return { code, signal, output };
}

export async function spawnLockHolder(lockDir, sessionFile, sessionId, options = {}) {
	const locksModule = moduleUrl("../src/roots/locks.mjs");
	const child = spawn(process.execPath, ["--input-type=module", "-e",
		`const { reserve } = await import(${JSON.stringify(locksModule)}); reserve(${JSON.stringify(lockDir)}, ${JSON.stringify(sessionFile)}, ${JSON.stringify(sessionId)}); console.log("held"); setInterval(() => {}, 1000);`,
	], { stdio: ["ignore", "pipe", "inherit"], ...options });
	await new Promise((resolve) => child.stdout.once("data", resolve));
	return child;
}

export async function killAndWait(child, signal = "SIGKILL") {
	child.kill(signal);
	await once(child, "exit");
}

export async function sessionStatus(socketPath) {
	try { return await request(socketPath, { action: "status" }, { timeoutMs: 1000 }); }
	catch (error) { if (!["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error; }
}
