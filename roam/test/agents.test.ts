// The `agent` tool with agents on a faux model (testHarness, the session's agent thing followed), case by case after
// pi-agents' tests/agents.test.mjs and pd's test/agents.test.ts where they apply to R1 (docs/roam.md, "Tests"). One server
// and one harness for the file; each case names its own Agents. The model is one dispatcher: every request, the main
// conversation's or an Agent's, is answered by the case's rules from what entered that request.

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
/** A refused call's answer, as the harness shows a tool's error. */
const refused = (text: string) => `<harness>\n[error] ${text}\n</harness>`;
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

it(
	"an owned Agent answers its first input, its owner gets the result as a subagent report, and the session's registry lists it",
	{ timeout: 90_000 },
	async () => {
		agentRule = (tail) => (said(tail, "T:alpha") ? say("alpha's answer") : undefined);
		const started = await act({ action: "spawn", name: "alpha", message: "T:alpha" });
		assert.match(started, /^Agent alpha \([0-9]+\) started\.$/);
		const [report] = await reportsOf("alpha", 1);
		assert.equal(report!.outcome, "answered");
		assert.match(report!.text, /alpha's answer/);
		// Roam's registry (A's subagents, what the bar, the list and the side pages read) has it.
		const objects = (await h.harness(context)).objects!;
		const { rows } = await until(
			objects.agent.subagents,
			(value) => value.rows.some((r) => r.name === "alpha"),
			context,
		);
		assert.ok(rows.some((r) => r.name === "alpha"));
		// Its first input names its owner and says the answer goes back.
		const first = requests.find((tail) => said(tail, "T:alpha"))!;
		assert.match(first.at(-1)!.text, /<sender kind="conversation"[^>]*name="main"/);
		assert.match(first.at(-1)!.text, /The sender receives your final answer; do not also send it\./);
		const listed = await act({ action: "list" });
		assert.match(listed, /alpha \([0-9]+\) {2}idle/);
	},
);

it("a name an Agent of the session holds is refused, and no Agent starts", { timeout: 90_000 }, async () => {
	const answer = await act({ action: "spawn", name: "alpha", message: "again" });
	assert.match(answer, /Name "alpha" is already used/);
	const state = (await (await durable()).snapshot(AgentsDoc, context))!;
	assert.equal(Object.values(state.agents).filter((a) => a.name === "alpha").length, 1);
});

it(
	"followUps sent while an Agent works each get a turn of their own and a result of their own",
	{ timeout: 90_000 },
	async () => {
		const first = hold();
		agentRule = (tail) =>
			said(tail, "T:beta:1")
				? first.at(say("b1"))
				: said(tail, "T:beta:2")
					? say("b2")
					: said(tail, "T:beta:3")
						? say("b3")
						: undefined;
		requests.length = 0;
		await act({ action: "spawn", name: "beta", message: "T:beta:1" });
		await poll(async () => requests.some((tail) => said(tail, "T:beta:1")));
		assert.match(await act({ action: "send", target: "beta", message: "T:beta:2" }), /^Input accepted by beta/);
		assert.match(await act({ action: "send", target: "beta", message: "T:beta:3" }), /^Input accepted by beta/);
		const { conversation } = await agentNamed("beta");
		await placed(conversation, 3);
		first.release();
		await allEnded();
		const got = (await reports()).filter((r) => r.name === "beta");
		assert.equal(got.length, 3);
		assert.deepEqual(
			got.map((r) => r.text.split("\n")[0]),
			["b1", "b2", "b3"],
		);
		// Each in a request of its own: no request took two of them.
		const beta = requests.filter((tail) => said(tail, "T:beta"));
		assert.deepEqual(
			beta.map((tail) => tail.filter((m) => /T:beta:\d/.test(m.text)).length),
			[1, 1, 1],
		);
	},
);

it(
	"a steer joins the Agent's current turn and shares its result, a steer and a follow-up never share a request",
	{ timeout: 90_000 },
	async () => {
		const step = hold();
		agentRule = (tail) => {
			if (said(tail, "T:gamma:1") && !tail.some((m) => m.role === "toolResult"))
				return step.at(call("agent", { action: "list" }));
			if (tail.some((m) => m.role === "toolResult") && said(tail, "S:gamma")) return say("g1+steer");
			if (said(tail, "T:gamma:2")) return say("g2");
			return undefined;
		};
		requests.length = 0;
		await act({ action: "spawn", name: "gamma", message: "T:gamma:1" });
		await poll(async () => requests.some((tail) => said(tail, "T:gamma:1")));
		await act({ action: "send", target: "gamma", message: "S:gamma", deliverAs: "steer" });
		await act({ action: "send", target: "gamma", message: "T:gamma:2" });
		const { conversation } = await agentNamed("gamma");
		await placed(conversation, 3);
		// The steer is in the conversation's queue before the turn goes on.
		await poll(async () =>
			(await (await durable()).snapshot(InboxDoc, conversation, context))!.items.some(
				(item) => item.mode === "steer",
			),
		);
		step.release();
		await allEnded();
		const got = (await reports()).filter((r) => r.name === "gamma");
		assert.equal(got.length, 2);
		assert.deepEqual(
			got.map((r) => r.text.split("\n")[0]),
			["g1+steer", "g2"],
		);
		assert.ok(!requests.some((tail) => said(tail, "S:gamma") && said(tail, "T:gamma:2")));
	},
);

it("a write reaches an idle Agent without a turn or a result, and carries no note", { timeout: 90_000 }, async () => {
	agentRule = (tail) => (said(tail, "T:delta") ? say("d") : undefined);
	await act({ action: "spawn", name: "delta", message: "T:delta" });
	await reportsOf("delta", 1);
	const { conversation } = await agentNamed("delta");
	requests.length = 0;
	assert.match(
		await act({ action: "send", target: "delta", message: "W:delta", deliverAs: "write" }),
		/^Write accepted by delta/,
	);
	await sleep(300);
	assert.ok(!requests.some((tail) => said(tail, "W:delta")));
	assert.equal((await (await durable()).snapshot(LiveDoc, conversation, context))?.run, undefined);
	const entries = await (await (await durable()).conversation(conversation, context))!.entries(
		{},
		5,
		undefined,
		context,
	);
	const written = entries.items.find((e) => textOf(e.model?.[0] as never).includes("W:delta"))!;
	assert.doesNotMatch(textOf(written.model![0] as never), /final answer|does not see/);
	assert.equal((await reports()).filter((r) => r.name === "delta").length, 1);
});

it("an allowlist set on an Agent keeps agent", { timeout: 90_000 }, async () => {
	agentRule = (tail) => (said(tail, "T:epsilon") ? say("e") : undefined);
	await act({ action: "spawn", name: "epsilon", message: "T:epsilon" });
	await reportsOf("epsilon", 1);
	const { conversation } = await agentNamed("epsilon");
	// As Roam's own subagents update sets one: `read` alone.
	const objects = (await h.harness(context)).objects!;
	await withTicks(objects.agent, "spawn")!.setTools(
		{ conversation: conversationKey(conversation), tools: ["read"] },
		context,
	);
	const tools = await poll(async () => {
		const doc = await (await durable()).snapshot(AgentDoc, conversation, context);
		return Array.isArray(doc?.tools) && doc.tools.includes("agent") && doc.tools;
	});
	assert.ok(tools.includes("agent"), JSON.stringify(tools));
});

it(
	"a steer wakes a call of the Agent parked until one comes: the plugin's own, and one from outside it",
	{ timeout: 90_000 },
	async () => {
		agentRule = (tail) => {
			if (said(tail, "T:zeta") && !tail.some((m) => m.role === "toolResult")) return call("park", {});
			if (tail.some((m) => m.text === "woke")) return say("z");
			return undefined;
		};
		await act({ action: "spawn", name: "zeta", message: "T:zeta" });
		const parked = async () => Object.keys((await (await durable()).snapshot(AgentsDoc, context))!.parks).length > 0;
		await poll(parked);
		await act({ action: "send", target: "zeta", message: "S:zeta", deliverAs: "steer" });
		await poll(async () => !(await parked()));
		await reportsOf("zeta", 1);
		// From outside: a message admitted straight into the conversation as a steer (a person's Enter in its page).
		agentRule = (tail) => {
			if (said(tail, "T:zeta:2") && !tail.some((m) => m.role === "toolResult")) return call("park", {});
			if (tail.some((m) => m.text === "woke")) return say("z2");
			return undefined;
		};
		await act({ action: "send", target: "zeta", message: "T:zeta:2" });
		await poll(parked);
		const { conversation } = await agentNamed("zeta");
		await (await (await durable()).conversation(conversation, context))!.submit(
			{ type: "input", content: "S:outside", whenBusy: "steer" },
			context,
		);
		await poll(async () => !(await parked()));
		const got = await reportsOf("zeta", 2);
		assert.match(got[1]!.text, /^z2/);
	},
);

it(
	"list says running while an Agent works, waiting while its own Agent works, idle after; a grandchild reports to its owner",
	{ timeout: 90_000 },
	async () => {
		const grand = hold();
		agentRule = (tail) => {
			if (said(tail, "T:eta") && !tail.some((m) => m.role === "toolResult"))
				return call("agent", { action: "spawn", name: "theta", message: "T:theta" });
			if (said(tail, "T:theta")) return grand.at(say("theta's answer"));
			if (said(tail, 'kind="subagent"') && said(tail, "theta's answer")) return say("eta got theta");
			if (tail.some((m) => m.role === "toolResult")) return say("eta spawned");
			return undefined;
		};
		await act({ action: "spawn", name: "eta", message: "T:eta" });
		await reportsOf("eta", 1);
		await poll(async () => requests.some((tail) => said(tail, "T:theta")));
		const listing = await act({ action: "list", query: "eta" });
		assert.match(listing, /eta \([0-9]+\) {2}waiting/);
		assert.match(await act({ action: "list", state: "running" }), /theta \([0-9]+\) {2}running/);
		grand.release();
		const { conversation: eta } = await agentNamed("eta");
		const toEta = await reportsOf("theta", 1, eta);
		assert.match(toEta[0]!.text, /theta's answer/);
		assert.equal((await reports()).filter((r) => r.name === "theta").length, 0);
		// The report starts a turn of eta, which no input of main's carries: main gets no second report (as pd).
		await poll(async () => requests.some((tail) => said(tail, "theta's answer")));
		await poll(async () => /eta \([0-9]+\) {2}idle/.test(await act({ action: "list", query: "eta" })));
		assert.equal((await reports()).filter((r) => r.name === "eta").length, 1);
	},
);

it("inputs queue for a slot, and are rejected beyond the input limit", { timeout: 90_000 }, async () => {
	const { maxConcurrent: max, maxOutstanding: limit } = DEFAULT_LIMITS;
	const holds = Array.from({ length: max + 1 }, () => hold());
	agentRule = (tail) => {
		// Inputs only: `list` quotes the Agents first messages in its result.
		const m = tail
			.filter((x) => x.role === "user")
			.map((x) => x.text.match(/T:slot(\d+)\b/)?.[1])
			.find(Boolean);
		return m === undefined ? undefined : holds[Number(m)]!.at(say(`slot${m}`));
	};
	try {
		// Each spawn is its own reply, so the earlier ones have started.
		for (let i = 0; i < max; i++)
			assert.match(await act({ action: "spawn", name: `slot${i}`, message: `T:slot${i}` }), /started/);
		assert.match(
			await act({ action: "spawn", name: `slot${max}`, message: `T:slot${max}` }),
			new RegExp(`queued: all ${max} slots are busy`),
		);
		// The first ones hold the slots in model calls; the last has not reached one.
		await poll(async () => holds.slice(0, max).every((_, i) => requests.some((tail) => said(tail, `T:slot${i}`))));
		await sleep(300);
		assert.ok(!requests.some((tail) => said(tail, `T:slot${max}`)));
		const listed = await act({ action: "list", query: "slot" });
		assert.match(listed, new RegExp(`slot${max} \\([0-9]+\\) {2}queued`));
		for (let i = max + 1; i < limit; i++) await act({ action: "send", target: `slot${i % max}`, message: `F:${i}` });
		const rejected = await act({ action: "send", target: "slot0", message: "F:over" });
		assert.match(
			rejected,
			new RegExp(`Input rejected: ${limit} inputs have not ended\\. Wait for results or interrupt an Agent\\.\\n</harness>$`),
		);
	} finally {
		for (const each of holds) each.release();
	}
	await reportsOf(`slot${max}`, 1);
	await allEnded();
});

it(
	"interrupt ends the current turn and the queued inputs without results, and the Agent stays usable",
	{ timeout: 90_000 },
	async () => {
		agentRule = (tail) =>
			said(tail, "T:iota:1") && !tail.some((m) => m.role === "toolResult")
				? call("park", {})
				: said(tail, "T:iota:3")
					? say("iota back")
					: undefined;
		await act({ action: "spawn", name: "iota", message: "T:iota:1" });
		await poll(async () => requests.some((tail) => said(tail, "T:iota:1")));
		await act({ action: "send", target: "iota", message: "T:iota:2" });
		assert.match(await act({ action: "interrupt", target: "iota" }), /^Agent iota \([0-9]+\) interrupted\.$/);
		await sleep(300);
		assert.equal((await reports()).filter((r) => r.name === "iota").length, 0);
		assert.match(await act({ action: "interrupt", target: "iota" }), /has no turn or queued inputs/);
		await act({ action: "send", target: "iota", message: "T:iota:3" });
		const got = await reportsOf("iota", 1);
		assert.match(got[0]!.text, /iota back/);
		assert.ok(!requests.some((tail) => said(tail, "T:iota:2")));
	},
);

it(
	"a follow-up still goes in when a stopped turn left another message queued in the Agent's conversation",
	{ timeout: 90_000 },
	async () => {
		agentRule = (tail) =>
			said(tail, "T:kappa:1") && !tail.some((m) => m.role === "toolResult")
				? call("park", {})
				: said(tail, "T:kappa:2")
					? say("kappa 2")
					: undefined;
		await act({ action: "spawn", name: "kappa", message: "T:kappa:1" });
		await poll(async () => requests.some((tail) => said(tail, "T:kappa:1")));
		const { conversation } = await agentNamed("kappa");
		const d = await durable();
		const handle = (await d.conversation(conversation, context))!;
		// Another agent's message, kept through a Stop, then the turn stopped from outside the plugin.
		await handle.submit({ type: "input", content: "K:kept", whenBusy: "followUp", onAbort: "keep" }, context);
		await handle.abort(context);
		assert.equal((await d.snapshot(InboxDoc, conversation, context))!.items.length, 1);
		await act({ action: "send", target: "kappa", message: "T:kappa:2" });
		const got = await poll(async () => {
			const mine = (await reports()).filter((r) => r.name === "kappa");
			return mine.some((r) => /kappa 2/.test(r.text)) && mine;
		});
		assert.ok(got.some((r) => /kappa 2/.test(r.text)));
	},
);

it("read shows an Agent's latest entries, oldest first, or one entry in full", { timeout: 90_000 }, async () => {
	agentRule = (tail) => (said(tail, "T:lambda") ? say("line one\nline two") : undefined);
	await act({ action: "spawn", name: "lambda", message: "T:lambda" });
	await reportsOf("lambda", 1);
	const page = await act({ action: "read", target: "lambda" });
	assert.match(page, /^Agent lambda \([0-9]+\) {2}idle: latest entries \(2\/2, offset 0\)/);
	assert.ok(page.indexOf("custom") < page.indexOf("assistant"));
	const id = page.match(/\n(\d+) {2}assistant/)![1];
	assert.match(await act({ action: "read", target: "lambda", entryId: id, offset: 2 }), /line two$/);
});

it("refuses missing fields, fields of other actions, and an unknown target", { timeout: 90_000 }, async () => {
	assert.equal(
		await act({ action: "send", target: "lambda", message: "x", cwd: "/" }),
		refused("`cwd` is only valid for `spawn`."),
	);
	assert.equal(
		await act({ action: "send", target: "nobody", message: "x" }),
		refused('No visible Agent matches "nobody". Use `list` to find Agents.'),
	);
	assert.equal(
		await act({ action: "list", deliverAs: "steer", target: "x" }),
		refused("`target` is only valid for `send`, `wait`, `read`, and `interrupt`. `deliverAs` is only valid for `send`."),
	);
	assert.equal(await act({ action: "spawn" }), refused("`name` and `message` are required for `spawn`."));
	assert.equal(await act({ action: "spawn", name: "x" }), refused("`message` is required for `spawn`."));
	assert.equal(await act({ action: "send", message: "x" }), refused("`target` is required for `send`."));
	assert.equal(await act({ action: "read" }), refused("`target` is required for `read`."));
	assert.equal(
		await act({ action: "interrupt", target: ["a", "b"] }),
		refused("`target` must name one Agent for `interrupt`."),
	);
});

it(
	"follow-ups an Agent sends to the root each get a turn of their own, and give no result",
	{ timeout: 90_000 },
	async () => {
		agentRule = (tail) => {
			if (said(tail, "T:mu") && !tail.some((m) => m.role === "toolResult"))
				return fauxAssistantMessage(
					[
						fauxToolCall("agent", { action: "send", target: "main", message: "R:mu:1" } as never),
						fauxToolCall("agent", { action: "send", target: "main", message: "R:mu:2" } as never),
					],
					{ stopReason: "toolUse" },
				);
			if (tail.some((m) => m.role === "toolResult")) return say("mu sent");
			return undefined;
		};
		requests.length = 0;
		await act({ action: "spawn", name: "mu", message: "T:mu" });
		await poll(async () => requests.filter((tail) => said(tail, "R:mu")).length >= 2);
		await allEnded();
		const toMain = requests.filter((tail) => said(tail, "R:mu"));
		assert.deepEqual(
			toMain.map((tail) => tail.filter((m) => /R:mu:\d/.test(m.text)).length),
			[1, 1],
		);
		// Its own first input's result reaches main; the two it sent there give none back to mu.
		const { conversation } = await agentNamed("mu");
		assert.equal((await reports(conversation)).length, 0);
	},
);

it("list shows an Agent's model as provider/model, as the session's model is named", { timeout: 90_000 }, async () => {
	agentRule = (tail) => (said(tail, "T:nu") ? say("n") : undefined);
	await act({ action: "spawn", name: "nu", message: "T:nu", thinkingLevel: "high" });
	await reportsOf("nu", 1);
	const { conversation } = await agentNamed("nu");
	const model = (await (await durable()).snapshot(AgentDoc, conversation, context))!.model!;
	// The test harness names its faux provider by its thing's id (a real Pi by the provider's name: `modelLabel` below).
	assert.match(
		await act({ action: "list", query: "nu" }),
		new RegExp(`nu \\([0-9]+\\) {2}idle {2}[^/ ]+/${model.modelId}(:high)? `),
	);
});

it("a spawn and sends to it in one reply all reach the Agent", { timeout: 90_000 }, async () => {
	agentRule = (tail) => (said(tail, "T:xi") ? say("x") : undefined);
	const answers = await actAll([
		{ action: "spawn", name: "xi", message: "T:xi" },
		{ action: "send", target: "xi", message: "T:xi:1" },
		{ action: "send", target: "xi", message: "T:xi:2" },
		{ action: "send", target: "xi", message: "T:xi:3" },
	]);
	assert.match(answers[0]!, /^Agent xi \([0-9]+\) started\.$/);
	for (const answer of answers.slice(1)) assert.match(answer, /^Input accepted by xi \([0-9]+\)/);
	await reportsOf("xi", 4);
});

it(
	"wait: nothing to wait for, a timeout names those still running, and it ends once the awaited inputs ended",
	{ timeout: 90_000 },
	async () => {
		const h0 = hold();
		agentRule = (tail) => (said(tail, "T:omicron") ? h0.at(say("o")) : undefined);
		await act({ action: "spawn", name: "omicron", message: "T:omicron" });
		await allEndedBut("omicron");
		try {
			assert.match(
				await act({ action: "wait", target: "omicron", timeout: 10 }),
				/^Wait timed out\. Still running: omicron \([0-9]+\)$/,
			);
			const waiting = act({ action: "wait" });
			await poll(async () => Object.keys((await state()).waits ?? {}).length > 0);
			h0.release();
			assert.equal(await waiting, "All awaited Agents have ended.");
		} finally {
			h0.release();
		}
		await allEnded();
		assert.equal(Object.keys((await state()).waits ?? {}).length, 0);
		assert.equal(await act({ action: "wait", target: "omicron" }), "Nothing to wait for.");
		assert.equal(await act({ action: "wait", deliverAs: "steer" }), refused("`deliverAs` is only valid for `send`."));
		assert.match(await act({ action: "wait", target: "main" }), /main \([0-9]+\) is not owned by the caller\./);
	},
);

it(
	"a steer queued for the waiting caller ends its wait early; the awaited Agent's own result does not",
	{ timeout: 90_000 },
	async () => {
		const h0 = hold();
		agentRule = (tail) => (said(tail, "T:rho") ? h0.at(say("r")) : undefined);
		await act({ action: "spawn", name: "rho", message: "T:rho" });
		try {
			const waiting = act({ action: "wait", target: "rho" });
			await poll(async () => Object.keys((await state()).waits ?? {}).length > 0);
			await sleep(300);
			await (await (await durable()).conversation(main, context))!.submit(
				{ type: "input", content: "S:look", whenBusy: "steer" },
				context,
			);
			assert.match(await waiting, /^Wait interrupted by a new message\. Still running: rho \([0-9]+\)$/);
		} finally {
			h0.release();
		}
		await reportsOf("rho", 1);
		await allEnded();
	},
);

it(
	"an owned Agent's wait: list says waiting, it gives its slot up meanwhile, and it goes on once its Agent ended",
	{ timeout: 90_000 },
	async () => {
		const h0 = hold();
		agentRule = (tail) => {
			if (said(tail, "T:sigma") && !tail.some((m) => m.role === "toolResult"))
				return call("agent", { action: "spawn", name: "tau", message: "T:tau" });
			if (tail.some((m) => m.role === "toolResult" && /^Agent tau \([0-9]+\) started\.$/.test(m.text)))
				return call("agent", { action: "wait", target: "tau" });
			if (tail.some((m) => m.role === "toolResult" && m.text === "All awaited Agents have ended."))
				return say("sigma done");
			if (said(tail, "T:tau")) return h0.at(say("t"));
			return undefined;
		};
		await act({ action: "spawn", name: "sigma", message: "T:sigma" });
		try {
			const sigma = await agentNamed("sigma");
			await poll(async () =>
				Object.values((await state()).waits ?? {}).some(
					(wait) => wait.conversationId === String(sigma.conversation) && wait.suspended,
				),
			);
			assert.match(await act({ action: "list", query: "sigma" }), /sigma \([0-9]+\) {2}waiting/);
		} finally {
			h0.release();
		}
		const [report] = await reportsOf("sigma", 1);
		assert.match(report!.text, /^sigma done/);
		await allEnded();
		assert.equal(Object.keys((await state()).waits ?? {}).length, 0);
	},
);

it(
	"a wait on two Agents goes on after the first one's result and ends once both ended",
	{ timeout: 90_000 },
	async () => {
		const [h1, h2] = [hold(), hold()];
		agentRule = (tail) => (said(tail, "T:phi") ? h1.at(say("f")) : said(tail, "T:chi") ? h2.at(say("c")) : undefined);
		await act({ action: "spawn", name: "phi", message: "T:phi" });
		await act({ action: "spawn", name: "chi", message: "T:chi" });
		try {
			const waiting = act({ action: "wait", target: ["phi", "chi"] });
			await poll(async () => Object.keys((await state()).waits ?? {}).length > 0);
			h1.release();
			await poll(async () => (await inputsTo((await agentNamed("phi")).conversation)).length === 0);
			await sleep(500);
			assert.ok(Object.keys((await state()).waits ?? {}).length > 0, "the wait goes on");
			h2.release();
			assert.equal(await waiting, "All awaited Agents have ended.");
		} finally {
			h1.release();
			h2.release();
		}
		await allEnded();
		assert.equal(Object.keys((await state()).waits ?? {}).length, 0);
	},
);

it(
	"the main conversation gets agent_guidelines with the main agent's rules, an Agent the usage lines only; no message_user",
	{ timeout: 90_000 },
	async () => {
		agentRule = (tail) => (said(tail, "T:psi") ? say("p") : undefined);
		await act({ action: "spawn", name: "psi", message: "T:psi" });
		await reportsOf("psi", 1);
		const main = effective(raw.findLast((r) => !r.some((m) => textOf(m).includes("T:psi")))!);
		assert.equal(
			main.sections.get("agent_guidelines"),
			`<agent_guidelines>\n${MAIN_GUIDELINES}\n</agent_guidelines>`,
		);
		assert.ok(!main.sections.has("main_agent"));
		assert.ok(main.tools.has("agent") && !main.tools.has("message_user"), [...main.tools].join(","));
		const agent = effective(raw.find((r) => r.some((m) => m.role === "user" && textOf(m).includes("T:psi")))!);
		assert.equal(agent.sections.get("agent_guidelines"), `<agent_guidelines>\n${GUIDELINES}\n</agent_guidelines>`);
		assert.ok(!agent.tools.has("message_user"), [...agent.tools].join(","));
	},
);

it("an Agent's senders section names agent's send, not Roam's subagent send", { timeout: 90_000 }, async () => {
	agentRule = (tail) => (said(tail, "T:omega") ? say("o") : undefined);
	await act({ action: "spawn", name: "omega", message: "T:omega" });
	await reportsOf("omega", 1);
	const agent = effective(raw.find((r) => r.some((m) => m.role === "user" && textOf(m).includes("T:omega")))!);
	const senders = agent.sections.get("senders")!;
	assert.match(senders, /`agent` with `send` is for questions and notes while you work/);
	assert.doesNotMatch(senders, /pi__subagents__tools__send/);
});

it("a conversation offered agent that is no Agent of the plugin keeps Roam's senders text", { timeout: 90_000 }, async () => {
	await act({ action: "list" });
	// The main conversation: offered agent, no Agent of the plugin.
	const main = effective(raw.at(-1)!);
	assert.match(main.sections.get("senders")!, /pi__subagents__tools__send/);
});
