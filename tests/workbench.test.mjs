import "./isolated.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { conversation, labelOf, loadPi, sendFailure } from "../src/workbench.mjs";
import { PI_PACKAGE } from "./pi.mjs";

const modules = await loadPi(PI_PACKAGE);
modules.themes.initTheme("dark");

const user = (text, timestamp) => ({ role: "user", content: text, timestamp });
const reply = (content, timestamp, stopReason = "toolUse") => ({ role: "assistant", content, stopReason, timestamp });
const text = (value) => ({ type: "text", text: value });
const call = (name) => ({ type: "toolCall", id: name, name, arguments: {} });
const notice = (value, timestamp) => ({ role: "custom", customType: "pi-agents", content: value, display: true, details: {}, timestamp });
const told = (value, timestamp, toolCallId = "message_user") => ({ role: "toolResult", toolCallId, toolName: "message_user", content: [text("Message sent.")], details: { toUser: { text: value } }, isError: false, timestamp });
const show = (messages, options) => stripVTControlCharacters(conversation(modules, messages, { outputPad: 1, ...options }).render(100).join("\n"));

test("the preview folds each finished turn behind a Worked for rule", () => {
	const messages = [
		user("First question", 0),
		reply([text("Looking"), call("bash")], 1000),
		reply([call("read")], 20_000),
		reply([text("Failed")], 40_000, "error"),
		reply([text("First answer")], 83_000, "stop"),
		notice("Agent finished", 90_000),
		reply([text("Notified reply")], 120_000, "stop"),
	];
	const shown = show(messages, { working: false });
	assert.match(shown, /First question\s+─── Worked for 1m 23s, 2 steps, 1 retry: bash, read ───\s+First answer\s+─── Worked for 30s, 1 step: messages ───\s+Notified reply/);
	assert.doesNotMatch(shown, /Looking|Failed|Agent finished|expand/);
	// Tool names go first on a narrow line.
	assert.match(stripVTControlCharacters(conversation(modules, messages, { outputPad: 3, working: false }).render(60).join("\n")), /^ {3}─── Worked for 1m 23s, 2 steps, 1 retry: bash, … ───$/m);
});

test("the running turn shows its texts and folds its steps without a time", () => {
	const shown = show([
		user("Question", 0),
		reply([text("Looking"), call("bash")], 1000),
		reply([text("Still looking"), call("read"), call("bash")], 2000),
		notice("Agent finished", 3000),
	], { working: true });
	assert.match(shown, /Question\s+Looking\s+─── 1 step: bash ───\s+Still looking\s+─── 3 steps: read, bash, messages ───$/);
	assert.doesNotMatch(shown, /Worked/);
});

test("a turn that ended folds while a background Program keeps the Session working", () => {
	const shown = show([
		user("Question", 0),
		reply([text("Starting a Program"), call("program")], 1000),
		reply([text("It runs in the background")], 5000, "stop"),
	], { working: true });
	assert.match(shown, /Question\s+─── Worked for 5s, 1 step: program ───\s+It runs in the background\s*$/);
	assert.doesNotMatch(shown, /Starting a Program/);
});

test("with toUser, a main Agent's turn keeps only what it said through message_user, and one that said nothing folds whole", () => {
	const messages = [
		user("First question", 0),
		reply([text("Working on it"), call("bash")], 1000),
		reply([text("Telling the user"), call("message_user")], 2000),
		told("It is done.", 3000),
		reply([text("Record of the work")], 5000, "stop"),
		user("Second question", 6000),
		reply([text("Quiet work"), call("read")], 7000),
		reply([text("Nothing to say")], 9000, "stop"),
	];
	const shown = show(messages, { working: false, toUser: true });
	assert.match(shown, /First question\s+─── Worked for 5s, 1 step: bash ───\s+It is done\.\s+Second question\s+─── Worked for 3s, 1 step: read ───\s*$/);
	assert.doesNotMatch(shown, /Working on it|Telling the user|Record of the work|Quiet work|Nothing to say|Message sent|message_user/);
	// Without it, as before: the turn's last answer.
	assert.match(show(messages, { working: false }), /Second question\s+─── Worked for 3s, 1 step: read ───\s+Nothing to say/);
});

test("with toUser, what message_user said sits after the rule as an answer does, one blank line apart", () => {
	const lines = (messages, options) => show(messages, { working: false, ...options }).split("\n").map((line) => line.trimEnd());
	const plain = lines([user("Question", 0), reply([call("bash")], 1000), reply([text("It is done.")], 5000, "stop")]);
	const toUser = lines([user("Question", 0), reply([call("bash")], 1000), reply([call("message_user")], 2000), told("It is done.", 3000, "It is done."), reply([text("Record")], 5000, "stop")], { toUser: true });
	assert.deepEqual(toUser, plain);
	const two = lines([user("Question", 0), reply([call("bash")], 1000), reply([call("message_user")], 2000), told("First.", 3000, "First."), reply([call("message_user")], 4000), told("Second.", 4500, "Second."), reply([text("Record")], 5000, "stop")], { toUser: true });
	assert.deepEqual(two.slice(two.indexOf("First.".padStart(7)), two.indexOf("Second.".padStart(8)) + 1), [" First.", "", " Second."]);
});

test("with toUser, a running turn shows no text and a failure that was not retried shows its error alone", () => {
	const running = show([
		user("Question", 0),
		reply([text("Looking"), call("bash")], 1000),
		reply([call("message_user")], 2000),
		told("Halfway there.", 3000),
		reply([text("Still looking"), call("read")], 4000),
	], { working: true, toUser: true });
	assert.match(running, /Question\s+─── 2 steps: bash, read ───\s+Halfway there\.\s*$/);
	assert.doesNotMatch(running, /Looking|Still looking/);
	// A running turn of only text and message_user draws no empty rule.
	const quiet = show([user("Question", 0), reply([text("Aside"), call("message_user")], 1000), told("On it.", 2000)], { working: true, toUser: true });
	assert.match(quiet, /Question\s+On it\.\s*$/);
	assert.doesNotMatch(quiet, /───|Aside/);
	const failed = show([user("Question", 0), reply([text("Partial answer")], 1000, "error")].map((m, i) => i ? { ...m, errorMessage: "Overloaded" } : m), { working: false, toUser: true });
	assert.match(failed, /Question\s+Error: Overloaded\s*$/);
	assert.doesNotMatch(failed, /Partial answer/);
});

test("a Session without a name or title is labelled by the shortest prefix of its ID that no other Session's starts with", () => {
	const sessions = [{ id: "019b5a3c-1f2a-7a31-8000-000000000001" }, { id: "019b5a3c-1f2a-7a32-9000-000000000002" }, { id: "8c1f2e3d-0000-4000-8000-000000000004" }, { id: "019b5a3c-0000-7000-8000-000000000005", title: "Fix it" }];
	assert.deepEqual(sessions.map((s) => labelOf(s, sessions)), ["019b5a3c-1f2a-7a31", "019b5a3c-1f2a-7a32", "8c1f2e3d", "Fix it"]);
});

test("a message the workbench could not send says why, whole", () => {
	assert.equal(sendFailure('"main"', Object.assign(new Error("its project in /x is not trusted"), { code: "UNAVAILABLE" })), '"main" cannot take messages because its project in /x is not trusted.');
	assert.equal(sendFailure('"main"', Object.assign(new Error("Acknowledgement timed out"), { code: "ETIMEDOUT" })), '"main" did not confirm the message in time. It may have received it.');
	assert.equal(sendFailure('"main"', Object.assign(new Error("Something else"), { code: "OTHER" })), "Something else");
});
