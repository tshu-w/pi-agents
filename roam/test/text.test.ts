// The model-facing texts of `roam/text.ts` that need no Roam server.
import assert from "node:assert/strict";
import { it } from "node:test";
import { description } from "../text.ts";

it("states the limits in the description as plain numbers", () => {
	assert.match(description(7, 16), / share 7 execution slots and a limit of 16 inputs /);
});
