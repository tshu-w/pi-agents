import "./isolated.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import vm from "node:vm";
import { withAgentPrefix } from "../src/programs/execute.ts";
import { fixture, isolatedAgentDir, readJsonl } from "./helpers.mjs";

const agentDir = isolatedAgentDir();
process.env.PI_AGENTS_BACKGROUND_AFTER_MS = "500";
const { pi, ai, EXTENSION, textOf, gate, until, createSession, closeSession, execTool, notification, notificationsOf, plainTheme, noopUiContext, builtinExtensions, runtimeNode, renderNotice, openTasks, openTasksViewer } = await import("./pi.mjs");

const TREE_EXTENSION = fixture("tree-extension.ts");
const HOOK_EXTENSION = fixture("hook-extension.mjs");
const [major, minor] = pi.VERSION.split(".").map(Number);
const needsAppendUsage = major === 1 && minor < 8 && "needs pi.appendUsage (Pi 1.8.0)";

/** The text an Agent received from its owner, without the header and the schema instruction. */
const bodyOf = (text) => text.split("\n").slice(1, -1).join("\n").split("\n\nWhen done, call")[0];

/**
 * A root Session whose model calls a tool with the arguments of each `call`, and otherwise
 * records the message and answers "noted". Programs call tools only within the agent loop.
 * `state.declared` holds the tool declarations the root's model saw last.
 *
 * Agents answer `answer:<body>`. A body `submit:<json>[|<json>]` calls `submit_result` with the
 * first value, and with the second after an error; `late:<json>` answers without calling it and submits the value when reminded; `hold` counts itself in `state.busy` and answers
 * once `state.hold` opens, and `stuck` does so even after an abort; `call:<json>` and `program:<json>` call `agent` or `program` with those
 * arguments and answer with the result; `calls:<json>` makes `agent` calls with each arguments in turn.
 */
async function startRoot({ cwd = mkdtempSync(join(agentDir, "cwd-")), sessionFile, limits = {}, settings = {}, extensions = [], mode = "print" } = {}) {
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ ...settings, "pi-agents": { maxConcurrent: 3, maxOutstanding: 8, ...limits } }));
	writeFileSync(join(cwd, "note.txt"), "note");
	const messages = [];
	const pending = [];
	const state = { busy: 0, hold: gate(), declared: [], inputs: [] };
	// The system prompt a request carries, its sections included.
	const systemOf = (context) => [context.systemPrompt ?? "", ...context.messages.filter((message) => message.role === "system").flatMap((message) => [textOf(message.content ?? ""), ...Object.values(message.sections ?? {})])].join("\n");
	const route = async (context, options) => {
		const last = context.messages.at(-1);
		const first = textOf(context.messages.find((message) => message.role === "user")?.content ?? "");
		if (first.startsWith("<agent-message ")) {
			const input = textOf(context.messages.findLast((message) => message.role === "user").content);
			state.inputs.push(input);
			if (last.role === "toolResult" && last.toolName === "submit_result" && !last.isError) state.afterSubmit = (state.afterSubmit ?? 0) + 1;
			state.agentSystem = systemOf(context);
			const body = bodyOf(input);
			const late = /^late:(.*)$/s.exec(bodyOf(first))?.[1];
			if (late && !input.startsWith("<agent-message ")) {
				if (last.role !== "toolResult") return ai.fauxAssistantMessage(ai.fauxToolCall("submit_result", { value: JSON.parse(late) }));
				return ai.fauxAssistantMessage(textOf(last.content));
			}
			if (body.startsWith("submit:")) {
				const [value, retry] = body.slice("submit:".length).split("|").map((json) => JSON.parse(json));
				if (last.role !== "toolResult") return ai.fauxAssistantMessage(ai.fauxToolCall("submit_result", { value }));
				if (last.isError && retry !== undefined) return ai.fauxAssistantMessage(ai.fauxToolCall("submit_result", { value: retry }));
				return ai.fauxAssistantMessage(textOf(last.content));
			}
			if (body.startsWith("calls:")) {
				const calls = JSON.parse(body.slice("calls:".length));
				const done = context.messages.filter((message) => message.role === "toolResult").length;
				if (done < calls.length) return ai.fauxAssistantMessage(ai.fauxToolCall("agent", calls[done]));
				return ai.fauxAssistantMessage(textOf(last.content));
			}
			const [, tool, json] = /^(call|program):(.*)$/s.exec(body) ?? [];
			if (tool) {
				if (last.role !== "toolResult") return ai.fauxAssistantMessage(ai.fauxToolCall(tool === "call" ? "agent" : "program", JSON.parse(json)));
				return ai.fauxAssistantMessage(textOf(last.content));
			}
			if (body === "stuck") {
				state.busy += 1;
				await state.hold.promise;
			}
			if (body === "hold") {
				state.busy += 1;
				await Promise.race([state.hold.promise, new Promise((resolve) => options?.signal?.addEventListener("abort", resolve, { once: true }))]);
				if (options?.signal?.aborted) return ai.fauxAssistantMessage("", { stopReason: "aborted" });
			}
			return ai.fauxAssistantMessage(`answer:${body}`);
		}
		state.declared = context.messages.filter((message) => message.role === "system").flatMap((message) => message.toolsAdded ?? []);
		state.system = systemOf(context);
		if (last?.role === "user" && textOf(last.content) === "call") {
			const [tool, args] = pending.shift();
			return ai.fauxAssistantMessage(ai.fauxToolCall(tool, args));
		}
		if (last?.role !== "toolResult") messages.push(textOf(last?.content ?? ""));
		return ai.fauxAssistantMessage("noted");
	};
	const sessionManager = sessionFile ? pi.SessionManager.open(sessionFile) : pi.SessionManager.create(cwd, join(cwd, "sessions"));
	const session = await createSession({ cwd, route, extensions: [EXTENSION, ...extensions], sessionManager, tools: ["read", "program", "agent"] });
	await session.bindExtensions({ mode });
	const call = async (args, tool = "program") => {
		await session.waitForIdle();
		pending.push([tool, args]);
		await session.prompt("call");
		const result = session.messages.findLast((message) => message.role === "toolResult");
		return { content: result.content, details: result.details, isError: result.isError || undefined };
	};
	const text = async (args, tool) => {
		const result = await call(args, tool);
		// A failed Program is a result with its calls; other errors are the tool's own.
		if (result.isError && !Array.isArray(result.details?.calls)) throw new Error(textOf(result.content));
		return textOf(result.content);
	};
	const close = () => closeSession(session);
	const owner = () => runtimeNode(session);
	return { cwd, session, sessionManager, call, text, messages, state, owner, close };
}

async function startHookedRoot(t, { holdMs = 0, ignoreAbort = false, mode = "print" } = {}) {
	const root = await startRoot({ extensions: [HOOK_EXTENSION], mode });
	const { hooks } = await import(HOOK_EXTENSION);
	hooks.calls.length = 0;
	Object.assign(hooks, { holdMs, ignoreAbort });
	t.after(async () => {
		hooks.calls.length = 0;
		Object.assign(hooks, { holdMs: 0, ignoreAbort: false });
		await root.close();
	});
	return { root, hooks };
}

const idOf = (text) => /^Program (\S+) started\.$/.exec(text)[1];

/** The text of the result of a background Program as last recorded. */
const programResult = (root, id) => textOf(root.sessionManager.getEntries().findLast((entry) => entry.customType === "pi-agents-program" && entry.data.id.startsWith(id)).data.content);

test("a foreground Program calls the caller's tools except program and keeps store writes only when it completes", async () => {
	const root = await startRoot();
	const completed = await root.call({ action: "run", code: "const note = await tools.read({ path: 'note.txt' }); store('note', note); return ['program' in tools, note]" });
	assert.equal(completed.isError, undefined, textOf(completed.content));
	assert.match(textOf(completed.content), /\[false,"note"\]$/);
	const failed = await root.call({ action: "run", code: "store('lost', 1); throw new Error('boom')" });
	assert.equal(failed.isError, true);
	assert.match(textOf(failed.content), /boom/);
	assert.match(await root.text({ action: "run", code: "return [load('note'), load('lost') ?? null]" }), /\["note",null\]$/);
	await root.close();
});

test("/program runs a saved script before the Session has a reply, and adds the run to the context without a turn", async () => {
	const root = await startRoot();
	writeFileSync(join(root.cwd, "run.js"), "return [await tools.read({ path: 'note.txt' }), args, await agent().send('hi')]");
	await root.session.prompt("/program run.js hello  world");
	const message = root.session.messages.at(-1);
	assert.equal(message.customType, "pi-agents-program-run");
	assert.match(textOf(message.content), /^Ran `\/program run.js hello  world`/);
	assert.match(textOf(message.content), /\["note","hello  world","answer:hi"\]$/);
	assert.equal(root.session.messages.some((entry) => entry.role === "assistant"), false);
	await root.close();
});

