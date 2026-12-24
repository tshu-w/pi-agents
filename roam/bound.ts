// Output cut at Pi's limits (pd's `boundOutput`): the first lines, and when cut a notice naming a file in a temporary
// directory of the conversation's environment that holds all of it; without an environment, the notice alone.

import type { Context } from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv, ToolDiagnostic } from "@earendil-works/pi-roam/v1/worker";
import { truncateHead, truncationNotice } from "./truncate.ts";

/** `NOTICE_LIMITS` of pd: Pi's limits with room for the notices, so Durable does not cut a list again. */
export const NOTICE_LIMITS = { maxBytes: 50 * 1024 + 1024, maxLines: 2000 + 10 };

/** "N more results. Use offset=M to continue." (pd's `continuation`). */
export const continuation = (remaining: number, next: number, what = "more results"): ToolDiagnostic => ({
	severity: "info",
	message: `${remaining} ${what}. Use offset=${next} to continue.`,
});

export async function bound(
	text: string,
	prefix: string,
	env: ExecutionEnv | undefined,
	context: Context,
): Promise<{ text: string; note?: string; diagnostic?: ToolDiagnostic; fullOutputPath?: string }> {
	const truncation = truncateHead(text);
	if (!truncation.truncated) return { text };
	const fullOutputPath = env === undefined ? undefined : await written(env, prefix, text, context);
	const note = truncationNotice(text, truncation, fullOutputPath);
	const diagnostic: ToolDiagnostic = {
		severity: truncation.firstLineExceedsLimit ? "warn" : "info",
		code: "truncated",
		message: note,
	};
	return { text: truncation.content, note, diagnostic, ...(fullOutputPath === undefined ? {} : { fullOutputPath }) };
}

/** `text` in a new file of a temporary directory of `env`; none where the environment refuses it. */
export async function written(
	env: ExecutionEnv,
	prefix: string,
	text: string,
	context: Context,
): Promise<string | undefined> {
	const dir = await env.createTempDir(`${prefix}-`, context);
	if (!dir.ok) return undefined;
	const path = `${dir.value}/output.txt`;
	return (await env.writeFile(path, text, context)).ok ? path : undefined;
}
