import { existsSync, writeFileSync } from "node:fs";

/** With `AGENTS_TEST_RELEASE`, a Session's shutdown writes `<release>-stopping` and waits while `<release>-hold-shutdown` exists. */
export default function (pi) {
	pi.on("session_shutdown", async () => {
		const release = process.env.AGENTS_TEST_RELEASE;
		if (!release || !existsSync(`${release}-hold-shutdown`)) return;
		writeFileSync(`${release}-stopping`, "");
		while (existsSync(`${release}-hold-shutdown`)) await new Promise((resolve) => setTimeout(resolve, 20));
	});
}