test("a background Program runs on after run returns and notifies its caller with its result", async () => {
	const root = await startRoot();
	const id = idOf(await root.text({ action: "run", background: true, code: "await tools.read({ path: 'note.txt' }); return 'done'" }));
	await until(() => root.messages.some((message) => message.startsWith(`<program-result id="${id}" status="succeeded">`) && message.includes("done")), "notification");
	assert.equal(await root.text({ action: "wait", timeout: 10 }), "Nothing to wait for.");
	assert.match(await root.text({ action: "list" }), new RegExp(`^${id}  succeeded$`));
	const { details } = await root.call({ action: "list" });
	assert.deepEqual([details.total, details.programs.map((program) => [program.id.startsWith(id), program.state])], [1, [[true, "succeeded"]]]);
	const past = await root.call({ action: "list", offset: 1 });
	assert.deepEqual([past.content[0].text, past.details], ["No Programs.", { total: 1, programs: [] }]);
	// The notification also carries the images of the result.
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
	const pictured = idOf(await root.text({ action: "run", background: true, code: `image("data:image/png;base64,${png}"); return 'pic'` }));
	const message = await notification(root.session, new RegExp(`^<program-result id="${pictured}" `));
	assert.deepEqual(message.content.filter((part) => part.type === "image").map((part) => part.data), [png]);
	// The result keeps the file with the output codemode truncated.
	const long = idOf(await root.text({ action: "run", background: true, code: 'return "abcdef ".repeat(20000)' }));
	const [result] = (await notification(root.session, new RegExp(`^<program-result id="${long}" `))).details.results;
	assert.ok(result.body.includes(`[Full output: ${result.fullOutputPath} `) && result.truncation === undefined);
	await root.close();
});

test("a wait delivers the notifications of the Agents it waits for as one when it ends", async () => {
	const root = await startRoot();
	await root.text({ action: "spawn", name: "a", message: "hold" }, "agent");
	await root.text({ action: "spawn", name: "b", message: "hold" }, "agent");
	await until(() => root.state.busy === 2, "both Agents busy");
	const waiting = root.text({ action: "wait", target: ["a", "b"], timeout: 60 }, "agent");
	await delay(300);
	root.state.hold.open();
	assert.equal(await waiting, "All awaited Agents have ended.");
	await root.session.waitForIdle();
	const [message, ...rest] = notificationsOf(root.session);
	assert.equal(rest.length, 0);
	assert.deepEqual(message.details.results.map(({ name, status, body }) => [name, status, body]).sort(), [["a", "completed", "answer:hold"], ["b", "completed", "answer:hold"]]);
	// The model takes in both results at once.
	assert.match(root.messages.at(-1), /^<agent-result name="(a|b)" [\s\S]*\n\n<agent-result name="(?!\1)(a|b)" /);
	// Collapsed, it shows each result as a line with its body below.
	assert.match(renderNotice(root.session, message).trimEnd(), /\n (a|b) \(\S+\)  completed\n   answer:hold\n (a|b) \(\S+\)  completed\n   answer:hold$/);
	await root.close();
});

test("a Program starts while two others wait on Agents, and the codemode worker limit stays as set", async () => {
	const root = await startRoot();
	const limit = process.env.PI_CODEMODE_MAX_WORKERS;
	try {
		for (let i = 0; i < 2; i++) await root.text({ action: "run", background: true, code: "return await agent().send('hold')" });
		await until(() => root.state.busy === 2, "held Agents");
		process.env.PI_CODEMODE_MAX_WORKERS = "2";
		const third = root.text({ action: "run", code: "return 'started'" });
		let settled = false;
		third.then(() => { settled = true; }, () => { settled = true; });
		await until(() => settled, "the third Program", 10000);
		assert.match(await third, /started$/);
		assert.equal(process.env.PI_CODEMODE_MAX_WORKERS, "2");
	} finally {
		if (limit === undefined) delete process.env.PI_CODEMODE_MAX_WORKERS;
		else process.env.PI_CODEMODE_MAX_WORKERS = limit;
		root.state.hold.open();
		await root.close();
	}
});

test("/tasks opens a background Program as its tool call shows in the foreground, also after the Session reopens", async () => {
	const root = await startRoot();
	const { details } = await root.call({ action: "run", background: true, code: "await tools.read({ path: 'note.txt' }); return 'done'" });
	await until(() => root.messages.some((message) => message.startsWith("<program-result ")), "notification");
	// The list picks the Program, whose viewer is rendered once.
	const view = (session) => openTasksViewer(session, `program:${details.id}`, (viewer) => stripVTControlCharacters(viewer.render(100).join("\n")), { rows: 40 });
	const file = root.sessionManager.getSessionFile();
	let live, restored;
	try {
		live = await view(root.session);
	} finally {
		await root.close();
	}
	const reopened = await startRoot({ cwd: root.cwd, sessionFile: file });
	try {
		restored = await view(reopened.session);
	} finally {
		await reopened.close();
	}
	for (const lines of [live, restored]) {
		assert.match(lines, /await tools\.read\(\{ path: 'note\.txt' \}\)/);
		assert.match(lines, /✓ read/);
		assert.match(lines, /\n done/);
	}
});

test("a Program's Agent calls show beside its tool calls, and its result names the calls its end cut off or that preceded its failure", async () => {
	const root = await startRoot();
	const completed = await root.call({ action: "run", code: "const answer = await agent({ name: 'reviewer' }).send('one'); tools.read({ path: 'note.txt' }); agent({ name: 'slow' }).send('hold'); return answer" });
	assert.deepEqual(completed.details.calls.map((call) => [call.name, call.status]), [["agent reviewer", "ok"], ["read", "cancelled"], ["agent slow", "cancelled"]]);
	assert.match(textOf(completed.content), /answer:one\n\nCalls still running when the script returned were cancelled.*: read, agent slow$/);
	// A Program without Agent calls names a cut-off tool call too.
	assert.match(textOf((await root.call({ action: "run", code: "tools.read({ path: 'note.txt' }); return 'early'" })).content), /early\n\nCalls still running.*: read$/);
	const failed = await root.call({ action: "run", code: "agent({ name: 'slow' }).send('hold'); throw new Error('boom')" });
	assert.match(textOf(failed.content), /\n\nAgent calls made before the script ended.*: agent slow \(cancelled\)$/);
	root.state.hold.open();
	await root.close();
});

test("stop and timeout stop background Programs", async () => {
	const root = await startRoot();
	const loop = "while (true) await tools.read({ path: 'note.txt' })";
	const stopped = idOf(await root.text({ action: "run", background: true, code: loop }));
	const timedOut = idOf(await root.text({ action: "run", background: true, code: loop, timeout: 0.2 }));
	const spinning = idOf(await root.text({ action: "run", background: true, code: "while (true) {}" }));
	// Only the Program that timed out notifies its caller.
	const notified = (message) => message.startsWith("<program-result ");
	await until(() => root.messages.some((message) => message.startsWith(`<program-result id="${timedOut}" status="failed">`)), "timeout notification");
	await root.text({ action: "stop", target: stopped });
	await root.text({ action: "stop", target: spinning });
	await root.session.waitForIdle();
	assert.equal(await root.text({ action: "wait", target: [stopped, timedOut, spinning], timeout: 10 }), "Nothing to wait for.");
	const listed = await root.text({ action: "list" });
	for (const id of [stopped, spinning]) assert.match(listed, new RegExp(`^${id}  cancelled$`, "m"));
	assert.match(listed, new RegExp(`^${timedOut}  failed$`, "m"));
	// Collapsed, a notification shows its result as a line with its output below.
	const message = await notification(root.session, new RegExp(`^<program-result id="${timedOut}" `));
	assert.match(renderNotice(root.session, message), new RegExp(`\n Program ${timedOut}  failed  [\\d.]+s\n   Script error:\n`));
	assert.deepEqual(root.messages.filter(notified).map((message) => message.split('"')[1]), [timedOut]);
	await root.close();
});

test("a foreground run still running after the threshold moves to the background, notifies its caller, and keeps its timeout", async () => {
	const root = await startRoot({ mode: "rpc" });
	const moved = await root.call({ action: "run", code: "await tools.read({ path: 'note.txt' }); return await agent().send('hold')" });
	const [, id] = /^Program (\S+) moved to the background\.$/.exec(textOf(moved.content));
	assert.deepEqual(Object.keys(moved.details), ["id"]);
	assert.ok(moved.details.id.startsWith(id));
	assert.match(await root.text({ action: "list" }), new RegExp(`^${id}  running$`));
	root.state.hold.open();
	await notification(root.session, new RegExp(`^<program-result id="${id}" status="succeeded">\\n[\\s\\S]*answer:hold`));
	const timedOut = /^Program (\S+) moved/.exec(await root.text({ action: "run", code: "while (true) await tools.read({ path: 'note.txt' })", timeout: 1 }))[1];
	await notification(root.session, new RegExp(`^<program-result id="${timedOut}" status="failed">`));
	await root.close();
});

