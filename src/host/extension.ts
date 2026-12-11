import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import net from "node:net";
import { treeMetadata } from "../agents/registry.ts";
import { setDialogHost } from "../roots/rpc-patches.ts";
import { FRAME, frame, json, readFrames } from "./frames.mjs";

const hostSocket = process.env.PI_AGENTS_HOST && process.env.PI_AGENTS_HOST_PID === String(process.ppid) ? process.env.PI_AGENTS_HOST : undefined;
export interface Host { socket: string; attached(): boolean; onChange(listener: () => void): () => void; }

export function hostExtension(pi: ExtensionAPI, { treeIdle, rpcClients }: { treeIdle: () => boolean; rpcClients: () => number }): Host | undefined {
	if (!hostSocket) return;
	const listeners: Array<() => void> = [];
	let ctx: ExtensionContext | undefined, attached = process.env.PI_AGENTS_HOST_ATTACHED !== "0", idleSince: number | undefined;
	let socket: net.Socket | undefined, timer: ReturnType<typeof setInterval> | undefined;
	const send = (msg: object) => { socket?.write(frame(FRAME.control, msg as never)); };
	const report = () => ctx && send({ type: "session", session: { id: ctx.sessionManager.getSessionId(), name: pi.getSessionName(), file: ctx.sessionManager.getSessionFile(), cwd: ctx.cwd } });
	const resume = () => process.kill(process.pid, "SIGCONT");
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
		if (!timer) {
			process.on("SIGTSTP", resume);
			timer = setInterval(() => {
				const query = { busy: false };
				if (!ctx || attached || !ctx.isIdle() || ctx.hasPendingMessages() || !treeIdle() || rpcClients() > 0 || (pi.events.emit("session:busy", query), query.busy)) {
					idleSince = undefined; return;
				}
				if (Date.now() - (idleSince ??= Date.now()) >= 10 * 60_000) ctx.shutdown();
			}, 1000);
			timer.unref();
		}
		report();
	});
	pi.on("session_info_changed", report);
	pi.on("session_shutdown", () => {
		ctx = idleSince = undefined;
		clearInterval(timer); timer = undefined;
		process.off("SIGTSTP", resume);
		socket?.destroy(); socket = undefined;
	});
	pi.registerCommand("detach", { description: "Detach this terminal; Pi keeps running", handler: async () => send({ type: "detach" }) });
	return host;
}
