// What a code-mode script gets from `agent` (its output type: the result's details, per action) and what the model
// reads of a direct call (its text, unchanged by the output type). Same fixtures as agents.test.ts; the main
// conversation's call is `codemode` when the case gives code.

import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import { fileURLToPath } from "node:url";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { BACKGROUND_CONTEXT as context, until, withTicks } from "@earendil-works/pi-roam/v1";
import { conversationKey, INPUT_ENTRY, inputAuthor } from "@earendil-works/pi-roam/v1/harness";
import {
	TEST_MODEL_PROVIDER,
	type TestHarness,
	type TestServer,
	testHarness,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import {
	AgentDoc,
	type ConversationId,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	InboxDoc,
	LiveDoc,
} from "@earendil-works/pi-roam/v1/worker";
import { AgentsDoc } from "../state.ts";
import { DEFAULT_LIMITS, GUIDELINES, MAIN_GUIDELINES } from "../text.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const PARKER = fileURLToPath(new URL("../../tests/fixtures/roam-parker/", import.meta.url));

type Message = ReturnType<typeof fauxAssistantMessage>;
/** What entered one request: its messages after the last assistant message, as role and text. */
type Tail = { role: string; text: string }[];
/** A case's answer to an Agent's request, from its tail; none: the default. */
let agentRule: (tail: Tail) => Message | Promise<Message> | undefined = () => undefined;

const textOf = (m: { content: unknown }) =>
	typeof m.content === "string"
		? m.content
		: (m.content as { type: string; text?: string }[])
				.filter((b) => b.type === "text")
				.map((b) => b.text)
				.join("\n");
const say = (text: string) => fauxAssistantMessage([fauxText(text)]);
const call = (name: string, args: object) =>
	fauxAssistantMessage([fauxToolCall(name, args as never)], { stopReason: "toolUse" });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function poll<T>(f: () => Promise<T | undefined | false>, ms = 60_000): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const v = await f();
		if (v) return v;
		if (Date.now() > end) throw new Error("poll timed out");
		await sleep(25);
	}
}

/** Every request's tail, in order. */
const requests: Tail[] = [];
/** The main conversation's pending calls, by the person's text that asks for them. */
const mainCalls = new Map<string, object>();

type Raw = { role: string; content: unknown; sections?: Record<string, string | null> };
/** Every request's messages as sent. */
const raw: Raw[][] = [];
/** A request's sections (its system messages replayed in order) and tools in effect (pi-ai's own replay). */
function effective(messages: Raw[]) {
	const sections = new Map<string, string>();
	for (const m of messages) {
		if (m.role !== "system") continue;
		for (const [key, value] of Object.entries(m.sections ?? {}))
			if (value === null) sections.delete(key);
			else sections.set(key, value);
	}
	return { sections, tools: new Set(getCurrentTools(messages as never).map((tool) => tool.name)) };
}

async function brain(ctx: { messages: Raw[] }): Promise<Message> {
	raw.push(ctx.messages);
	const tail: Tail = [];
	for (let i = ctx.messages.length - 1; i >= 0 && ctx.messages[i]!.role !== "assistant"; i--)
		tail.unshift({ role: ctx.messages[i]!.role, text: textOf(ctx.messages[i]!) });
	requests.push(tail);
	if (tail.some((m) => m.role === "toolResult")) {
		const own = agentRule(tail);
		return own ?? say("done");
	}
	const asked = tail.map((m) => m.text.match(/do:(\d+)/)?.[0]).find(Boolean);
	if (asked && mainCalls.has(asked)) {
		const args = mainCalls.get(asked)!;
		mainCalls.delete(asked);
		if ((args as { code?: string }).code !== undefined) return call("codemode", args);
		if (!Array.isArray(args)) return call("agent", args);
		return fauxAssistantMessage(
			args.map((one) => fauxToolCall("agent", one as never)),
			{ stopReason: "toolUse" },
		);
	}
	if (tail.some((m) => m.text.includes('kind="person"'))) return say("ok");
	return (await agentRule(tail)) ?? say("noted");
}