test("the hooks of a call started before the move follow the Program's signal after it", async (t) => {
	const { root, hooks } = await startHookedRoot(t, { holdMs: 5000, mode: "rpc" });
	const id = /^Program (\S+) moved/.exec(await root.text({ action: "run", code: "await tools.read({ path: 'note.txt' })" }))[1];
	await root.text({ action: "stop", target: id });
	assert.equal(hooks.calls[0].aborted, true);
});

test("a hook's ctx.abort() in a foreground run aborts the caller's turn until the run moves", async (t) => {
	const { root } = await startHookedRoot(t, { mode: "rpc" });
	await root.call({ action: "run", code: "await tools.read({ path: 'abort.txt' }); return 'unreachable'" });
	await root.session.waitForIdle();
	// The caller's turn is aborted, so the reply after the tool result fails.
	assert.match(root.session.messages.at(-1).errorMessage, /aborted/);
});

test("/program and pi -p runs stay in the foreground past the threshold", async () => {
	const code = "const end = Date.now() + 1000; while (Date.now() < end) await tools.read({ path: 'note.txt' }); return 'stayed'";
	const printing = await startRoot();
	assert.match(await printing.text({ action: "run", code }), /\nstayed$/);
	await printing.close();
	const root = await startRoot({ mode: "rpc" });
	writeFileSync(join(root.cwd, "run.js"), code);
	await root.session.prompt("/program run.js");
	assert.match(textOf(root.session.messages.at(-1).content), /\nstayed$/);
	await root.close();
});

test("a background Program's calls keep distinct IDs across turns, and their hooks follow the Program's signal", async (t) => {
	const { root, hooks } = await startHookedRoot(t, { holdMs: 80 });
	const id = idOf(await root.text({ action: "run", background: true, code: "for (let i = 0; i < 4; i++) await tools.read({ path: 'note.txt' }); return 'done'" }));
	// A caller turn that is aborted while a foreground Program and the background one call tools.
	const turn = root.call({ action: "run", code: "await tools.read({ path: 'foreground.txt' }); return 'fg'" });
	const foreground = await until(() => hooks.calls.find((call) => call.path === "foreground.txt"), "foreground call");
	await root.session.abort();
	await turn;
	assert.equal(foreground.aborted, true);
	await root.text({ action: "wait", target: id, timeout: 10 });
	await notification(root.session, new RegExp(`^<program-result id="${id}" status="succeeded">[\\s\\S]*done\n</program-result>$`));
	const background = hooks.calls.filter((call) => call.path === "note.txt");
	assert.equal(background.length, 4);
	assert.equal(new Set(background.map((call) => call.id)).size, 4);
	assert.ok(background.every((call) => call.signal && !call.aborted));
	// Stopping the Program aborts the signal its hooks see.
	hooks.calls.length = 0;
	hooks.holdMs = 5000;
	const stopped = idOf(await root.text({ action: "run", background: true, code: "await tools.read({ path: 'note.txt' })" }));
	await until(() => hooks.calls.length, "hook call");
	await root.text({ action: "stop", target: stopped });
	assert.equal(hooks.calls[0].aborted, true);
	// ctx.abort() in a hook stops the Program, not the caller's turn.
	hooks.holdMs = 80;
	const aborted = idOf(await root.text({ action: "run", background: true, code: "await tools.read({ path: 'note.txt' }); await tools.read({ path: 'abort.txt' }); return 'unreachable'" }));
	const caller = await root.call({ action: "run", code: "await tools.read({ path: 'note.txt' }); await tools.read({ path: 'note.txt' }); return 'fg'" });
	assert.match(textOf(caller.content), /fg$/);
	await root.text({ action: "wait", target: aborted, timeout: 10 });
	await notification(root.session, new RegExp(`^<program-result id="${aborted}" status="cancelled">`));
});

test("a Program returns once the tool calls its script left running have stopped", async (t) => {
	const { root, hooks } = await startHookedRoot(t, { holdMs: 300, ignoreAbort: true });
	const result = await root.call({ action: "run", code: "tools.read({ path: 'note.txt' }); return 'early'" });
	assert.equal(result.isError, undefined);
	assert.equal(hooks.calls[0].ended, true);
});

test("compaction lists the files of background Programs", async () => {
	const root = await startRoot({ settings: { compaction: { keepRecentTokens: 1 } } });
	const id = idOf(await root.text({ action: "run", background: true, code: "await tools.read({ path: 'note.txt' })" }));
	await root.text({ action: "wait", target: id, timeout: 10 });
	await root.text({ action: "list" });
	await root.session.compact();
	const compaction = root.sessionManager.getEntries().findLast((entry) => entry.type === "compaction");
	assert.deepEqual(compaction.details.readFiles, ["note.txt"]);
	await root.close();
});

test("a caller going offline stops its Programs, and is told of them in one write when it is loaded again", async () => {
	const root = await startRoot();
	const ids = [];
	for (let i = 0; i < 2; i++) ids.push(idOf(await root.text({ action: "run", background: true, code: "while (true) await tools.read({ path: 'note.txt' })" })));
	const file = root.sessionManager.getSessionFile();
	// As the Session was while they ran, when its process is killed.
	const killed = join(root.cwd, "killed.jsonl");
	copyFileSync(file, killed);
	await root.close();
	const reopened = await startRoot({ cwd: root.cwd, sessionFile: file });
	assert.equal(await reopened.text({ action: "wait", target: ids[0], timeout: 10 }), "Nothing to wait for.");
	assert.match(await reopened.text({ action: "list" }), new RegExp(`^${ids[1]}  failed\n${ids[0]}  failed$`));
	assert.match(programResult(reopened, ids[0]), /Interrupted because you went offline\./);
	const offline = "Interrupted because you went offline.";
	const [reported, ...others] = notificationsOf(reopened.session);
	assert.equal(others.length, 0);
	assert.equal(textOf(reported.content), ids.map((id) => `<program-result id="${id}" status="failed">\n${offline}\n</program-result>`).join("\n\n"));
	assert.equal(reported.details.delivery, "write");
	assert.equal(reopened.session.isStreaming, false);
	await reopened.close();
	// It is told once.
	const again = await startRoot({ cwd: root.cwd, sessionFile: file });
	assert.equal(notificationsOf(again.session).length, 1);
	await again.close();
	const restarted = await startRoot({ cwd: root.cwd, sessionFile: killed });
	assert.equal(textOf(notificationsOf(restarted.session)[0].content), textOf(reported.content));
	await restarted.close();
});

test("a timed-out Program whose notification a wait held keeps its timeout result after shutdown", async () => {
	const root = await startRoot();
	const loop = "while (true) await tools.read({ path: 'note.txt' })";
	const running = idOf(await root.text({ action: "run", background: true, code: loop }));
	const timedOut = idOf(await root.text({ action: "run", background: true, code: loop, timeout: 0.5 }));
	const owner = root.owner();
	const waiting = root.text({ action: "wait", target: [timedOut, running], timeout: 10 }).catch(() => {});
	await until(() => owner.programs.list().some((record) => record.id.startsWith(timedOut) && record.state === "failed"), "timed out");
	assert.equal(notificationsOf(root.session).length, 0);
	const file = root.sessionManager.getSessionFile();
	await root.close();
	await waiting;
	const reopened = await startRoot({ cwd: root.cwd, sessionFile: file });
	const [reported] = notificationsOf(reopened.session);
	const content = textOf(reported.content);
	assert.match(content, new RegExp(`<program-result id="${timedOut}" status="failed">\\nScript failed[\\s\\S]*?timed out[\\s\\S]*?</program-result>`));
	assert.match(content, new RegExp(`<program-result id="${running}" status="failed">\\nInterrupted because you went offline\\.\\n</program-result>`));
	await reopened.close();
});

test("a timed-out Program still cleaning up during shutdown keeps its timeout result after restart", async () => {
	const root = await startRoot();
	const timedOut = idOf(await root.text({ action: "run", background: true, code: "await agent({ name: 'slow' }).send('stuck')", timeout: 0.5 }));
	const owner = root.owner();
	const record = owner.programs.list().find((entry) => entry.id.startsWith(timedOut));
	await until(() => root.state.busy === 1, "agent stuck");
	await until(() => owner.programs.view(record.id)?.result?.details?.calls?.some((call) => call.status === "cancelled"), "timed out and cleaning up");
	assert.equal(record.state, "running");
	const file = root.sessionManager.getSessionFile();
	const closing = root.close();
	root.state.hold.open();
	await closing;
	const reopened = await startRoot({ cwd: root.cwd, sessionFile: file });
	const [reported] = notificationsOf(reopened.session);
	assert.match(textOf(reported.content), new RegExp(`<program-result id="${timedOut}" status="failed">\\nScript failed[\\s\\S]*?timed out[\\s\\S]*?</program-result>`));
	await reopened.close();
});

