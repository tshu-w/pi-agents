import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { treeMetadata } from "./agents/registry.ts";
import { canonicalPath, type CanonicalPath } from "./roots/locks.mjs";
import { readMains } from "./roots/mains.mjs";
import { statePaths } from "./roots/paths.mjs";

export const MAIN_FLAG = "main";
const instructions = readFileSync(new URL("./main-agent.md", import.meta.url), "utf8").trim();

/**
 * A main Agent is a Session an entry of `main.json` names: `pd main --name <entry>` starts one with `--main=<entry>`,
 * and `/new` in it starts the next for the same entry. It gets the main Agent's instructions.
 */
const samePath = (a: CanonicalPath, b: CanonicalPath) => a === b;

export function registerMainAgent(pi: ExtensionAPI): void {
	pi.registerFlag(MAIN_FLAG, { type: "string", description: "Start the main Agent of this entry (used by pd main)" });
	let main = false;
	pi.on("session_start", (event, ctx) => {
		main = false;
		if (treeMetadata(ctx)) return;
		// Absolute, as `pd main` compares it from other directories; a session directory may be relative.
		const current = ctx.sessionManager.getSessionFile();
		const file = current && path.resolve(current);
		const mains = readMains(statePaths().mainSession);
		const flag = pi.getFlag(MAIN_FLAG);
		const previous = event.reason === "new" && event.previousSessionFile !== undefined && Object.keys(mains).length > 0
			? canonicalPath(path.resolve(event.previousSessionFile))
			: undefined;
		const names = event.reason === "startup" && typeof flag === "string"
			? [flag]
			: Object.keys(mains).filter((name) => previous !== undefined && samePath(canonicalPath(mains[name]), previous));
		if (file && names.length > 0) {
			for (const name of names) mains[name] = file;
			const record = statePaths().mainSession;
			mkdirSync(path.dirname(record), { recursive: true, mode: 0o700 });
			const temporary = `${record}.${process.pid}`;
			writeFileSync(temporary, JSON.stringify(mains), { mode: 0o600 });
			renameSync(temporary, record);
		}
		const entries = Object.values(mains);
		if (file !== undefined && entries.length > 0) {
			const canonicalFile = canonicalPath(file);
			main = entries.some((entry) => samePath(canonicalPath(entry), canonicalFile));
		}
	});
	pi.on("before_agent_start", (event) => {
		if (main) event.systemPromptOptions.sections.main_agent = instructions;
	});
}
