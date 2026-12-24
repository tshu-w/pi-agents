// `list`'s model label: the provider by its name, pi-agents' `provider/model:level`.
import assert from "node:assert/strict";
import { it } from "node:test";
import { modelLabel } from "../view.ts";

const models = {
	getProvider: (id: string) => (id === "thing-1" ? { name: "Anthropic" } : undefined),
	getModel: (_provider: string, id: string) => (id === "opus" ? { reasoning: true } : { reasoning: false }),
} as never;

it("names the provider as people know it, with the level for a reasoning model", () => {
	assert.equal(modelLabel(models, { provider: "thing-1", modelId: "opus" }, "high"), "Anthropic/opus:high");
	assert.equal(modelLabel(models, { provider: "thing-1", modelId: "haiku" }, "high"), "Anthropic/haiku");
	assert.equal(modelLabel(models, { provider: "thing-2", modelId: "x" }, undefined), "thing-2/x");
});

it("takes a model's provider by its id or by the name list shows", async () => {
	const { modelRef } = await import("../agent-tool.ts");
	const catalog = {
		getProviders: () => [{ id: "thing-1", name: "Anthropic" }],
		getModel: (provider: string, id: string) => (provider === "thing-1" && id === "opus" ? {} : undefined),
	} as never;
	assert.deepEqual(modelRef(catalog, "Anthropic/opus"), { provider: "thing-1", modelId: "opus" });
	assert.deepEqual(modelRef(catalog, "thing-1/opus"), { provider: "thing-1", modelId: "opus" });
	assert.equal(modelRef(catalog, "Anthropic/haiku"), undefined);
	assert.equal(modelRef(catalog, "opus"), undefined);
});

it("names the ids to choose from when several providers share the name", async () => {
	const { modelRef } = await import("../agent-tool.ts");
	const catalog = {
		getProviders: () => [
			{ id: "t1", name: "Anthropic" },
			{ id: "t2", name: "Anthropic" },
		],
		getModel: (provider: string) => (provider.startsWith("t") ? {} : undefined),
	} as never;
	assert.throws(
		() => modelRef(catalog, "Anthropic/opus"),
		/^Error: Several providers named "Anthropic" have opus\. Name the provider by its id: t1\/opus or t2\/opus\.$/,
	);
});

it("a disowned Agent's model: the one given, else the caller's; its level the one given, else the caller's", async () => {
	const { disownedModel } = await import("../agent-tool.ts");
	const api = (model: { provider: string; modelId: string } | undefined) =>
		({
			agent: async () => ({ model, thinkingLevel: "high" }),
			models: {
				getProviders: () => [{ id: "p2", name: "P2" }],
				getModel: (provider: string, id: string) => (provider === "p2" && id === "m2" ? {} : undefined),
			},
		}) as never;
	const caller = { provider: "p1", modelId: "m1" };
	assert.deepEqual(await disownedModel(api(caller), { action: "spawn" }, {} as never), {
		provider: "p1",
		model: "m1",
		thinking: "high",
	});
	assert.deepEqual(
		await disownedModel(api(caller), { action: "spawn", model: "p2/m2", thinkingLevel: "low" }, {} as never),
		{
			provider: "p2",
			model: "m2",
			thinking: "low",
		},
	);
	await assert.rejects(
		disownedModel(api(undefined), { action: "spawn" }, {} as never),
		/Cannot spawn an Agent without a model\./,
	);
});

it("short ids and prefixes count the caller's own session: sessions made close together share 8 characters", async () => {
	const { shortId } = await import("../state.ts");
	const { resolve } = await import("../view.ts");
	const caller = "01a2a797-1111-7000-8000-000000000001";
	const other = "01a2a797-2222-7000-8000-000000000002";
	const ids = [other, caller];
	assert.equal(shortId(other, ids), "01a2a797-2");
	const entries = [
		{ id: other, name: "echo3", conversationId: "", state: "idle" as const, cwd: "", root: true as const },
	];
	assert.equal(resolve(entries, "01a2a797-2", [caller]).id, other);
	assert.throws(() => resolve(entries, "01a2a797", [caller]), /matches several Agents[\s\S]*\(the caller\)/);
});

it("a root Agent's model: by the caller's catalog, else the provider's name from the server without a level", async () => {
	const { rootModelLabel } = await import("../agent-tool.ts");
	const models = {
		getProvider: (id: string) => (id === "p1" ? { name: "Anthropic" } : undefined),
		getModel: (provider: string) => (provider === "p1" ? { reasoning: true } : undefined),
	} as never;
	assert.equal(
		rootModelLabel(models, { provider: "p1", model: "opus", thinking: "high" }, "X"),
		"Anthropic/opus:high",
	);
	assert.equal(rootModelLabel(models, { provider: "p9", model: "m", thinking: "high" }, "Theirs"), "Theirs/m");
	assert.equal(rootModelLabel(models, { provider: "p9", model: "m", thinking: "high" }, undefined), "p9/m");
});

it("Roam's senders section points an Agent at agent's send; another text is kept as it is", async () => {
	const { sendersFor } = await import("../text.ts");
	const roam =
		"Each input starts with a <sender> block. As a subagent, your final answer is your report to the main agent: put " +
		"the result there; `pi__subagents__tools__send` is for questions and notes while you work, never the result.";
	assert.equal(
		sendersFor(roam),
		"Each input starts with a <sender> block. As a subagent, your final answer is your report to the main agent: put " +
			"the result there; `agent` with `send` is for questions and notes while you work, never the result.",
	);
	assert.equal(sendersFor("Something else."), "Something else.");
});