test("agent() gives each Agent a UUIDv7 Session ID of the time it was made", async (t) => {
	const root = await startRoot();
	t.after(() => root.close());
	const before = Date.now();
	const result = await root.text({ action: "run", code: "const all = Array.from({ length: 5 }, () => agent()); await Promise.all(all.map((a) => a.send('hello'))); return all.map((a) => a.id)" });
	const after = Date.now();
	const ids = JSON.parse(result.slice(result.indexOf("Output:\n") + 8));
	assert.equal(new Set(ids).size, 5);
	for (const id of ids) {
		assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
		const time = parseInt(id.replace(/-/g, "").slice(0, 12), 16);
		assert.ok(time >= before && time <= after, id);
	}
});

test("agent() IDs made in the same millisecond differ, and each has the time it was made", async () => {
	const created = [], times = [1_766_000_000_000, 1_766_000_000_000, 1_766_000_065_536];
	let calls = 0;
	const context = vm.createContext({ Date: { now: () => times[calls++] }, __agent: { create: async (id) => { created.push(id); }, send: async () => {}, interrupt: async () => {} } });
	// A script's own Date and Math do not reach the generator.
	const ids = await vm.runInContext(`(async () => { ${withAgentPrefix("const Date = 1, Math = 2; return [agent().id, agent().id, agent().id];")} })()`, context);
	assert.deepEqual(created, [...ids]);
	assert.equal(new Set(ids).size, 3);
	for (const [i, id] of ids.entries()) {
		assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
		assert.equal(parseInt(id.replace(/-/g, "").slice(0, 12), 16), times[i]);
	}
});

test("agent() handles return answers and submitted values, and schema inputs fail without a valid submission after a reminder", async () => {
	const root = await startRoot();
	const schema = "{ type: 'object', properties: { n: { type: 'number' } }, required: ['n'] }";
	const result = await root.text({ action: "run", code: `
		const a = agent({ name: 'w' });
		const b = agent();
		const answers = await Promise.all([a.send('hello'), b.send('submit:{"n":"x"}|{"n":2}', { schema: ${schema} })]);
		const errors = [];
		answers.push(await agent().send('late:{"n":3}', { schema: ${schema} }));
		try { await a.send('submit:{"m":1}', { schema: ${schema} }); } catch (error) { errors.push(error.message); }
		return { names: [a.name, b.name], answers, errors };
	` });
	const value = JSON.parse(result.slice(result.indexOf("Output:\n") + 8));
	assert.deepEqual(value.names, ["w", "agent-1"]);
	assert.deepEqual(value.answers, ["answer:hello", { n: 2 }, { n: 3 }]);
	assert.match(value.errors[0], /without calling submit_result\.$/);
	// The final answer goes to the Program, a submitted value instead of it.
	const header = (body) => root.state.inputs.find((input) => input.includes(`\n${body}`)).split("\n")[0];
	assert.match(header("hello"), / note="The sender receives your final answer; do not also send it">$/);
	assert.doesNotMatch(header("late:{\"n\":3}"), / note=/);
	await root.close();
});

test("program, agent(), and send() name the parameters a call lacks or does not take", async (t) => {
	const root = await startRoot();
	t.after(() => root.close());
	const fails = (args) => root.text(args).then((text) => assert.fail(text), (error) => error.message);
	assert.equal(await fails({ action: "run" }), "`code` is required for `run`.");
	assert.equal(await fails({ action: "run", code: "return 1", limit: 1 }), "`limit` is only valid for `list`.");
	assert.equal(await fails({ action: "wait", code: "x" }), "`code` is only valid for `run`.");
	assert.equal(await fails({ action: "list", timeout: 10, target: "x" }), "`timeout` is only valid for `run` and `wait`. `target` is only valid for `wait` and `stop`.");
	assert.equal(await fails({ action: "wait", timeout: 5 }), "`timeout` must be between 10 and 3600 seconds for `wait`.");
	assert.equal(await fails({ action: "stop" }), "`target` is required for `stop`.");
	assert.equal(await fails({ action: "stop", target: ["a", "b"] }), "`target` must name one Program for `stop`.");
	assert.equal(await fails({ action: "stop", target: "nothing" }), "No Program matches \"nothing\". Use `list` to find Programs.");
	const result = await root.text({ action: "run", code: `
		const errors = [];
		const tryAll = async (calls) => { for (const call of calls) try { await call(); } catch (error) { errors.push(error.message); } };
		await tryAll([{ name: ' ' }, { cwd: 1 }, { context: 'x' }, { model: 1 }, { thinkingLevel: 'x' }].map((options) => () => agent(options).send('x')));
		const a = agent();
		await tryAll([[' '], ['x', { deliverAs: 'x' }], ['x', { deliverAs: 'steer', schema: true }], ['x', { schema: 1 }], ['x', { timeout: -1 }]].map((args) => () => a.send(...args)));
		return errors;
	` });
	assert.deepEqual(JSON.parse(result.slice(result.indexOf("Output:\n") + 8)), [
		"`name` must be a non-empty string for `agent()`.",
		"`cwd` must be a string for `agent()`.",
		"`context` must be `fresh` or `fork` for `agent()`.",
		"`model` must be provider/modelId for `agent()`.",
		"`thinkingLevel` must be one of `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max` for `agent()`.",
		"`message` must be a non-empty string for `send()`.",
		"`deliverAs` must be `followUp`, `steer`, or `write` for `send()`.",
		"`schema` is only valid when `deliverAs` is `followUp`.",
		"`schema` must be a JSON Schema object or boolean for `send()`.",
		"`timeout` must be a positive number of seconds for `send()`.",
	]);
});

test("a send() timeout aborts only that input, whether running or queued, and the Agent stays usable", async () => {
	const root = await startRoot({ limits: { maxConcurrent: 1 } });
	const result = await root.text({ action: "run", code: `
		const a = agent({ name: 'a' }), b = agent({ name: 'b' });
		const errors = [];
		const running = a.send('hold', { timeout: 0.5 }).catch((error) => errors.push(error.message));
		try { await b.send('queued', { timeout: 0.2 }); } catch (error) { errors.push(error.message); }
		await running;
		try { await a.send('x', { deliverAs: 'steer', timeout: 1 }); } catch (error) { errors.push(error.message); }
		return { errors, answers: [await a.send('again'), await b.send('again')] };
	` });
	const value = JSON.parse(result.slice(result.indexOf("Output:\n") + 8));
	assert.match(value.errors[0], /^Agent b \(\S+\) timed out after 0\.2 seconds\.$/);
	assert.match(value.errors[1], /^Agent a \(\S+\) timed out after 0\.5 seconds\.$/);
	assert.equal(value.errors[2], "`timeout` is only valid when `deliverAs` is `followUp`.");
	assert.deepEqual(value.answers, ["answer:again", "answer:again"]);
	await root.close();
});

test("an aborted Agent is not woken when its own Agent ends", async () => {
	const root = await startRoot();
	const calls = [{ action: "spawn", name: "b", message: "hold" }, { action: "wait", target: "b", timeout: 3600 }];
	await root.call({ action: "spawn", name: "a", message: `calls:${JSON.stringify(calls)}` }, "agent");
	const states = async () => Object.fromEntries((await root.call({ action: "list" }, "agent")).details.agents.map((agent) => [agent.name, agent.state]));
	await until(async () => (await states()).a === "waiting", "a waits for b");
	await root.text({ action: "interrupt", target: "a" }, "agent");
	root.state.hold.open();
	await until(async () => (await states()).b === "idle", "b ends");
	await delay(500);
	assert.deepEqual(root.state.inputs.filter((input) => input.startsWith('<agent-result name="b" ')), []);
	assert.equal((await states()).a, "idle");
	await root.close();
});

test("a Program's Agents are invisible to the caller, count toward its limit, and are aborted when it stops", async () => {
	const root = await startRoot({ limits: { maxConcurrent: 2, maxOutstanding: 2 } });
	const waitBusy = async (count) => {
		await until(() => root.state.busy >= count, `${count} busy Agents`);
		assert.equal(root.state.busy, count);
	};
	assert.match(await root.text({ action: "spawn", name: "outside", message: "hold" }, "agent"), /^Agent outside \(\S+\) started\.$/);
	await waitBusy(1);
	const id = idOf(await root.text({ action: "run", background: true, code: `
		const a = agent(), b = agent();
		const held = a.send('hold');
		try { await b.send('x'); } catch (error) { text(error.message); }
		await held;
	` }));
	await waitBusy(2);
	// Other roots may be listed; the Program's Agents share the caller's cwd.
	assert.match(await root.text({ action: "list", query: root.cwd }, "agent"), /^outside \(\S+\)  running  faux\/model  \S+\n  .+  input: hold$/);
	await root.text({ action: "stop", target: id });
	assert.match(programResult(root, id), /Input rejected: 2 inputs have not ended/);
	await root.close();
});

test("a Program whose Agent does not stop reports the abandoned work as an error", async () => {
	const root = await startRoot();
	const id = idOf(await root.text({ action: "run", background: true, code: "await agent().send('stuck')" }));
	await until(() => root.state.busy === 1, "stuck Agent busy");
	await assert.rejects(root.text({ action: "stop", target: id }), /did not stop within the timeout/);
	assert.match(programResult(root, id), /Cleanup error/);
	root.state.hold.open();
	await root.close();
});

