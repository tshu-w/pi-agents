import { setTimeout as delay } from "node:timers/promises";

/** In the first Session that loads it, runs a turn while the Session starts that spawns an Agent and waits for it. */
export default function (pi) {
	pi.on("session_start", async (_event, ctx) => {
		if (globalThis.piAgentsStartupTurn) return;
		globalThis.piAgentsStartupTurn = true;
		const calls = [{ action: "spawn", name: "grandchild", message: "hi" }, { action: "wait", target: "grandchild", timeout: 10 }];
		pi.sendUserMessage(`<agent-message name="hook">\ncalls:${JSON.stringify(calls)}\n</agent-message>`);
		while (!(ctx.isIdle() && ctx.sessionManager.getBranch().at(-1)?.message?.stopReason === "stop")) await delay(10);
	});
}
