// The slots of an Agent tree with waits (pi-agents' TreeScheduler suspend and resume, pd's takeSlot): a pure state.
import assert from "node:assert/strict";
import { it } from "node:test";
import type { InputRecord, State, WaitRecord } from "../state.ts";
import { slotFree, slotHolders, takeSlotBack } from "../tasks.ts";

const input = (agentId: string, state: InputRecord["state"], ownerId = "root"): InputRecord => ({
	agentId,
	ownerId,
	rootId: "root",
	conversationId: `c-${agentId}`,
	state,
	createdAt: 0,
});
const wait = (agent: string, targets: string[], more: Partial<WaitRecord> = {}): WaitRecord => ({
	conversationId: `c-${agent}`,
	ownerId: agent,
	rootId: "root",
	targets,
	key: "w0",
	suspended: true,
	...more,
});
const at = (inputs: Record<string, InputRecord>, waits: Record<string, WaitRecord> = {}): State => ({
	agents: {},
	inputs,
	parks: {},
	waits,
});

it("an Agent in a wait holds no slot: a queued input takes it", () => {
	const state = at(
		{ 1: input("a", "running"), 2: input("b", "queued"), 3: input("c", "running", "a") },
		{
			9: wait("a", ["c"]),
		},
	);
	assert.deepEqual([...slotHolders(state, "root")], ["c"]);
	assert.equal(slotFree(state, input("b", "queued"), 2), true);
	assert.equal(slotFree(state, input("b", "queued"), 1), false);
});

it("an Agent back from its wait goes before queued inputs, and waits for a slot when none is free", () => {
	// c's input to a ended: a is about to come back, so b's queued input waits.
	const state = at(
		{ 1: input("a", "running"), 2: input("b", "queued"), 4: input("d", "running") },
		{
			9: wait("a", ["c"]),
		},
	);
	assert.equal(slotFree(state, input("b", "queued"), 2), false);
	const full = at(
		{ 1: input("a", "running"), 4: input("d", "running"), 5: input("e", "running") },
		{
			9: wait("a", ["c"]),
		},
	);
	assert.deepEqual(takeSlotBack(full, "9", 2, "w1"), { resume: "w1", shared: [] });
	assert.equal(full.waits![9]!.resume, "w1");
	const free = at({ 1: input("a", "running") }, { 9: wait("a", ["c"]) });
	assert.deepEqual(takeSlotBack(free, "9", 2, "w1"), { shared: [] });
	assert.equal(free.waits![9], undefined);
});

it("of an Agent's waits, the last to end takes the slot back, and those waiting for it share it", () => {
	// Two waits of a: one already waits for its slot back (w3), the other still waits for its Agent.
	const state = at(
		{ 1: input("a", "running") },
		{
			8: wait("a", ["c"], { resume: "w3" }),
			9: wait("a", ["d"]),
		},
	);
	// 8 ending while 9 still holds the slot away needs none: it just goes.
	const early = at({ 1: input("a", "running") }, { 8: wait("a", ["c"]), 9: wait("a", ["d"]) });
	assert.deepEqual(takeSlotBack(early, "8", 2, "w1"), { shared: [] });
	assert.deepEqual(Object.keys(early.waits!), ["9"]);
	// 9 ending last takes the free slot, and wakes 8 to go on with it.
	const back = takeSlotBack(state, "9", 2, "w1");
	assert.equal(back.resume, undefined);
	assert.deepEqual(
		back.shared.map(([task, , key]) => [task, key]),
		[["8", "w3"]],
	);
	assert.deepEqual(state.waits, {});
});

it("a root's wait takes no slot and gives none back", () => {
	const state = at({ 1: input("a", "running") }, { 9: wait("root", ["a"], { suspended: undefined }) });
	assert.deepEqual(takeSlotBack(state, "9", 1, "w1"), { shared: [] });
	assert.equal(state.waits![9], undefined);
});
