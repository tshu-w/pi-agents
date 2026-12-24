// How a wait ends, in words: shared by the Pi extension (src/) and the Roam plugin (roam/).

export type WaitEnd = "ended" | "timedOut" | "interrupted" | "nothing";

/** `what`: what was awaited, such as Agents; `still`: those still running. */
export const waitText = (end: WaitEnd, what: string, still: string): string =>
	end === "nothing" ? "Nothing to wait for."
	: end === "ended" ? `All awaited ${what} have ended.`
	: `${end === "timedOut" ? "Wait timed out." : "Wait interrupted by a new message."} ${still}`;