let t: TestServer;
let h: TestHarness;
let main: ConversationId;
before(async () => {
	t = await testServer({ plugins: [ROOT, PARKER, TEST_MODEL_PROVIDER] }, context);
	h = await testHarness(t, { plugins: [ROOT, PARKER], settings: "agent thing" }, context);
	h.respond(Array.from({ length: 2000 }, () => brain as never));
	main = (await (await h.harness(context)).durable.root(context)).id;
});
after(async () => {
	try {
		await h?.close(context);
	} finally {
		await t?.close(context);
	}
});

const durable = async () => (await h.harness(context)).durable;
let n = 0;
/** The main conversation calls `agent` with `args`; the tool's answer. */
async function act(args: object): Promise<string> {
	const key = `do:${++n}`;
	mainCalls.set(key, args);
	await h.ask(key, context);
	return h.results().at(-1)!.text;
}
/** The main conversation calls `agent` once per `calls` in one reply; the tools' answers, in order. */
async function actAll(calls: object[]): Promise<string[]> {
	const key = `do:${++n}`;
	mainCalls.set(key, calls);
	await h.ask(key, context);
	return h
		.results()
		.slice(-calls.length)
		.map((r) => r.text);
}
/** Each report the conversation `to` took, in order: the Agent's name, outcome and text. */
async function reports(to: ConversationId = main) {
	const conversation = (await (await durable()).conversation(to, context))!;
	const page = await conversation.entries({ order: "ascending" }, 1000, undefined, context);
	return page.items.flatMap((entry) => {
		const author = entry.kind === INPUT_ENTRY ? inputAuthor(entry) : undefined;
		if (author?.kind !== "subagent") return [];
		// The said text: the input's blocks after Roam's sender block.
		const content = (entry.model![0] as { content: { type: string; text?: string }[] }).content;
		return [{ name: author.name, outcome: author.outcome, text: textOf({ content: content.slice(1) }) }];
	});
}
async function reportsOf(name: string, count: number, to?: ConversationId) {
	return poll(async () => {
		const mine = (await reports(to)).filter((r) => r.name === name);
		return mine.length >= count && mine;
	});
}
async function agentNamed(name: string) {
	const state = (await (await durable()).snapshot(AgentsDoc, context))!;
	const [id, agent] = Object.entries(state.agents).find(([, a]) => a.name === name)!;
	return { id, conversation: Number(agent.conversationId) as ConversationId };
}
/** The plugin's inputs in flight to `conversation`. */
async function inputsTo(conversation: ConversationId) {
	const state = (await (await durable()).snapshot(AgentsDoc, context))!;
	return Object.values(state.inputs).filter((input) => input.conversationId === String(conversation));
}
/** Until `count` inputs to `conversation` are in place: admitted (a submission) or waiting at its gate. */
async function placed(conversation: ConversationId, count: number) {
	await poll(async () => {
		const inputs = await inputsTo(conversation);
		return inputs.filter((input) => input.submissionId !== undefined || input.gateKey !== undefined).length >= count;
	});
}
const state = async () => (await (await durable()).snapshot(AgentsDoc, context))!;
/** Until `name`'s first input is in a model call. */
async function allEndedBut(name: string) {
	await poll(async () => requests.some((tail) => said(tail, `T:${name}`)));
}
/** Until every input of the plugin has ended. */
async function allEnded() {
	await poll(async () => Object.keys((await (await durable()).snapshot(AgentsDoc, context))!.inputs).length === 0);
}
/** A hold an Agent's answer waits on until `release`. */
function hold() {
	let release!: () => void;
	const released = new Promise<void>((r) => {
		release = r;
	});
	return {
		release,
		at: async (m: Message) => {
			await released;
			return m;
		},
	};
}
/** Whether an input (never a tool result: a list or read quotes other Agents' inputs) holds `marker`. */
const said = (tail: Tail, marker: string) => tail.some((m) => m.role === "user" && m.text.includes(marker));

/** The main conversation runs `code` in code mode; the script's output as the model got it, parsed as JSON. */
async function script(code: string): Promise<unknown> {
	const key = `do:${++n}`;
	mainCalls.set(key, { code });
	await h.ask(key, context);
	const result = [...h.results()].reverse().find((r) => r.tool === "codemode")!;
	assert.equal(result.isError, false, result.text);
	return JSON.parse(result.text.slice(result.text.indexOf("Output:\n") + "Output:\n".length).split("\n<console_output>")[0]!);
}