test("a background Program keeps its caller's tree busy until it ends, and the user sees its Agents under it and what they cost", async () => {
	const root = await startRoot({ extensions: [TREE_EXTENSION] });
	const { treeIdle, panelLines, ownedEntries } = globalThis.piAgentsTree;
	const self = root.owner();
	const id = idOf(await root.text({ action: "run", background: true, code: `
		await agent({ name: 'inner' }).send('hold');
		while (true) await tools.read({ path: 'note.txt' });
	` }));
	await until(() => root.state.busy === 1, "inner Agent busy");
	const [program, inner] = panelLines(self).slice(1);
	// Before any reply, the Program has no cost to show.
	assert.match(program, new RegExp(`Program ${id}  running  \\d+s$`));
	assert.match(inner, /^ {4}Agent inner \(\S+\)  running/);
	assert.deepEqual(ownedEntries(self).map((entry) => entry.name), ["inner"]);
	// After its Agent answers, the Program only calls tools, and the tree stays busy.
	root.state.hold.open();
	await until(() => panelLines(self).length === 2, "inner Agent idle");
	// The faux model has no price; the ended turn's reply still counts toward the Program.
	assert.match(panelLines(self)[1], /  [1-9][\d.]*k? tok$/);
	assert.equal(treeIdle(self.rootId), false);
	await root.text({ action: "stop", target: id });
	await root.session.waitForIdle();
	assert.equal(treeIdle(self.rootId), true);
	assert.deepEqual(panelLines(self), []);
	await root.close();
});

test("a child Agent's Programs show under it: in the panel while they have live work, and in the task viewer while they run in the background", async () => {
	const root = await startRoot({ extensions: [TREE_EXTENSION] });
	const { nodes, panelLines, ownedEntries } = globalThis.piAgentsTree;
	const self = root.owner();
	const spawn = (name, background) => root.text({ action: "spawn", name, message: `program:${JSON.stringify({ action: "run", background, code: "await agent({ name: 'inner' }).send('hold')" })}` }, "agent");
	await spawn("fore", false);
	await until(() => root.state.busy === 1, "inner Agent busy");
	const [header, fore, program, inner] = panelLines(self);
	assert.equal(header, "Tasks (2 live, /tasks to view)");
	assert.match(fore, /^  Agent fore \(\S+\)  (running|waiting)/);
	assert.match(program, /^ {4}Program \S+  running/);
	assert.match(inner, /^ {6}Agent inner \(\S+\)  running/);
	await spawn("back", true);
	await until(() => root.state.busy === 2, "second inner Agent busy");
	pi.initTheme("dark");
	let labels;
	const listTasks = () => openTasks(root.session, async (factory) => {
		labels = factory({}, plainTheme, { matches: () => false }, () => {}).items.map((item) => item.label);
	});
	await listTasks();
	assert.ok(labels.some((label) => /^Program \S+ ‹ back$/.test(label)), labels.join("\n"));
	assert.ok(!labels.some((label) => /^Program \S+ ‹ fore$/.test(label)), labels.join("\n"));
	root.state.hold.open();
	await root.text({ action: "wait", target: "fore", timeout: 10 }, "agent");
	// An ended Program of another Agent is no longer listed.
	const back = nodes.get(ownedEntries(self).find((entry) => entry.name === "back").id);
	await until(() => back.programs.list()[0].state !== "running", "back's Program ended");
	await listTasks();
	assert.ok(!labels.some((label) => label.startsWith("Program ")), labels.join("\n"));
	await root.close();
});

test("an owned Agent is waiting while its wait blocks on its own Agent, and list and the viewer show each Agent's latest activity", async () => {
	const root = await startRoot({ extensions: [TREE_EXTENSION] });
	const { ownedEntries, latestActivity } = globalThis.piAgentsTree;
	const self = root.owner();
	const calls = [{ action: "spawn", name: "inner", message: "hold" }, { action: "wait", target: "inner", timeout: 60 }];
	await root.text({ action: "spawn", name: "outer", message: `calls:${JSON.stringify(calls)}` }, "agent");
	const entry = (name) => ownedEntries(self).find((entry) => entry.name === name);
	const state = (name) => entry(name)?.state;
	const activity = (name) => latestActivity(entry(name)?.sessionFile)?.text;
	await until(() => state("outer") === "waiting", "outer Agent waiting");
	assert.equal(state("inner"), "running");
	assert.equal(activity("outer"), 'agent(action="wait", target="inner", timeout=60)');
	assert.match(await root.text({ action: "list", query: "" }, "agent"), /outer \(\S+\)  waiting .*\n  \S+ \S+  agent\(action="wait", target="inner", timeout=60\)\n/);
	assert.equal(activity("inner"), "hold");
	root.state.hold.open();
	assert.equal(await root.text({ action: "wait", target: "outer", timeout: 10 }, "agent"), "All awaited Agents have ended.");
	// The inner Agent's notification follows the outer one's wait in the same turn, which answers it.
	await notification(root.session, /^<agent-result name="outer" [^>]*>\nanswer:answer:hold\n<\/agent-result>$/);
	assert.equal(state("outer"), "idle");
	assert.equal(activity("outer"), "answer:answer:hold");
	await root.close();
});

test("a root whose turn ended is waiting while an Agent in its tree has live work", async () => {
	const root = await startRoot({ extensions: [TREE_EXTENSION] });
	const { treeEntries } = globalThis.piAgentsTree;
	const self = root.owner();
	const rootState = () => treeEntries(self.scopeId)[0].state;
	await root.text({ action: "spawn", name: "inner", message: "hold" }, "agent");
	assert.equal(self.busy(), false);
	assert.equal(rootState(), "waiting");
	root.state.hold.open();
	await root.text({ action: "wait", target: "inner", timeout: 10 }, "agent");
	await until(() => rootState() === "idle", "root idle");
	await root.close();
});

test("an owned Agent gives up its slot while its foreground Program waits for an Agent under it", async () => {
	const root = await startRoot({ limits: { maxConcurrent: 1, maxOutstanding: 2 } });
	const run = { action: "run", code: "return await agent().send('inner')" };
	await root.text({ action: "spawn", name: "outer", message: `program:${JSON.stringify(run)}` }, "agent");
	await root.text({ action: "wait", target: "outer", timeout: 10 }, "agent");
	await notification(root.session, /^<agent-result name="outer" [^>]*>\n[\s\S]*answer:inner\n<\/agent-result>$/);
	await root.close();
});

test("each of a Program's Agents sees only itself and the Agents under it", async () => {
	const root = await startRoot();
	const result = await root.text({ action: "run", code: `
		const a = agent({ name: 'alpha' }), b = agent({ name: 'beta' });
		await b.send('hello');
		return [
			await a.send('call:{"action":"list"}'),
			await a.send('call:{"action":"send","target":"beta","message":"hi"}'),
		];
	` });
	const [list, send] = JSON.parse(result.slice(result.indexOf("Output:\n") + 8));
	assert.equal(list, "No matching Agents.");
	assert.match(send, /^No visible Agent matches "beta"/);
	await root.close();
});

test("an input to a Program's Agent from an Agent under it runs as one of the Program's inputs", async () => {
	const root = await startRoot({ extensions: [TREE_EXTENSION] });
	const { nodes, deliver, treeEntries, ownedEntries } = globalThis.piAgentsTree;
	const self = root.owner();
	const id = idOf(await root.text({ action: "run", background: true, code: "await agent({ name: 'alpha' }).send('one'); while (true) await tools.read({ path: 'note.txt' })" }));
	await until(() => ownedEntries(self).some((entry) => entry.name === "alpha" && entry.state === "idle"), "alpha answered");
	const alpha = ownedEntries(self).find((entry) => entry.name === "alpha");
	// Its own Agents see it at the head of its scope.
	deliver({ id: "beta" }, treeEntries(alpha.id)[0], "followUp", "hold");
	await until(() => root.state.busy === 1, "alpha holds the input");
	assert.equal(nodes.get(alpha.ownerId).agents.counts(alpha.id).state, "running");
	root.state.hold.open();
	await root.text({ action: "stop", target: id });
	await root.close();
});

