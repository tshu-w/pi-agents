// The `agent` tool called from Roam's code mode scripts (`tools.agent`): parallel spawns, a `wait` that parks the
// script, and a person's Stop while it waits. Same fixtures as agents.test.ts: one server and one harness, the faux
// model a dispatcher by what entered a request; the main conversation's call is `codemode` when the case gives code.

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

/** The main conversation runs `code` in code mode; its turn's settled input. */
function script(code: string) {
	const key = `do:${++n}`;
	mainCalls.set(key, { code });
	return h.ask(key, context);
}
/** The text of the newest `codemode` result the model got. */
const lastScript = () => [...h.results()].reverse().find((r) => r.tool === "codemode");
/** The main conversation's running `codemode` call's task, once its slot shows one. */
const scriptTask = () =>
	poll(async () => {
		const live = await (await durable()).snapshot(LiveDoc, main, context);
		return live?.tools?.find((slot) => slot.name === "codemode" && slot.taskId !== undefined)?.taskId;
	});
const statusOf = async (id: string) =>
	(await (await durable()).commit(async (tx) => tx.task(Number(id) as never), context))?.state.status;

it("a script spawns three Agents at once with Promise.all; each reports to the main conversation", {
	timeout: 120_000,
}, async () => {
	const holds = { p1: hold(), p2: hold(), p3: hold() };
	agentRule = (tail) => {
		const m = tail.filter((x) => x.role === "user").map((x) => x.text.match(/T:(p\d)\b/)?.[1]).find(Boolean) as
			| keyof typeof holds
			| undefined;
		return m ? holds[m].at(say(`${m} answer`)) : undefined;
	};
	try {
		await script(
			`return await Promise.all(["p1", "p2", "p3"].map((name) => tools.agent({ action: "spawn", name, message: "T:" + name })));`,
		);
		const result = lastScript()!;
		assert.equal(result.isError, false);
		for (const name of ["p1", "p2", "p3"])
			assert.match(result.text, new RegExp(`Agent ${name} \\([0-9]+\\) started\\.`));
		// All three work at once: each is in a model call before any answers.
		await poll(async () => ["p1", "p2", "p3"].every((name) => requests.some((tail) => said(tail, `T:${name}`))));
	} finally {
		for (const each of Object.values(holds)) each.release();
	}
	for (const name of ["p1", "p2", "p3"]) assert.match((await reportsOf(name, 1))[0]!.text, new RegExp(`^${name} answer`));
	await allEnded();
});

it("a script's wait parks the script until its Agent ended, then returns the wait's result", { timeout: 120_000 }, async () => {
	const h0 = hold();
	agentRule = (tail) => (said(tail, "T:q1") ? h0.at(say("q1 answer")) : undefined);
	const done = script(
		`await tools.agent({ action: "spawn", name: "q1", message: "T:q1" }); return await tools.agent({ action: "wait", target: "q1" });`,
	);
	try {
		await poll(async () => Object.keys((await state()).waits ?? {}).length > 0);
		const [waitTask] = Object.keys((await state()).waits ?? {});
		await poll(async () => (await statusOf(waitTask!)) === "sleeping");
		// The script itself is parked, not holding its VM: its own task waits on the nested call.
		const outer = await scriptTask();
		await poll(async () => (await statusOf(String(outer))) === "waiting");
		h0.release();
		await done;
	} finally {
		h0.release();
	}
	const result = lastScript()!;
	assert.equal(result.isError, false);
	assert.match(result.text, /All awaited Agents have ended\./);
	await allEnded();
	assert.equal(Object.keys((await state()).waits ?? {}).length, 0);
});

it("a Stop while a script waits aborts the script; the wait is gone, the Agent runs on and reports", {
	timeout: 120_000,
}, async () => {
	const h0 = hold();
	agentRule = (tail) => (said(tail, "T:s1") ? h0.at(say("s1 answer")) : undefined);
	const done = script(
		`await tools.agent({ action: "spawn", name: "s1", message: "T:s1" }); return await tools.agent({ action: "wait", target: "s1" });`,
	);
	try {
		await poll(async () => Object.keys((await state()).waits ?? {}).length > 0);
		await poll(async () => requests.some((tail) => said(tail, "T:s1")));
		const outer = await scriptTask();
		await poll(async () => (await statusOf(String(outer))) === "waiting");
		const conversation = (await (await durable()).conversation(main, context))!;
		await conversation.abort(context);
		const settled = await done;
		assert.equal(settled.status, "unanswered");
		assert.equal((settled as { reason?: string }).reason, "aborted");
		// Roam records the aborted script as an error result of its own, in the transcript (no request takes it).
		const page = await conversation.entries({ order: "descending" }, 20, undefined, context);
		const recorded = (
			page.items as unknown as { kind: string; model?: { toolName?: string; isError?: boolean; content: unknown }[] }[]
		)
			.filter((entry) => entry.kind === "pi.tool-result" && entry.model?.[0]?.toolName === "codemode")
			.map((entry) => ({ isError: entry.model![0]!.isError, text: textOf(entry.model![0] as never) }))[0];
		assert.deepEqual(recorded, { isError: true, text: "<harness>\n[error] Tool codemode was aborted\n</harness>" });
		await poll(async () => Object.keys((await state()).waits ?? {}).length === 0 && Object.keys((await state()).parks).length === 0);
		const s1 = await agentNamed("s1");
		assert.ok(Object.values((await state()).inputs).some((input) => input.agentId === s1.id), "s1's input runs on");
		h0.release();
	} finally {
		h0.release();
	}
	assert.match((await reportsOf("s1", 1))[0]!.text, /^s1 answer/);
	await allEnded();
});