it("a direct call's text is the same as before, with no value of a script's in it", { timeout: 90_000 }, async () => {
	agentRule = (tail) => (said(tail, "T:o1") ? say("o1 answer") : undefined);
	assert.match(await act({ action: "spawn", name: "o1", message: "T:o1" }), /^Agent o1 \([0-9]+\) started\.$/);
	await reportsOf("o1", 1);
	assert.match(await act({ action: "send", target: "o1", message: "T:o1:2" }), /^Input accepted by o1 \([0-9]+\)\.$/);
	await allEnded();
	assert.equal(await act({ action: "wait", target: "o1" }), "Nothing to wait for.");
	assert.match(await act({ action: "list", query: "o1" }), /^o1 \([0-9]+\) {2}idle {2}\S+\/faux-1 {2}\S.*\n {2}\d{4}-\d\d-\d\d \d\d:\d\d {2}\S.*$/);
	assert.match(await act({ action: "read", target: "o1", limit: 1 }), /^Agent o1 \([0-9]+\) {2}idle: latest entries \(1\/\d+, offset 0\)\n\n\d+ {2}assistant {2}\d{4}-\d\d-\d\d \d\d:\d\d\n {2}o1 answer<harness>\n\[info\] \d+ older entries\. Use offset=1 to continue\.\n<\/harness>$/);
	assert.match(await act({ action: "interrupt", target: "o1" }), /^Agent o1 \([0-9]+\) has no turn or queued inputs\.$/);
});

it("a script gets each action's details as its value, and waits by the name it spawned", { timeout: 120_000 }, async () => {
	agentRule = (tail) => {
		const m = tail.filter((x) => x.role === "user").map((x) => x.text.match(/T:(o[2-4])\b/)?.[1]).find(Boolean);
		return m ? say(`${m} answer`) : undefined;
	};
	const got = (await script(`
		const spawned = await Promise.all(["o2", "o3"].map((name) => tools.agent({ action: "spawn", name, message: "T:" + name })));
		const waited = await tools.agent({ action: "wait", target: spawned.map((a) => a.name) });
		const sent = await tools.agent({ action: "send", target: spawned[0].name, message: "T:o4" });
		const wrote = await tools.agent({ action: "send", target: [spawned[0].id, spawned[1].id], message: "note", deliverAs: "write" });
		const listed = await tools.agent({ action: "list", query: "o2" });
		const read = await tools.agent({ action: "read", target: spawned[1].id, limit: 1 });
		const one = await tools.agent({ action: "read", target: spawned[1].id, entryId: read.entries[0].entryId });
		const stopped = await tools.agent({ action: "interrupt", target: spawned[1].id });
		return { spawned, waited, sent, wrote, listed: { total: listed.total, names: listed.agents.map((a) => a.name) }, read: { id: read.id, total: typeof read.total }, one: { id: one.id, entryId: one.entryId, lines: typeof one.totalLines }, stopped };
	`)) as Record<string, any>;
	assert.deepEqual(
		got.spawned.map((a: { name: string; queued: boolean }) => [a.name, a.queued]),
		[
			["o2", false],
			["o3", false],
		],
	);
	assert.ok(got.spawned.every((a: { id: string }) => /^[0-9]+$/.test(a.id)));
	assert.deepEqual(got.waited, { pending: [] });
	assert.deepEqual(got.sent, { id: got.spawned[0].id, queued: false });
	assert.deepEqual(got.one, { id: got.spawned[1].id, entryId: got.one.entryId, lines: "number" });
	assert.match(got.one.entryId, /^[0-9]+$/);
	assert.deepEqual(got.wrote, { ids: [got.spawned[0].id, got.spawned[1].id] });
	assert.deepEqual(got.listed, { total: 1, names: ["o2"] });
	assert.deepEqual(got.read, { id: got.spawned[1].id, total: "number" });
	assert.deepEqual(got.stopped, { id: got.spawned[1].id, interrupted: false });
	await allEnded();
});

it("the codemode section declares agent's value, as Roam writes a tool's output type", { timeout: 90_000 }, async () => {
	const codemode = h.sections().get("codemode") ?? "";
	assert.ok(
		codemode.includes(
			"`tools.agent()` to `{ id, name, queued? } | { id, queued? } | { ids } | { pending, timedOut?: true, interrupted?: true } | { total, agents, fullOutputPath? } | { id, total, shown, offset, entries } | { id, entryId } | { id, interrupted }`",
		),
		codemode,
	);
});
