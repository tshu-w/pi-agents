// The model-facing texts of `roam/text.ts` that need no Roam server.
import assert from "node:assert/strict";
import { it } from "node:test";
import { description, GUIDELINES, PARAMS, REPLY_NOTE, ROOT_WRITE, rootFirstFailed } from "../text.ts";

it("states the limits in the description as plain numbers", () => {
	assert.match(description(7, 16), / share 7 execution slots and a limit of 16 inputs /);
});

it("puts the values the model types in backticks", () => {
	assert.match(PARAMS.context, /\(default: fresh\)\. `fresh` starts without the caller's conversation; `fork` snapshots it\.$/);
	assert.match(PARAMS.thinkingLevel, /: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max` \(default/);
	assert.match(
		PARAMS.deliverAs,
		/\(default: followUp\)\. `followUp`, for a new task: .* `steer`, to correct .* `write`, for notes it need not act on: like `steer`, but/,
	);
	assert.match(PARAMS.state, /: `running` \(processing an input\), `waiting` \(.*\), `queued` \(.*\), or `idle` \(nothing pending\)\.$/);
	assert.match(GUIDELINES, /^- Keep each `agent` `spawn` message self-contained; /m);
	assert.equal(ROOT_WRITE, "A write cannot reach a root Agent without waking it. Use `followUp` or `steer`.");
	assert.equal(REPLY_NOTE, "The sender does not see your answer; use `send` to reply.");
	assert.match(rootFirstFailed("a (1)", "1", "refused", "No."), / Send it with `send` to 1\.$/);
	assert.match(rootFirstFailed("a (1)", "1", "unknown", "No."), / its absence from `read` does not show it was lost\.$/);
});
