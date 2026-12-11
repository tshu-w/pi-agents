import "./isolated.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { fileURLToPath } from "node:url";

const agentDir = mkdtempSync(join(tmpdir(), "pi-agents-home-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_AGENTS_BACKGROUND_AFTER_MS = "500";
process.on("exit", () => rmSync(agentDir, { recursive: true, force: true }));
const { pi, ai, EXTENSION, PI_PACKAGE, textOf, gate, until, createSession, notification, notificationsOf } = await import("./pi.mjs");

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
async function startRoot(cwd = mkdtempSync(join(agentDir, "cwd-")), sessionFile = undefined, limits = {}, settings = {}, extensions = [], mode = "print") {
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
	const close = async () => {
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
	};
	return { cwd, session, sessionManager, call, text, messages, state, close };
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
	await new Promise((resolve) => setTimeout(resolve, 300));
	root.state.hold.open();
	assert.equal(await waiting, "All awaited Agents have ended.");
	await root.session.waitForIdle();
	const [message, ...rest] = notificationsOf(root.session);
	assert.equal(rest.length, 0);
	assert.deepEqual(message.details.results.map(({ name, status, body }) => [name, status, body]).sort(), [["a", "completed", "answer:hold"], ["b", "completed", "answer:hold"]]);
	// The model takes in both results at once.
	assert.match(root.messages.at(-1), /^<agent-result name="(a|b)" [\s\S]*\n\n<agent-result name="(?!\1)(a|b)" /);
	// Collapsed, it shows each result as a line with its body below.
	pi.initTheme("dark");
	const theme = { fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text };
	const shown = stripVTControlCharacters(root.session.extensionRunner.getMessageRenderer("pi-agents")(message, { expanded: false, outputPad: 1 }, theme).render(10000).map((line) => line.trimEnd()).join("\n")).trimEnd();
	assert.match(shown, /\n (a|b) \(\S+\)  completed\n   answer:hold\n (a|b) \(\S+\)  completed\n   answer:hold$/);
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
	pi.initTheme();
	const { theme } = await import(join(PI_PACKAGE, "dist/modes/interactive/theme/theme.js"));
	const noop = () => {};
	// The list picks the Program, whose viewer is rendered once.
	const view = async (session) => {
		const runner = session.extensionRunner;
		let lines;
		const custom = async (factory) => {
			if (lines === undefined) return (lines = "", `program:${details.id}`);
			const viewer = factory({ terminal: { rows: 40 }, requestRender: noop }, theme, { matches: () => false }, noop);
			lines = stripVTControlCharacters(viewer.render(100).join("\n"));
			viewer.dispose();
		};
		await runner.getCommand("tasks").handler("", { ...runner.createCommandContext(), ui: { notify: noop, custom } });
		return lines;
	};
	const file = root.sessionManager.getSessionFile();
	let live, restored;
	try {
		live = await view(root.session);
	} finally {
		await root.close();
	}
	const reopened = await startRoot(root.cwd, file);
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
	pi.initTheme("dark");
	const theme = { fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text };
	const message = await notification(root.session, new RegExp(`^<program-result id="${timedOut}" `));
	const shown = stripVTControlCharacters(root.session.extensionRunner.getMessageRenderer("pi-agents")(message, { expanded: false, outputPad: 1 }, theme).render(10000).map((line) => line.trimEnd()).join("\n"));
	assert.match(shown, new RegExp(`\n Program ${timedOut}  failed  [\\d.]+s\n   Script error:\n`));
	assert.deepEqual(root.messages.filter(notified).map((message) => message.split('"')[1]), [timedOut]);
	await root.close();
});

test("a foreground run still running after the threshold moves to the background, notifies its caller, and keeps its timeout", async () => {
	const root = await startRoot(undefined, undefined, {}, {}, [], "rpc");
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

test("the hooks of a call started before the move follow the Program's signal after it", async () => {
	const hookExtension = fileURLToPath(new URL("./fixtures/hook-extension.mjs", import.meta.url));
	const root = await startRoot(undefined, undefined, {}, {}, [hookExtension], "rpc");
	const { hooks } = await import(hookExtension);
	hooks.calls.length = 0;
	hooks.holdMs = 5000;
	try {
		const id = /^Program (\S+) moved/.exec(await root.text({ action: "run", code: "await tools.read({ path: 'note.txt' })" }))[1];
		await root.text({ action: "stop", target: id });
		assert.equal(hooks.calls[0].aborted, true);
	} finally {
		hooks.calls.length = 0;
		hooks.holdMs = 0;
		await root.close();
	}
});

test("a hook's ctx.abort() in a foreground run aborts the caller's turn until the run moves", async () => {
	const hookExtension = fileURLToPath(new URL("./fixtures/hook-extension.mjs", import.meta.url));
	const root = await startRoot(undefined, undefined, {}, {}, [hookExtension], "rpc");
	const { hooks } = await import(hookExtension);
	try {
		await root.call({ action: "run", code: "await tools.read({ path: 'abort.txt' }); return 'unreachable'" });
		await root.session.waitForIdle();
		// The caller's turn is aborted, so the reply after the tool result fails.
		assert.match(root.session.messages.at(-1).errorMessage, /aborted/);
	} finally {
		hooks.calls.length = 0;
		await root.close();
	}
});

test("/program and pi -p runs stay in the foreground past the threshold", async () => {
	const code = "const end = Date.now() + 1000; while (Date.now() < end) await tools.read({ path: 'note.txt' }); return 'stayed'";
	const printing = await startRoot();
	assert.match(await printing.text({ action: "run", code }), /\nstayed$/);
	await printing.close();
	const root = await startRoot(undefined, undefined, {}, {}, [], "rpc");
	writeFileSync(join(root.cwd, "run.js"), code);
	await root.session.prompt("/program run.js");
	assert.match(textOf(root.session.messages.at(-1).content), /\nstayed$/);
	await root.close();
});

test("a background Program's calls keep distinct IDs across turns, and their hooks follow the Program's signal", async () => {
	const hookExtension = fileURLToPath(new URL("./fixtures/hook-extension.mjs", import.meta.url));
	const root = await startRoot(undefined, undefined, {}, {}, [hookExtension]);
	const { hooks } = await import(hookExtension);
	hooks.holdMs = 80;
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
	await root.close();
});

test("a Program returns once the tool calls its script left running have stopped", async () => {
	const hookExtension = fileURLToPath(new URL("./fixtures/hook-extension.mjs", import.meta.url));
	const root = await startRoot(undefined, undefined, {}, {}, [hookExtension]);
	const { hooks } = await import(hookExtension);
	hooks.calls.length = 0;
	Object.assign(hooks, { holdMs: 300, ignoreAbort: true });
	try {
		const result = await root.call({ action: "run", code: "tools.read({ path: 'note.txt' }); return 'early'" });
		assert.equal(result.isError, undefined);
		assert.equal(hooks.calls[0].ended, true);
	} finally {
		Object.assign(hooks, { holdMs: 0, ignoreAbort: false });
		await root.close();
	}
});

test("compaction lists the files of background Programs", async () => {
	const root = await startRoot(undefined, undefined, {}, { compaction: { keepRecentTokens: 1 } });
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
	const reopened = await startRoot(root.cwd, file);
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
	const again = await startRoot(root.cwd, file);
	assert.equal(notificationsOf(again.session).length, 1);
	await again.close();
	const restarted = await startRoot(root.cwd, killed);
	assert.equal(textOf(notificationsOf(restarted.session)[0].content), textOf(reported.content));
	await restarted.close();
});

test("a timed-out Program whose notification a wait held keeps its timeout result after shutdown", async () => {
	const root = await startRoot();
	const loop = "while (true) await tools.read({ path: 'note.txt' })";
	const running = idOf(await root.text({ action: "run", background: true, code: loop }));
	const timedOut = idOf(await root.text({ action: "run", background: true, code: loop, timeout: 0.5 }));
	const owner = globalThis[Symbol.for("pi-agents:runtime")].nodes.get(root.session.sessionManager.getSessionId());
	const waiting = root.text({ action: "wait", target: [timedOut, running], timeout: 10 }).catch(() => {});
	await until(() => owner.programs.list().some((record) => record.id.startsWith(timedOut) && record.state === "failed"), "timed out");
	assert.equal(notificationsOf(root.session).length, 0);
	const file = root.sessionManager.getSessionFile();
	await root.close();
	await waiting;
	const reopened = await startRoot(root.cwd, file);
	const [reported] = notificationsOf(reopened.session);
	const content = textOf(reported.content);
	assert.match(content, new RegExp(`<program-result id="${timedOut}" status="failed">\\nScript failed[\\s\\S]*?timed out[\\s\\S]*?</program-result>`));
	assert.match(content, new RegExp(`<program-result id="${running}" status="failed">\\nInterrupted because you went offline\\.\\n</program-result>`));
	await reopened.close();
});

test("a timed-out Program still cleaning up during shutdown keeps its timeout result after restart", async () => {
	const root = await startRoot();
	const timedOut = idOf(await root.text({ action: "run", background: true, code: "await agent({ name: 'slow' }).send('stuck')", timeout: 0.5 }));
	const owner = globalThis[Symbol.for("pi-agents:runtime")].nodes.get(root.session.sessionManager.getSessionId());
	const record = owner.programs.list().find((entry) => entry.id.startsWith(timedOut));
	await until(() => root.state.busy === 1, "agent stuck");
	await until(() => owner.programs.view(record.id)?.result?.details?.calls?.some((call) => call.status === "cancelled"), "timed out and cleaning up");
	assert.equal(record.state, "running");
	const file = root.sessionManager.getSessionFile();
	const closing = root.close();
	root.state.hold.open();
	await closing;
	const reopened = await startRoot(root.cwd, file);
	const [reported] = notificationsOf(reopened.session);
	assert.match(textOf(reported.content), new RegExp(`<program-result id="${timedOut}" status="failed">\\nScript failed[\\s\\S]*?timed out[\\s\\S]*?</program-result>`));
	await reopened.close();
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
	await root.close();
});

test("a send() timeout aborts only that input, whether running or queued, and the Agent stays usable", async () => {
	const root = await startRoot(undefined, undefined, { maxConcurrent: 1 });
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
	assert.equal(value.errors[2], 'send() accepts timeout only with deliverAs "followUp"');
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
	await new Promise((resolve) => setTimeout(resolve, 500));
	assert.deepEqual(root.state.inputs.filter((input) => input.startsWith('<agent-result name="b" ')), []);
	assert.equal((await states()).a, "idle");
	await root.close();
});

test("a Program's Agents are invisible to the caller, count toward its limit, and are aborted when it stops", async () => {
	const root = await startRoot(undefined, undefined, { maxConcurrent: 2, maxOutstanding: 2 });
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
	const root = await startRoot(undefined, undefined, {}, {}, [fileURLToPath(new URL("./fixtures/tree-extension.ts", import.meta.url))]);
	const { nodes, treeIdle, panelLines, ownedEntries } = globalThis.piAgentsTree;
	const self = nodes.get(root.session.sessionManager.getSessionId());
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
	const root = await startRoot(undefined, undefined, {}, {}, [fileURLToPath(new URL("./fixtures/tree-extension.ts", import.meta.url))]);
	const { nodes, panelLines, ownedEntries } = globalThis.piAgentsTree;
	const self = nodes.get(root.session.sessionManager.getSessionId());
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
	const custom = async (factory) => {
		labels = factory({}, { fg: (_color, text) => text, bold: (text) => text }, { matches: () => false }, () => {}).items.map((item) => item.label);
	};
	const runner = root.session.extensionRunner;
	const openTasks = () => runner.getCommand("tasks").handler("", { ...runner.createCommandContext(), ui: { notify: () => {}, custom } });
	await openTasks();
	assert.ok(labels.some((label) => /^Program \S+ ‹ back$/.test(label)), labels.join("\n"));
	assert.ok(!labels.some((label) => /^Program \S+ ‹ fore$/.test(label)), labels.join("\n"));
	root.state.hold.open();
	await root.text({ action: "wait", target: "fore", timeout: 10 }, "agent");
	// An ended Program of another Agent is no longer listed.
	const back = nodes.get(ownedEntries(self).find((entry) => entry.name === "back").id);
	await until(() => back.programs.list()[0].state !== "running", "back's Program ended");
	await openTasks();
	assert.ok(!labels.some((label) => label.startsWith("Program ")), labels.join("\n"));
	await root.close();
});

test("an owned Agent is waiting while its wait blocks on its own Agent, and list and the viewer show each Agent's latest activity", async () => {
	const root = await startRoot(undefined, undefined, {}, {}, [fileURLToPath(new URL("./fixtures/tree-extension.ts", import.meta.url))]);
	const { nodes, ownedEntries, latestActivity } = globalThis.piAgentsTree;
	const self = nodes.get(root.session.sessionManager.getSessionId());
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
	const root = await startRoot(undefined, undefined, {}, {}, [fileURLToPath(new URL("./fixtures/tree-extension.ts", import.meta.url))]);
	const { nodes, treeEntries } = globalThis.piAgentsTree;
	const self = nodes.get(root.session.sessionManager.getSessionId());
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
	const root = await startRoot(undefined, undefined, { maxConcurrent: 1, maxOutstanding: 2 });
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
	const root = await startRoot(undefined, undefined, {}, {}, [fileURLToPath(new URL("./fixtures/tree-extension.ts", import.meta.url))]);
	const { nodes, deliver, treeEntries, ownedEntries } = globalThis.piAgentsTree;
	const self = nodes.get(root.session.sessionManager.getSessionId());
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
	const only = await startRoot(undefined, undefined, {}, { codemode: { mode: "only" } });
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
		extensionFactories: [{ name: "codemode", builtin: true, factory: pi.createCodemodeExtension() }, { name: "mcp", builtin: true, factory: pi.createMcpExtension() }],
		extensions: ["builtin:codemode", "builtin:mcp", EXTENSION, fileURLToPath(new URL("./fixtures/mcp-extension.mjs", import.meta.url))],
	});
	const noop = () => undefined;
	const uiContext = { notify: noop, setStatus: noop, setWidget: noop, setFooter: noop, setTitle: noop, setWorkingMessage: noop, select: noop, confirm: noop, input: noop, editor: noop, custom: noop, onTerminalInput: () => noop };
	await session.bindExtensions({ mode: "interactive", uiContext });
	delete process.env.PI_AGENTS_TEST_MCP_DELAY;
	assert.ok(session.getActiveToolNames().includes("program"));
	assert.ok(!session.getActiveToolNames().includes("codemode"));
	assert.ok(!session.getAllTools().some((tool) => tool.name === "mcp__echo__shout"));
	await session.prompt("shout");
	assert.match(textOf(session.messages.findLast((message) => message.role === "toolResult").content), /HI$/);
	await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	session.dispose();
});

test("owned Agents reach their owner's MCP tools as the owner does, over the owner's connections", async () => {
	const servers = fileURLToPath(new URL("./fixtures/mcp-servers.mjs", import.meta.url));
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
		extensionFactories: ["codemode", "tool_search", "mcp"].map((name) => ({ name, builtin: true, factory: pi[`create${{ codemode: "Codemode", tool_search: "ToolSearch", mcp: "Mcp" }[name]}Extension`]() })),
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
	await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	session.dispose();
});

for (const mode of ["on", "only"]) {
	test(`nested owned Agents refresh MCP declarations, calls and guidelines (${mode})`, { skip: pi.VERSION.startsWith("1.") && Number(pi.VERSION.split(".")[1]) < 9 }, async () => {
		const servers = fileURLToPath(new URL("./fixtures/mcp-servers.mjs", import.meta.url));
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ codemode: { mode }, "pi-agents": { extensions: [servers] } }));
		const cwd = mkdtempSync(join(agentDir, "cwd-"));
		const name = "mcp__alpha__loud";
		const observations = new Map();
		let ownerMcp;
		// A request carries patches, not a fresh full prompt: replay replacements and removals.
		const snapshot = (messages) => {
			const sections = {}, declared = new Set();
			for (const message of messages.filter((message) => message.role === "system")) {
				for (const [key, value] of Object.entries(message.sections ?? {})) {
					if (value === null) delete sections[key];
					else sections[key] = value;
				}
				for (const tool of message.toolsRemoved ?? []) declared.delete(tool.name);
				for (const tool of message.toolsAdded ?? []) declared.add(tool.name);
			}
			return { sections, declared };
		};
		const run = (code) => ai.fauxAssistantMessage(ai.fauxToolCall("program", { action: "run", code }));
		const callChild = (target, phase) => run(`
			await tools.agent(${JSON.stringify(phase === "initial"
				? { action: "spawn", name: target, message: `${target}:${phase}` }
				: { action: "send", target, message: `${target}:${phase}` })});
			return await tools.agent({ action: "wait", target: ${JSON.stringify(target)}, timeout: 10 });
		`);
		const code = `
			const name = ${JSON.stringify(name)};
			let value;
			try { value = (await tools[name]({ text: "ok" })).content[0].text; }
			catch { value = "DENIED"; }
			return { value, callable: name in tools,
				all: ALL_TOOLS.find((tool) => tool.name === name)?.description ?? "",
				describe: JSON.stringify(await describeTool(name)) ?? "" };
		`;
		const phases = ["initial", "indirect", "updated", "hidden"];
		const route = (context) => {
			const messages = context.messages;
			const last = messages.at(-1);
			const first = textOf(messages.find((message) => message.role === "user")?.content ?? "");
			const input = textOf(messages.findLast((message) => message.role === "user")?.content ?? "");
			const body = first.startsWith("<agent-message ") ? bodyOf(input) : input;
			const [target, phase] = body.includes(":") ? body.split(":") : ["root", body];
			if (!phases.includes(phase)) return ai.fauxAssistantMessage("done");
			if (target === "inner") {
				if (last.role === "user") {
					observations.set(phase, snapshot(messages));
					return run(code);
				}
				if (last.role === "toolResult") observations.get(phase).output = textOf(last.content);
			} else if (last.role === "user") {
				return callChild(target === "root" ? "outer" : "inner", phase);
			}
			return ai.fauxAssistantMessage("done");
		};
		const session = await createSession({
			cwd, route, sessionManager: pi.SessionManager.create(cwd, join(cwd, "sessions")), tools: ["+agent", "+program"],
			extensionFactories: [
				{ name: "codemode", builtin: true, factory: pi.createCodemodeExtension() },
				{ name: "tool_search", builtin: true, factory: pi.createToolSearchExtension() },
				{ name: "mcp", builtin: true, factory: (api) => { ownerMcp = api; return pi.createMcpExtension()(api); } },
			],
			extensions: ["builtin:codemode", "builtin:tool_search", "builtin:mcp", EXTENSION, servers],
		});
		try {
			await session.bindExtensions({ mode: "print" });
			await until(() => session.getAllTools().some((tool) => tool.name === name), "alpha connected");
			const definition = session.extensionRunner.getToolDefinition(name);
			assert.equal(definition.exposure, "direct");
			// Keep the fixture's actual stdio execute function. Simulate the owner's exposure/metadata refresh.
			const change = (exposure, guideline) => {
				ownerMcp.registerTool({ ...definition, exposure, promptGuidelines: guideline ? [guideline] : [] });
				const active = ownerMcp.getActiveTools().filter((tool) => tool !== name);
				ownerMcp.setActiveTools(exposure === "direct" ? [...active, name] : active);
			};
			for (const [phase, exposure, guideline] of [
				["initial", "direct", "LOUD_RULE_V1"],
				["indirect", "deferred", "LOUD_RULE_V1"],
				["updated", "direct", "LOUD_RULE_V2"],
				["hidden", "hidden", ""],
			]) {
				change(exposure, guideline);
				await session.prompt(phase);
				const seen = await until(() => observations.get(phase)?.output && observations.get(phase), `inner ${phase}`);
				assert.match(seen.output, /^Script completed/);
				const result = JSON.parse(seen.output.split("Output:\n").at(-1));
				assert.equal(seen.declared.has("program"), true);
				assert.equal(seen.declared.has(name), mode === "on" && exposure === "direct", `${phase}: direct declaration`);
				assert.equal(result.callable, exposure !== "hidden", `${phase}: callable`);
				assert.equal(result.value, exposure === "hidden" ? "DENIED" : "OK", `${phase}: actual call`);
				const section = seen.sections.program ?? "", rules = seen.sections.rules ?? "";
				for (const token of ["LOUD_RULE_V1", "LOUD_RULE_V2"]) {
					assert.equal(section.includes(token), mode === "only" && exposure === "direct" && token === guideline, `${phase}: section ${token}`);
					assert.equal(rules.includes(token), mode === "on" && exposure === "direct" && token === guideline, `${phase}: rules ${token}`);
					assert.equal(result.all.includes(token), token === guideline, `${phase}: ALL_TOOLS ${token}`);
					assert.equal(result.describe.includes(token), token === guideline, `${phase}: describeTool ${token}`);
				}
			}
		} finally {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
		}
	});
}

