import { getPackageDir, VERSION, type AgentEndEvent, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { treeMetadata } from "../agents/registry.ts";
import { atomicWriteSync, readJsonSync, statePaths } from "../roots/paths.mjs";
import { agentSession, setDialogHost } from "../roots/rpc-patches.ts";
import { codeChanges, trackCode } from "./code.mjs";
import { FRAME, frame, json, readFrames } from "./frames.mjs";

const hostSocket = process.env.PI_AGENTS_HOST && process.env.PI_AGENTS_HOST_PID === String(process.ppid) ? process.env.PI_AGENTS_HOST : undefined;
export interface Host { socket: string; attached(): boolean; onChange(listener: () => void): () => void; }
/** How a Session hands over to updated code: `next` tells the other Pi, once this one is out of date (see `nextPi`). */
export interface HandOver { next(): { version?: string } | undefined; busy(): boolean; begin(reply: string): void; end(): void; }
type Change = { name: string; from: string; to: string };

// How long a Session out of date stays idle before it switches: its first turn after may read its whole context again,
// which a provider's prompt cache, idle as long, keeps no longer anyway; it also takes in several updates at once.
const SWITCH_IDLE_MS = 5 * 60_000;
const REPLY = "The Session is restarting on updated code; send it again.";
const names = (list: string[]) => list.length < 3 ? list.join(" and ") : `${list.slice(0, -1).join(", ")}, and ${list.at(-1)}`;
// Pi itself warns in these words once it finds its install changed (from Pi 1.12, with `detectInstallChange`).
const piWords = (() => { try { return readFileSync(join(getPackageDir(), "dist/config.js"), "utf8").includes("export function detectInstallChange"); } catch { return false; } })();
function piNotice(version: string | undefined, id: string): string {
	const cause = piWords
		? version ? `Pi was updated to ${version} while this session was running (${VERSION})` : "The Pi installation this session runs from was removed or replaced"
		: version ? `Pi ${version} is installed; this session runs ${VERSION}` : `The Pi this session runs (${VERSION}) was removed or replaced`;
	return `${cause}. Quit and reopen it with \`pd attach ${id}\` to switch.`;
}
const codeNotice = (changes: Change[], id: string) => {
	const list = [...new Set(changes.map(c => c.name))];
	const many = list.length > 1;
	return `${names(list)} ${many ? "were" : "was"} updated while this session was running. Quit and reopen it with \`pd attach ${id}\` to load the ${many ? "updates" : "update"}.`;
};

export function hostExtension(pi: ExtensionAPI, { treeIdle, rpcClients, handOver }: { treeIdle: () => boolean; rpcClients: () => number; handOver: HandOver }): Host | undefined {
	if (!hostSocket) return;
	const listeners: Array<() => void> = [], paths = statePaths();
	const switchFile = (id: string) => join(paths.state, "switches", `${id}.json`);
	let ctx: ExtensionContext | undefined, attached = process.env.PI_AGENTS_HOST_ATTACHED !== "0", idleSince: number | undefined;
	let staleSince: number | undefined, turnEnded = 0, piNoticed = false, codeNoticed = false, switching: { staleSince: number; reason: string } | undefined;
	// A switch that reopened this Session, logged once its first turn ends, or as it stops before one.
	let reopened: { reason: string; staleMs: number; interrupted: number; reopenMs: number } | undefined;
	let socket: net.Socket | undefined, timer: ReturnType<typeof setInterval> | undefined;
	const send = (msg: object) => { socket?.write(frame(FRAME.control, msg as never)); };
	const report = () => ctx && send({ type: "session", session: { id: ctx.sessionManager.getSessionId(), name: pi.getSessionName(), file: ctx.sessionManager.getSessionFile(), cwd: ctx.cwd } });
	const resume = () => process.kill(process.pid, "SIGCONT");
	const record = (id: string, staleMs: number, interrupted: number) => {
		try { atomicWriteSync(switchFile(id), JSON.stringify({ reason: switching!.reason, staleMs, interrupted, exitedAt: Date.now() })); } catch {}
	};
	const busyQuery = () => { const query = { busy: false, awaitedJobs: [] as string[] }; pi.events.emit("session:busy", query); return query; };
	// Out of date, a Session no longer waits for its RPC clients, which reopen it on the updated code, but for any command
	// or message still on its way in.
	const blocked = (current: ExtensionContext, stale: boolean) => !current.isIdle() || current.hasPendingMessages() || !treeIdle()
		|| (stale ? handOver.busy() : rpcClients() > 0) || busyQuery().busy;
	const log = (cache?: { read: number; write: number }) => {
		if (!reopened) return;
		const r = reopened;
		reopened = undefined;
		try {
			appendFileSync(paths.hostLog, `[pi-agents] switch reason="${r.reason}" stale_to_exit_ms=${r.staleMs} interrupted_commands=${r.interrupted} exit_to_reopen_ms=${r.reopenMs}`
				+ `${cache ? ` first_turn_cache_read=${cache.read} first_turn_cache_write=${cache.write}` : ""}\n`);
		} catch {}
	};
	const host: Host = {
		socket: hostSocket,
		attached: () => attached,
		onChange: fn => { listeners.push(fn); return () => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); }; },
	};

	pi.on("session_start", (_e, current) => {
		if (treeMetadata(current)) return;
		ctx = current;
		if (!socket) {
			socket = net.connect(hostSocket);
			socket.on("error", () => {});
			socket.unref();
			readFrames(socket, (type: number, body: Buffer) => {
				if (type !== FRAME.control) return;
				const msg = json(body);
				if (msg.type === "attached" && msg.attached !== attached) { attached = msg.attached; for (const fn of [...listeners]) fn(); }
			});
		}
		setDialogHost(host);
		const runner = (agentSession(current.sessionManager) as { extensionRunner?: { extensions?: { path: string }[] } } | undefined)?.extensionRunner;
		trackCode([fileURLToPath(import.meta.url), ...(runner?.extensions ?? []).map(e => e.path)]);
		if (!timer) {
			process.on("SIGTSTP", resume);
			timer = setInterval(() => {
				if (!ctx || switching) return;
				const file = ctx.sessionManager.getSessionFile();
				// A Session not yet saved would reopen as another.
				const saved = Boolean(file && existsSync(file)), next = saved ? handOver.next() : undefined;
				// Its Node removed, as by an upgrade, Pi may fail to load code it has not loaded yet.
				const changes: Change[] = saved ? codeChanges() : [], nodeGone = saved && !existsSync(process.execPath);
				const stale = next !== undefined || changes.length > 0 || nodeGone;
				if (!stale) staleSince = undefined; else staleSince ??= Date.now();
				if (attached && next && !piNoticed) { piNoticed = true; ctx.ui.notify(piNotice(next.version, ctx.sessionManager.getSessionId()), "warning"); }
				if (attached && changes.length && !codeNoticed) { codeNoticed = true; ctx.ui.notify(codeNotice(changes, ctx.sessionManager.getSessionId()), "warning"); }
				if (attached || blocked(ctx, stale)) { idleSince = undefined; return; }
				idleSince ??= Date.now();
				// A turn may start and end between two checks.
				if (Date.now() - (stale ? Math.max(idleSince, turnEnded) : idleSince) < (stale ? SWITCH_IDLE_MS : 10 * 60_000)) return;
				if (stale) {
					// What arrived before now is under way and calls this off; what arrives after waits for the updated code.
					handOver.begin(REPLY);
					if (blocked(ctx, true)) { handOver.end(); idleSince = undefined; return; }
					const reason = [...(next ? [`pi ${VERSION}→${next.version ?? "?"}`] : []), ...changes.map(c => `plugin ${c.name} ${c.from}→${c.to}`), ...(nodeGone ? [`node ${process.execPath} gone`] : [])].join(", ");
					switching = { staleSince: staleSince!, reason };
					// Kept also if the process is killed below; the exit completes it.
					record(ctx.sessionManager.getSessionId(), Date.now() - switching.staleSince, 0);
					// As pi-agents' own cleanup does from its start, in case another extension's before it never ends.
					setTimeout(() => { console.error("[pi-agents] Cleanup did not finish within 30s; killing the process."); process.kill(process.pid, "SIGKILL"); }, 30_000).unref();
				}
				ctx.shutdown();
			}, 1000);
			timer.unref();
		}
		try {
			const file = switchFile(current.sessionManager.getSessionId()), last = readJsonSync(file, undefined, true);
			if (last) {
				rmSync(file, { force: true });
				reopened = { reason: last.reason, staleMs: last.staleMs, interrupted: last.interrupted, reopenMs: Date.now() - last.exitedAt };
			}
		} catch {}
		report();
	});
	pi.on("agent_end", (event: AgentEndEvent) => {
		turnEnded = Date.now();
		if (!reopened) return;
		const cache = { read: 0, write: 0 };
		for (const m of event.messages) if (m.role === "assistant") { cache.read += m.usage?.cacheRead ?? 0; cache.write += m.usage?.cacheWrite ?? 0; }
		log(cache);
	});
	pi.on("session_info_changed", report);
	pi.on("session_shutdown", () => {
		log();
		if (switching && ctx) {
			// Background commands still running, as extensions answer `session:busy`: one at least while busy, else the
			// awaited ones they list.
			const query = busyQuery();
			record(ctx.sessionManager.getSessionId(), Date.now() - switching.staleSince, query.busy ? Math.max(1, query.awaitedJobs.length) : 0);
		}
		ctx = idleSince = staleSince = switching = undefined;
		clearInterval(timer); timer = undefined;
		process.off("SIGTSTP", resume);
		socket?.destroy(); socket = undefined;
	});
	pi.registerCommand("detach", { description: "Detach this terminal; Pi keeps running", handler: async () => send({ type: "detach" }) });
	return host;
}
