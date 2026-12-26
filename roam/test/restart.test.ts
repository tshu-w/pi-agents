// Restarts of the session's worker in the middle of the plugin's work (docs/roam/roam.md, "Tests"): Durable resumes
// the tasks; the plugin's own recovery runs at the harness's open (`reconcile`, the orphan sweep, `finishInterrupt`).
// Same fixtures as agents.test.ts: one server and one harness, the faux model a dispatcher by what entered a request.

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
import { AgentsDoc, stateIn } from "../state.ts";
import { slotHolders } from "../tasks.ts";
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

/** Task `id`'s status as the session's Durable has it. */
const statusOf = async (id: string) =>
	(await (await durable()).commit(async (tx) => tx.task(Number(id) as never), context))?.state.status;

// First, on a harness that has run no turn yet: no run's end (`onRunEnd`'s reconcile) can do the cleaning.
it("the harness's open forgets inputs and waits whose task is gone, with no run or input to start it", {
	timeout: 120_000,
}, async () => {
	const ghost = "999999";
	const plant = () =>
		durable().then((d) =>
			d.commit(async (tx) => {
				const now = await stateIn(tx);
				now.inputs[ghost] = {
					agentId: "nobody",
					ownerId: String(main),
					rootId: String(main),
					conversationId: "424242",
					state: "running",
					createdAt: 0,
				};
				now.waits = {
					...(now.waits ?? {}),
					[ghost]: { conversationId: "424242", ownerId: "x", rootId: String(main), targets: [], key: "w0", suspended: true },
				};
				now.parks[ghost] = "424242";
			}, context),
		);
	// The current worker's own open may still be under way (its reconcile would clean them): planted again until they
	// stay 3 s, so the next worker's open most likely cleans them (no signal says the current open is over).
	for (let kept = false; !kept; ) {
		await plant();
		await sleep(3000);
		const now = await state();
		kept = ghost in now.inputs && ghost in (now.waits ?? {}) && ghost in now.parks;
	}
	await h.restart(context);
	await poll(async () => {
		const now = await state();
		return !(ghost in now.inputs) && !(ghost in (now.waits ?? {})) && !(ghost in now.parks);
	});
});

it("a running input resumes after a restart and reports once", { timeout: 120_000 }, async () => {
	const h0 = hold();
	agentRule = (tail) => (said(tail, "T:ra") ? h0.at(say("ra done")) : undefined);
	await act({ action: "spawn", name: "ra", message: "T:ra" });
	await allEndedBut("ra");
	await h.restart(context);
	h0.release();
	const got = await reportsOf("ra", 1);
	assert.match(got[0]!.text, /^ra done/);
	await allEnded();
	await sleep(500);
	assert.equal((await reports()).filter((r) => r.name === "ra").length, 1);
});

it("a follow-up waiting at a busy Agent's gate gets its own turn after a restart", { timeout: 120_000 }, async () => {
	const h0 = hold();
	agentRule = (tail) =>
		said(tail, "T:rb:2") ? say("rb second") : said(tail, "T:rb") ? h0.at(say("rb first")) : undefined;
	await act({ action: "spawn", name: "rb", message: "T:rb" });
	await allEndedBut("rb");
	assert.match(await act({ action: "send", target: "rb", message: "T:rb:2" }), /^Input accepted by rb/);
	const { conversation } = await agentNamed("rb");
	await placed(conversation, 2);
	// The second waits at the gate: not admitted, its task asleep on the gate.
	const [, second] = Object.entries((await state()).inputs).filter(([, input]) => input.conversationId === String(conversation));
	assert.ok(second && second[1].gateKey !== undefined && second[1].submissionId === undefined, JSON.stringify(second));
	assert.equal(await statusOf(second[0]), "sleeping");
	await h.restart(context);
	h0.release();
	const got = await reportsOf("rb", 2);
	assert.deepEqual(
		got.map((r) => r.text.split("\n")[0]),
		["rb first", "rb second"],
	);
	await allEnded();
});

it("an owned Agent's parked wait survives a restart: it gave its slot up, and ends once its Agent ended", {
	timeout: 120_000,
}, async () => {
	const h0 = hold();
	agentRule = (tail) => {
		if (said(tail, "T:rc") && !tail.some((m) => m.role === "toolResult"))
			return call("agent", { action: "spawn", name: "rd", message: "T:rd" });
		if (tail.some((m) => m.role === "toolResult" && /^Agent rd \([0-9]+\) started\.$/.test(m.text)))
			return call("agent", { action: "wait", target: "rd" });
		if (tail.some((m) => m.role === "toolResult" && m.text === "All awaited Agents have ended.")) return say("rc done");
		if (said(tail, "T:rd")) return h0.at(say("rd done"));
		return undefined;
	};
	await act({ action: "spawn", name: "rc", message: "T:rc" });
	const rc = await agentNamed("rc");
	const suspended = async () =>
		Object.values((await state()).waits ?? {}).some(
			(wait) => wait.conversationId === String(rc.conversation) && wait.suspended,
		);
	await poll(suspended);
	const waitTask = Object.keys((await state()).waits ?? {})[0]!;
	await poll(async () => (await statusOf(waitTask)) === "sleeping");
	await h.restart(context);
	assert.ok(await suspended(), "the wait is still parked");
	// Parked again on the next worker (the same task, looked at once more).
	await poll(async () => (await statusOf(waitTask)) === "sleeping");
	// Its slot is given up: rc holds none, rd holds one.
	const now = await state();
	const holders = slotHolders(now, now.agents[rc.id]!.rootId);
	assert.ok(!holders.has(rc.id) && holders.has((await agentNamed("rd")).id), JSON.stringify([...holders]));
	h0.release();
	const [report] = await reportsOf("rc", 1);
	assert.match(report!.text, /^rc done/);
	await allEnded();
	assert.equal(Object.keys((await state()).waits ?? {}).length, 0);
});

it("an interrupt a restart cut off is finished at the next open: no results, the Agent usable", {
	timeout: 120_000,
}, async () => {
	const h0 = hold();
	agentRule = (tail) =>
		said(tail, "T:re:2") ? say("re back") : said(tail, "T:re") ? h0.at(say("re never")) : undefined;
	await act({ action: "spawn", name: "re", message: "T:re" });
	await allEndedBut("re");
	const { id, conversation } = await agentNamed("re");
	await act({ action: "send", target: "re", message: "T:re:queued" });
	await placed(conversation, 2);
	// As `interruptAgent` stores its intent before it acts: the restart comes right after that commit.
	await (await durable()).commit(async (tx) => {
		const now = await stateIn(tx);
		now.agents[id]!.interrupting = "cut-off";
		for (const input of Object.values(now.inputs)) if (input.agentId === id) input.interrupted = input.silent = true;
	}, context);
	await h.restart(context);
	await poll(async () => (await state()).agents[id]?.interrupting === undefined);
	// Finished: the old turn is stopped and its inputs gone before the held model call returns.
	assert.equal((await (await durable()).snapshot(LiveDoc, conversation, context))?.run, undefined);
	assert.ok(Object.values((await state()).inputs).every((input) => input.agentId !== id));
	h0.release();
	await poll(async () => Object.values((await state()).inputs).every((input) => input.agentId !== id));
	await sleep(500);
	assert.equal((await reports()).filter((r) => r.name === "re").length, 0);
	assert.ok(!requests.some((tail) => said(tail, "T:re:queued")), "the queued follow-up never entered");
	assert.match(await act({ action: "send", target: "re", message: "T:re:2" }), /^Input accepted by re/);
	const [back] = await reportsOf("re", 1);
	assert.match(back!.text, /^re back/);
});