test("a foreground run with an already-aborted signal aborts without running the script", async () => {
	const root = await startRoot();
	const tool = root.session.getToolDefinition("program");
	const ac = new AbortController();
	ac.abort(new Error("already aborted"));
	const result = await tool.execute("pre-aborted", { action: "run", code: "store('ran', true); return 'ok'" }, ac.signal, undefined, root.session.extensionRunner.createToolContext("pre-aborted", ac.signal));
	assert.equal(result.isError, true);
	assert.match(textOf(result.content), /\nCancelled by the user\.\n/);
	assert.match(await root.text({ action: "run", code: "return load('ran') ?? null" }), /null$/);
	await root.close();
});

test("an aborted foreground run whose cleanup crosses the background threshold does not move to the background", async () => {
	const root = await startRoot(undefined, undefined, {}, {}, [], "interactive");
	const owner = globalThis[Symbol.for("pi-agents:runtime")].nodes.get(root.session.sessionManager.getSessionId());
	const tool = root.session.getToolDefinition("program");
	const ac = new AbortController();
	const running = tool.execute("fg-abort", { action: "run", code: "await agent({ name: 'slow' }).send('stuck')" }, ac.signal, undefined, root.session.extensionRunner.createToolContext("fg-abort", ac.signal));
	await until(() => root.state.busy === 1, "agent stuck");
	ac.abort(new Error("cancelled"));
	await new Promise((resolve) => setTimeout(resolve, 700));
	root.state.hold.open();
	const result = await running;
	assert.equal(result.isError, true);
	assert.doesNotMatch(textOf(result.content), /moved to the background/);
	assert.deepEqual(owner.programs.list(), []);
	assert.deepEqual(notificationsOf(root.session), []);
	await root.close();
});