test("codemode.mode decides whether program lists the direct tools or they keep their own declarations", async () => {
	const declared = async (root) => {
		await root.session.prompt("hello");
		return Object.fromEntries(root.state.declared.map((tool) => [tool.name, tool.description]));
	};
	// Pi 1.9.0 lists the tools scripts can call in a system prompt section, as `program`'s; earlier releases in its description.
	const section = major > 1 || minor >= 9;
	const on = await startRoot();
	const readDescription = on.session.getAllTools().find((tool) => tool.name === "read").description;
	let tools = await declared(on);
	assert.deepEqual(Object.keys(tools).sort(), ["agent", "program", "read"]);
	assert.ok(tools.read.startsWith(readDescription) && tools.read.length > readDescription.length);
	assert.ok(!tools.program.includes(readDescription));
	assert.ok(!on.state.system.includes(readDescription));
	assert.ok(!tools.program.includes("Run JavaScript that calls other tools."));
	assert.ok(!tools.program.includes("Run JavaScript code to orchestrate/compose tool calls"));
	assert.ok(tools.program.includes("Agent API:"));
	await on.close();
	const only = await startRoot({ settings: { codemode: { mode: "only" } } });
	tools = await declared(only);
	assert.deepEqual(Object.keys(tools), ["program"]);
	assert.ok(!tools.program.includes("Run JavaScript that calls other tools."));
	if (section) {
		assert.ok(!tools.program.includes(readDescription));
		assert.ok(only.state.system.includes(readDescription));
		// An owned Agent's own section lists them too.
		await only.text({ action: "spawn", name: "child", message: "hi" }, "agent");
		await only.text({ action: "wait", target: "child", timeout: 10 }, "agent");
		assert.ok(only.state.agentSystem.includes(readDescription));
	} else {
		assert.ok(tools.program.includes(readDescription));
		assert.ok(tools.program.indexOf("Agent API:") < tools.program.indexOf("Nested tools:"));
	}
	await only.close();
});

test("MCP activates program, and a Program waits for the MCP server its code names", async () => {
	process.env.PI_AGENTS_TEST_MCP_DELAY = "300";
	const cwd = mkdtempSync(join(agentDir, "cwd-"));
	const route = (context) => context.messages.at(-1).role === "toolResult"
		? ai.fauxAssistantMessage("done")
		: ai.fauxAssistantMessage(ai.fauxToolCall("program", { action: "run", code: "return (await tools.mcp__echo__shout({ text: 'hi' })).content[0].text" }));
	const session = await createSession({
		cwd, route, sessionManager: pi.SessionManager.inMemory(cwd),
		extensionFactories: builtinExtensions("codemode", "mcp"),
		extensions: ["builtin:codemode", "builtin:mcp", EXTENSION, fixture("mcp-extension.mjs")],
	});
	await session.bindExtensions({ mode: "interactive", uiContext: noopUiContext() });
	delete process.env.PI_AGENTS_TEST_MCP_DELAY;
	assert.ok(session.getActiveToolNames().includes("program"));
	assert.ok(!session.getActiveToolNames().includes("codemode"));
	assert.ok(!session.getAllTools().some((tool) => tool.name === "mcp__echo__shout"));
	await session.prompt("shout");
	assert.match(textOf(session.messages.findLast((message) => message.role === "toolResult").content), /HI$/);
	await closeSession(session);
});

test("owned Agents reach their owner's MCP tools as the owner does, over the owner's connections", async () => {
	const servers = fixture("mcp-servers.mjs");
	// The Agent's own extensions register the same servers, which stay unconnected.
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ "pi-agents": { extensions: [servers] } }));
	const cwd = mkdtempSync(join(agentDir, "cwd-"));
	const section = (messages) => messages.filter((message) => message.role === "system").reduce((current, message) => message.sections && "mcp_servers" in message.sections ? message.sections.mcp_servers : current, undefined);
	const code = `
		const out = [];
		for (const name of ['mcp__alpha__shout', 'mcp__alpha__loud', 'mcp__beta__whisper']) out.push((await tools[name]({ text: name })).content[0].text);
		out.push((await searchTools('whisper')).map((tool) => tool.name).join());
		return out.join(' ');
	`;
	const child = {};
	// The root asks a Program's Agent, which asks one of its own; that one reaches the tools.
	const route = (context) => {
		const messages = context.messages;
		const results = messages.filter((message) => message.role === "toolResult").map((message) => textOf(message.content));
		const first = textOf(messages.find((message) => message.role === "user").content);
		if (!first.startsWith("<agent-message ") || bodyOf(first) === "nest") {
			return results.length === 0
				? ai.fauxAssistantMessage(ai.fauxToolCall("program", { action: "run", code: `return await agent().send('${first.startsWith("<agent-message ") ? "mcp" : "nest"}')` }))
				: ai.fauxAssistantMessage(results[0]);
		}
		if (results.length === 0) {
			child.declared = messages.filter((message) => message.role === "system").flatMap((message) => message.toolsAdded ?? []).map((tool) => tool.name);
			child.section = section(messages);
			return ai.fauxAssistantMessage(ai.fauxToolCall("program", { action: "run", code }));
		}
		if (results.length === 1) return ai.fauxAssistantMessage(ai.fauxToolCall("tool_search", { query: "whisper" }));
		return ai.fauxAssistantMessage(results.join("\n"));
	};
	const session = await createSession({
		cwd, route, sessionManager: pi.SessionManager.create(cwd, join(cwd, "sessions")), tools: ["+agent", "+program"],
		extensionFactories: builtinExtensions("codemode", "tool_search", "mcp"),
		extensions: ["builtin:codemode", "builtin:tool_search", "builtin:mcp", EXTENSION, servers],
	});
	await session.bindExtensions({ mode: "print" });
	await until(() => ["mcp__alpha__shout", "mcp__beta__whisper"].every((name) => session.getAllTools().some((tool) => tool.name === name)), "servers connected");
	await session.prompt("go");
	const result = textOf(session.messages.findLast((message) => message.role === "toolResult").content);
	assert.match(result, /MCP__ALPHA__SHOUT MCP__ALPHA__LOUD MCP__BETA__WHISPER mcp__beta__whisper\nLoaded 1 tool/);
	// The Agent declares what its owner declares: `loud`, and `tool_search` for `beta`, but no codemode or deferred tool.
	assert.deepEqual(["program", "tool_search", "mcp__alpha__loud", "mcp__alpha__shout", "mcp__beta__whisper"].map((name) => child.declared.includes(name)), [true, true, true, false, false]);
	assert.ok(child.section.includes("alpha"));
	assert.equal(child.section, section(session.messages));
	assert.equal(execFileSync("pgrep", ["-P", String(process.pid), "-f", "mcp-server.mjs 0 "], { encoding: "utf8" }).trim().split("\n").length, 2);
	await closeSession(session);
});

test("owned Agents drop MCP tools moved off direct while keeping self-activated deferred tools", async () => {
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({}));
	const server = fixture("mcp-server.mjs");
	const cwd = mkdtempSync(join(agentDir, "cwd-"));
	const declaredOf = (messages) => {
		const tools = new Set();
		for (const message of messages) {
			if (message.role !== "system") continue;
			for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
			for (const tool of message.toolsAdded ?? []) tools.add(tool.name);
		}
		return tools;
	};
	let ownerPi;
	const declared = {};
	const route = (context) => {
		const messages = context.messages;
		const first = textOf(messages.find((message) => message.role === "user").content);
		const lastUserIndex = messages.findLastIndex((message) => message.role === "user");
		const lastUser = textOf(messages[lastUserIndex].content);
		const step = messages.slice(lastUserIndex + 1).filter((message) => message.role === "toolResult").length;
		if (!first.startsWith("<agent-message ")) {
			if (lastUser !== "first" && lastUser !== "second") return ai.fauxAssistantMessage("noted");
			if (step === 0) {
				const args = lastUser === "first"
					? { action: "spawn", name: "worker", message: "turn1" }
					: { action: "send", target: "worker", message: "turn2" };
				return ai.fauxAssistantMessage(ai.fauxToolCall("agent", args));
			}
			if (step === 1) return ai.fauxAssistantMessage(ai.fauxToolCall("agent", { action: "wait", target: "worker", timeout: 10 }));
			return ai.fauxAssistantMessage(textOf(messages.at(-1).content));
		}
		const body = bodyOf(lastUser);
		if (step === 0) {
			declared[body] = declaredOf(messages);
			return body === "turn1"
				? ai.fauxAssistantMessage(ai.fauxToolCall("tool_search", { query: "whisper" }))
				: ai.fauxAssistantMessage(ai.fauxToolCall("program", { action: "run", code: "return (await tools.mcp__alpha__loud({ text: 'still' })).content[0].text" }));
		}
		return ai.fauxAssistantMessage(textOf(messages.at(-1).content));
	};
	const session = await createSession({
		cwd, route, sessionManager: pi.SessionManager.create(cwd, join(cwd, "sessions")), tools: ["+agent", "+program"],
		extensionFactories: [
			...builtinExtensions("codemode", "tool_search", "mcp"),
			(ext) => {
				ownerPi = ext;
				ext.registerMcpServer("alpha", { command: process.execPath, args: [server, "0", "shout", "loud"], toolExposure: { loud: "direct" } });
				ext.registerMcpServer("beta", { command: process.execPath, args: [server, "0", "whisper"], exposure: "deferred" });
			},
		],
		extensions: ["builtin:codemode", "builtin:tool_search", "builtin:mcp", EXTENSION],
	});
	await session.bindExtensions({ mode: "print" });
	try {
		await until(() => ["mcp__alpha__loud", "mcp__beta__whisper"].every((name) => session.getAllTools().some((tool) => tool.name === name)), "servers connected");
		await session.prompt("first");
		assert.equal(declared.turn1.has("mcp__alpha__loud"), true);
		assert.equal(declared.turn1.has("mcp__beta__whisper"), false);

		ownerPi.registerMcpServer("alpha", { command: process.execPath, args: [server, "0", "shout", "loud"], toolExposure: { loud: "deferred" } });
		await until(() => session.getAllTools().find((tool) => tool.name === "mcp__alpha__loud")?.exposure === "deferred", "loud deferred");
		session.setActiveToolsByName(session.getActiveToolNames().filter((name) => name !== "mcp__alpha__loud"));

		await session.prompt("second");
		assert.equal(declared.turn2.has("mcp__alpha__loud"), false);
		assert.equal(declared.turn2.has("mcp__beta__whisper"), true);
		assert.match(textOf(notificationsOf(session).at(-1).content), /STILL/);
	} finally {
		await closeSession(session);
	}
});

