// Like pi-exec: `slow` moves its command to the background past its time limit, so the model awaits its result;
// `serve` starts one there on purpose. Each reports its end as a bash result that starts a run.
export default function (pi) {
	let awaited = 0, running = 0, slowTimer;
	// As pi-exec: the turn that awaited `slow` was stopped, so it ends without a result.
	pi.events.on("session:stop-awaited", ({ ids }) => { if (ids.includes("slow") && slowTimer) { clearTimeout(slowTimer); slowTimer = undefined; running--; awaited--; } });
	pi.events.on("session:busy", (q) => { if (running) q.busy = true; if (awaited) { q.awaited = true; q.awaitedJobs?.push("slow"); } });
	const later = (ms, text, isAwaited, id) => {
		running++; if (isAwaited) awaited++;
		const timer = setTimeout(() => {
			if (isAwaited) slowTimer = undefined;
			running--; if (isAwaited) awaited--;
			pi.sendMessage({ customType: "bash-result", content: text, display: true, details: { id, ...(isAwaited && { awaited: true }) } }, { deliverAs: "steer", triggerTurn: true });
		}, ms);
		if (isAwaited) slowTimer = timer;
	};
	pi.registerTool({ name: "slow", label: "slow", description: "Slow command", parameters: { type: "object", properties: {} },
		async execute() { later(1500, "<bash-result>SLOW-DONE</bash-result>", true, "slow"); return { content: [{ type: "text", text: "Command moved to the background" }] }; } });
	pi.registerTool({ name: "serve", label: "serve", description: "Server", parameters: { type: "object", properties: {} },
		async execute() { later(1500, "<bash-result>SERVER-EXITED</bash-result>", false, "serve"); return { content: [{ type: "text", text: "Command started" }] }; } });
}