test("stop called while a completed background Program is cleaning up reports already ended and delivers the result", async () => {
	const hookExtension = fileURLToPath(new URL("./fixtures/hook-extension.mjs", import.meta.url));
	const root = await startRoot(undefined, undefined, {}, {}, [hookExtension]);
	const { hooks } = await import(hookExtension);
	hooks.calls.length = 0;
	Object.assign(hooks, { holdMs: 400, ignoreAbort: true });
	try {
		const owner = globalThis[Symbol.for("pi-agents:runtime")].nodes.get(root.session.sessionManager.getSessionId());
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
	} finally {
		Object.assign(hooks, { holdMs: 0, ignoreAbort: false });
		await root.close();
	}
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
	const reopened = await startRoot(root.cwd, file);
	const owner = globalThis[Symbol.for("pi-agents:runtime")].nodes.get(reopened.session.sessionManager.getSessionId());
	assert.equal(owner.programs.view(owner.programs.target(id).record.id).code, code);
	await reopened.close();
});

const [major, minor] = pi.VERSION.split(".").map(Number);
const needsAppendUsage = major === 1 && minor < 8 && "needs pi.appendUsage (Pi 1.8.0)";
const nestedCalls = [{ action: "spawn", name: "grandchild", message: "hi" }, { action: "wait", target: "grandchild", timeout: 10 }];
/** The entries of each Session of the root's Agents. */
const agentSessions = (root) => {
	const dir = join(root.sessionManager.getSessionDir(), "subagents");
	return readdirSync(dir).map((file) => readFileSync(join(dir, file), "utf8").trim().split("\n").map((line) => JSON.parse(line)));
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
	const root = await startRoot(undefined, undefined, { extensions: [fileURLToPath(new URL("./fixtures/startup-turn-extension.mjs", import.meta.url))] });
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
	const root = await startRoot(undefined, undefined, {}, {}, [], "rpc");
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