test("a foreground run with an already-aborted signal aborts without running the script", async () => {
	const root = await startRoot();
	const ac = new AbortController();
	ac.abort(new Error("already aborted"));
	const result = await execTool(root.session, "program", { action: "run", code: "store('ran', true); return 'ok'" }, { id: "pre-aborted", signal: ac.signal });
	assert.equal(result.isError, true);
	assert.match(textOf(result.content), /\nCancelled by the user\.\n/);
	assert.match(await root.text({ action: "run", code: "return load('ran') ?? null" }), /null$/);
	await root.close();
});

test("an aborted foreground run whose cleanup crosses the background threshold does not move to the background", async () => {
	const root = await startRoot({ mode: "interactive" });
	const owner = root.owner();
	const ac = new AbortController();
	const running = execTool(root.session, "program", { action: "run", code: "await agent({ name: 'slow' }).send('stuck')" }, { id: "fg-abort", signal: ac.signal });
	await until(() => root.state.busy === 1, "agent stuck");
	ac.abort(new Error("cancelled"));
	await delay(700);
	root.state.hold.open();
	const result = await running;
	assert.equal(result.isError, true);
	assert.doesNotMatch(textOf(result.content), /moved to the background/);
	assert.deepEqual(owner.programs.list(), []);
	assert.deepEqual(notificationsOf(root.session), []);
	await root.close();
});

test("stop called while a completed background Program is cleaning up reports already ended and delivers the result", async (t) => {
	const { root, hooks } = await startHookedRoot(t, { holdMs: 400, ignoreAbort: true });
	const owner = root.owner();
	const id = idOf(await root.text({ action: "run", background: true, code: "tools.read({ path: 'note.txt' }); return 'finished'" }));
	const record = owner.programs.target(id).record;
	await until(() => hooks.calls[0]?.aborted === true, "completed and cleaning up");
	assert.equal(record.state, "running");
	const stopped = await root.call({ action: "stop", target: id });
	assert.equal(stopped.details.stopped, false);
	assert.match(textOf(stopped.content), /has already ended\.$/);
	assert.equal(record.state, "succeeded");
	const notice = await notification(root.session, new RegExp(`^<program-result id="${id}" status="succeeded">`));
	assert.match(textOf(notice.content), /finished/);
});

test("/program command and its agent() are aborted and awaited during session_shutdown", async () => {
	const root = await startRoot();
	const rootId = root.session.sessionManager.getSessionId();
	const runtime = globalThis[Symbol.for("pi-agents:runtime")];
	const treeNodes = () => [...runtime.nodes.values()].filter((node) => node.rootId === rootId);
	writeFileSync(join(root.cwd, "hang.js"), "await agent({ name: 'child' }).send('hold')");
	const running = root.session.prompt("/program hang.js");
	await until(() => root.state.busy === 1, "command agent running");
	assert.ok(treeNodes().length >= 2);
	await root.close();
	await running;
	assert.equal(treeNodes().length, 0);
});

test("Programs.restore preserves code after stop", async () => {
	const root = await startRoot();
	const code = "while (true) await tools.read({ path: 'note.txt' })";
	const id = idOf(await root.text({ action: "run", background: true, code }));
	assert.match(await root.text({ action: "stop", target: id }), /stopped\.$/);
	const file = root.sessionManager.getSessionFile();
	await root.close();
	const reopened = await startRoot({ cwd: root.cwd, sessionFile: file });
	const owner = reopened.owner();
	assert.equal(owner.programs.view(owner.programs.target(id).record.id).code, code);
	await reopened.close();
});

const nestedCalls = [{ action: "spawn", name: "grandchild", message: "hi" }, { action: "wait", target: "grandchild", timeout: 10 }];
/** The entries of each Session of the root's Agents. */
const agentSessions = (root) => {
	const dir = join(root.sessionManager.getSessionDir(), "subagents");
	return readdirSync(dir).map((file) => readJsonl(join(dir, file)));
};
const ownUsage = (entries) => entries.filter((entry) => entry.message?.role === "assistant").map((entry) => entry.message.usage);
const recordedUsage = (entries) => entries.filter((entry) => entry.type === "usage" && entry.kind === "subagent").map((entry) => entry.usage);
const sorted = (usages) => usages.map((usage) => JSON.stringify(usage)).sort();

test("usage of every Agent in a tree, Program Agents included, is recorded once in each Session above it", { skip: needsAppendUsage }, async (t) => {
	const root = await startRoot();
	t.after(root.close);
	await root.text({ action: "spawn", name: "child", message: `calls:${JSON.stringify(nestedCalls)}` }, "agent");
	await root.text({ action: "wait", target: "child", timeout: 10 }, "agent");
	await root.text({ action: "run", code: `return await agent().send(${JSON.stringify(`calls:${JSON.stringify(nestedCalls)}`)})` });
	const sessions = agentSessions(root);
	assert.equal(sessions.length, 4);
	const children = sessions.filter((entries) => recordedUsage(entries).length > 0);
	const grandchildren = sessions.filter((entries) => recordedUsage(entries).length === 0);
	assert.equal(grandchildren.length, 2);
	assert.deepEqual(sorted(children.flatMap(recordedUsage)), sorted(grandchildren.flatMap(ownUsage)));
	assert.deepEqual(sorted(recordedUsage(root.sessionManager.getEntries())), sorted(sessions.flatMap(ownUsage)));
});

test("usage of a turn an Agent's extension runs while the Agent starts is recorded in its owner's Session", { skip: needsAppendUsage }, async (t) => {
	const root = await startRoot({ limits: { extensions: [fixture("startup-turn-extension.mjs")] } });
	t.after(root.close);
	await root.text({ action: "spawn", name: "child", message: "hi" }, "agent");
	await root.text({ action: "wait", target: "child", timeout: 10 }, "agent");
	const sessions = agentSessions(root);
	assert.equal(sessions.length, 2);
	const recorded = sorted(recordedUsage(root.sessionManager.getEntries()));
	assert.equal(recorded.length, 5);
	assert.deepEqual(recorded, sorted(sessions.flatMap(ownUsage)));
});

/** Classifier models `t/a` and `t/b` for scripts, whose calls use 10 and 7 input and output tokens. */
function fakeClassifiers(session) {
	const registry = session.extensionRunner.modelRegistry;
	const getModelOfType = registry.getModelOfType.bind(registry);
	registry.getModelOfType = (type, provider, id) => type === "classifier" && provider === "t" ? { provider, id, name: id } : getModelOfType(type, provider, id);
	registry.classify = async (model) => {
		const n = model.id === "a" ? 10 : 7;
		return { stopReason: "stop", answers: {}, usage: { input: n, output: n, cacheRead: 0, cacheWrite: 0, totalTokens: 2 * n, cost: { input: n / 1000, output: n / 1000, cacheRead: 0, cacheWrite: 0, total: n / 500 } } };
	};
}
const classifyCall = (id) => `await models.classify({ provider: "t", id: "${id}" }, { state: {}, questions: { q: { type: "choice", instructions: "Which?", criteria: { yes: "Yes", no: "No" } } } });`;

test("a Program's models usage counts once: in its tool result in the foreground, otherwise as program usage by model", { skip: needsAppendUsage }, async (t) => {
	const root = await startRoot({ mode: "rpc" });
	t.after(root.close);
	fakeClassifiers(root.session);
	const code = `${classifyCall("a")}${classifyCall("a")}${classifyCall("b")}return "done"`;
	const programUsage = () => root.sessionManager.getEntries().filter((entry) => entry.type === "usage" && entry.kind === "program");
	const byModel = (entries) => entries.map((entry) => [entry.provider, entry.model, entry.usage.totalTokens, entry.usage.cost.total]).sort();
	const expected = [["t", "a", 40, 0.04], ["t", "b", 14, 0.014]];
	// In the foreground, Pi counts the tool result's usage.
	await root.call({ action: "run", code });
	assert.equal(root.session.messages.findLast((message) => message.role === "toolResult").usage.totalTokens, 54);
	assert.equal(programUsage().length, 0);
	// In the background, each model's usage is an entry of its own.
	const id = idOf(await root.text({ action: "run", background: true, code }));
	await notification(root.session, new RegExp(`^<program-result id="${id}" status="succeeded">`));
	await until(() => programUsage().length === 2, "background usage");
	assert.deepEqual(byModel(programUsage()), expected);
	// Moved to the background, the usage before and after the move.
	const before = programUsage().length;
	const moved = /^Program (\S+) moved/.exec(await root.text({ action: "run", code: `${classifyCall("a")}await agent().send('hold');${classifyCall("a")}${classifyCall("b")}return "done"` }))[1];
	assert.equal(root.session.messages.findLast((message) => message.role === "toolResult").usage, undefined);
	root.state.hold.open();
	await notification(root.session, new RegExp(`^<program-result id="${moved}" status="succeeded">`));
	await until(() => programUsage().length === before + 2, "moved usage");
	assert.deepEqual(byModel(programUsage().slice(before)), expected);
	// `/program`, whose run is a message.
	writeFileSync(join(root.cwd, "classify.js"), code);
	await root.session.prompt("/program classify.js");
	await until(() => programUsage().length === before + 4, "/program usage");
	assert.deepEqual(byModel(programUsage().slice(before + 2)), expected);
	assert.equal(root.session.messages.at(-1).usage, undefined);
});

test("programLoadout calls 4-arg (Pi <= 1.9.1) and 5-arg (Pi 1.10.0) createCodemodeSection", async () => {
	const { programLoadout } = await import("../src/programs/codemode.ts");
	const tools = [{ name: "read", exposure: "direct" }, { name: "mcp__docs__get", exposure: "codemode" }];
	const pending = [{ namespace: { name: "mcp__docs" }, ready: Promise.resolve() }];
	const runLoadout = (createCodemodeSection, getPendingNamespaces) => {
		let onBeforeStart;
		const mockPi = {
			getFlag: () => undefined,
			getSettings: () => ({ codemode: { mode: "only", inlineBudget: 42 } }),
			getActiveTools: () => ["read", "program"],
			getAllTools: () => tools,
			on: (event, handler) => { if (event === "before_agent_start") onBeforeStart = handler; },
			...(getPendingNamespaces ? { getPendingNamespaces } : {}),
		};
		programLoadout(mockPi, {
			createCodemodeToolDefinition: () => ({ prepareLoadout: () => ({}) }),
			createCodemodeSection,
			inlineBudget: 10,
		}, "intro", "agentApi");
		const ev = { systemPromptOptions: { sections: {} } };
		onBeforeStart(ev);
		return ev.systemPromptOptions.sections.program;
	};

	const calls4 = [];
	assert.equal(
		runLoadout((t, active, mode, budget) => { calls4.push([t, active, mode, budget]); return "sec4"; }),
		"sec4",
	);
	assert.equal(calls4.length, 1);
	assert.equal(calls4[0][0], tools);
	assert.deepEqual([...calls4[0][1]], ["read", "program"]);
	assert.equal(calls4[0][2], "only");
	assert.equal(calls4[0][3], 42);

	const calls5 = [];
	assert.equal(
		runLoadout((t, p, active, mode, budget) => { calls5.push([t, p, active, mode, budget]); return "sec5"; }, () => pending),
		"sec5",
	);
	assert.equal(calls5.length, 1);
	assert.equal(calls5[0][0], tools);
	assert.equal(calls5[0][1], pending);
	assert.deepEqual([...calls5[0][2]], ["read", "program"]);
	assert.equal(calls5[0][3], "only");
	assert.equal(calls5[0][4], 42);

	const calls5Fallback = [];
	assert.equal(
		runLoadout((t, p, active, mode, budget) => { calls5Fallback.push([t, p, active, mode, budget]); return "sec5-empty"; }),
		"sec5-empty",
	);
	assert.deepEqual(calls5Fallback[0][1], []);
});

test("registerProgramTools forwards getPendingNamespaces through executeProgram to executeCodemode", async () => {
	const { loadPiCodemode } = await import("../src/programs/codemode.ts");
	const { registerProgramTools } = await import("../src/programs/tool.ts");
	const piCodemode = await loadPiCodemode();
	const origExecute = piCodemode.executeCodemode;
	const seen = [];
	piCodemode.executeCodemode = async (_id, _input, _signal, _onUpdate, _ctx, options) => {
		seen.push(options.getPendingNamespaces?.());
		return { content: [{ type: "text", text: "ok" }], details: {} };
	};
	const runOnce = async (getPendingNamespaces) => {
		const registered = new Map();
		const mockPi = {
			getFlag: () => undefined,
			getSettings: () => ({}),
			getActiveTools: () => ["program"],
			getAllTools: () => [],
			on: () => {},
			appendEntry: () => {},
			registerTool: (def) => registered.set(def.name, def),
			registerCommand: () => {},
			registerMessageRenderer: () => {},
			...(getPendingNamespaces ? { getPendingNamespaces } : {}),
		};
		const tools = registerProgramTools(mockPi, {
			agentDir,
			settings: { maxConcurrent: 1, maxOutstanding: 1, extensions: [] },
			piCodemode,
			requireNode: () => ({ id: "root", rootId: "root", scopeId: "root", programs: {}, agents: { whileSuspended: (fn) => fn() } }),
		});
		const ctx = { cwd: agentDir, mode: "print", sessionManager: {}, tools: [], modelRegistry: { classify: async () => ({}), generateImages: async () => ({}) }, executeTool: async () => ({}) };
		try {
			await registered.get("program").execute("call-1", { action: "run", code: "return 1" }, undefined, undefined, ctx);
		} finally {
			await tools.shutdown();
		}
	};
	const pending = [{ namespace: { name: "mcp__echo" }, ready: Promise.resolve() }];
	try {
		await runOnce(() => pending);
		await runOnce(undefined);
	} finally {
		piCodemode.executeCodemode = origExecute;
	}
	assert.equal(seen.length, 2);
	assert.equal(seen[0], pending);
	assert.deepEqual(seen[1], []);
});

test("the agent and program tools give their usage guidelines once in the system prompt", async () => {
	const guidelines = [
		"Use `agent(action='spawn', name=..., message=...)` for concrete, bounded work with a clear expected result.",
		"Keep each `agent` `spawn` message self-contained; use `context='fork'` only when the Agent needs the caller's conversation.",
		"For independent work, use `agent` to start the Agents in parallel, each with a non-overlapping responsibility.",
		"Use `agent(action='wait', ...)` only when your next step or answer depends on Agent results. Use one longer wait instead of repeated short polling.",
		"Use `program(action='run', code=...)` to call tools or Agents several times without a model turn between the calls, for example to read many files, filter large tool output, fan out Agents, or loop until a condition holds.",
		"In `program` scripts, use `Promise.allSettled` for independent calls. Return only what the caller needs; use `text()` for progress worth reading.",
		"Use `background=true` for long Programs, and `program(action='wait', ...)` only when your next step or answer depends on their results.",
	];
	// Before Pi 1.9.0 a tool that scripts alone call has no place for its guidelines.
	for (const settings of major > 1 || minor >= 9 ? [{}, { codemode: { mode: "only" } }] : [{}]) {
		const root = await startRoot({ settings });
		await root.session.prompt("hello");
		for (const guideline of guidelines) assert.equal(root.state.system.split(guideline).length - 1, 1, `${JSON.stringify(settings)}: ${guideline}`);
		await root.close();
	}
});

test("a direct call of a tool only program scripts reach says to call it from a program script", { skip: !(major > 1 || minor >= 11) && "Pi gives tools this error from 1.11.0" }, async () => {
	const cwd = mkdtempSync(join(agentDir, "cwd-"));
	const route = (context) => context.messages.at(-1).role === "toolResult"
		? ai.fauxAssistantMessage("done")
		: ai.fauxAssistantMessage(ai.fauxToolCall("mcp__echo__shout", { text: "hi" }));
	const session = await createSession({
		cwd, route, sessionManager: pi.SessionManager.inMemory(cwd),
		extensionFactories: builtinExtensions("codemode", "mcp"),
		extensions: ["builtin:codemode", "builtin:mcp", EXTENSION, fixture("mcp-extension.mjs")],
	});
	await session.bindExtensions({ mode: "interactive", uiContext: noopUiContext() });
	await until(() => session.getAllTools().some((tool) => tool.name === "mcp__echo__shout"), "server connected");
	await session.prompt("shout");
	const result = session.messages.findLast((message) => message.role === "toolResult");
	assert.equal(textOf(result.content), "Tool mcp__echo__shout is not available as a direct tool call: call it from a program script, as `await tools.mcp__echo__shout(args)`");
	await closeSession(session);
});

test("an accepted submit_result ends the Agent's turn without another model request", async () => {
	const root = await startRoot();
	const schema = "{ type: 'object', properties: { n: { type: 'number' } }, required: ['n'] }";
	const result = await root.text({ action: "run", code: `return await agent().send('submit:{"n":1}', { schema: ${schema} });` });
	assert.deepEqual(JSON.parse(result.slice(result.indexOf("Output:\n") + 8)), { n: 1 });
	assert.equal(root.state.afterSubmit ?? 0, 0);
	await root.close();
});
