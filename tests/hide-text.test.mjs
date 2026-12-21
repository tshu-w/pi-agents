import "./isolated.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { AssistantMessageComponent, UserMessageComponent, getMarkdownTheme, initTheme } from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
import { hookInteractiveMode, wrapChat } from "../src/ui/hide-text.ts";

initTheme("dark");
let hidden = true;
/** A main Agent's Session, with message_user active while `hidden`. */
const mainSession = { getActiveToolNames: () => hidden ? ["read", "message_user"] : ["read"] };

const assistant = (content, stopReason = "toolUse", extra = {}) => {
	const component = new AssistantMessageComponent(undefined, false, getMarkdownTheme(), "Thinking...", 1);
	component.updateContent({ role: "assistant", content, stopReason, timestamp: 0, ...extra });
	return component;
};
/** A Session's chat: the user's input, a step with thinking, text, and a tool call, what message_user said, and a failure. */
function chat() {
	const c = new Container();
	c.addChild(new UserMessageComponent("Question", getMarkdownTheme(), 1));
	c.addChild(assistant([{ type: "thinking", thinking: "Pondering" }, { type: "text", text: "Internal note" }, { type: "toolCall", id: "t", name: "message_user", arguments: {} }]));
	c.addChild(new Text("Told: It is done.", 1, 0));
	c.addChild(assistant([{ type: "text", text: "Partial answer" }], "error", { errorMessage: "Overloaded" }));
	return c;
}
/** An interactive mode of `session` showing `c`. */
const mode = (c = chat(), session = mainSession) => ({ chatContainer: c, session });
const wrapped = (c = chat(), session) => (wrapChat(mode(c, session)), c);
const shown = (c, width = 80) => stripVTControlCharacters(c.render(width).join("\n"));
const expectHidden = (text) => {
	for (const kept of ["Question", "Pondering", "Told: It is done.", "Error: Overloaded"]) assert.match(text, new RegExp(kept));
	assert.doesNotMatch(text, /Internal note|Partial answer/);
};

test("in message_user mode the chat leaves out assistant text and keeps thinking, errors, and other components", () => {
	const c = chat(), children = c.children, step = children[1], message = step.lastMessage;
	assert.match(shown(c), /Internal note/);
	wrapped(c);
	expectHidden(shown(c));
	// Nothing underneath changes: the children, the message, and what the step renders by itself.
	assert.equal(c.children, children);
	assert.equal(step.lastMessage, message);
	assert.equal(message.content[1].text, "Internal note");
	assert.match(stripVTControlCharacters(step.render(80).join("\n")), /Internal note/);
	// A streamed update stays hidden.
	step.updateContent({ ...message, content: [{ type: "thinking", thinking: "Pondering more" }, { type: "text", text: "Another note" }] }, true);
	assert.match(shown(c), /Pondering more/);
	assert.doesNotMatch(shown(c), /Another note/);
	// Once not hiding, as in a Session not of a main Agent, the text is back.
	hidden = false;
	try { assert.match(shown(c), /Another note/); } finally { hidden = true; }
});

test("each chat follows its own mode's Session, whichever Session it switches to", () => {
	// Two Sessions alike, as two Pi of one Session file are, one without message_user.
	const other = { getActiveToolNames: () => ["read"] };
	const m = mode(chat()), main = m.chatContainer, rest = wrapped(chat(), other);
	wrapChat(m);
	expectHidden(shown(main));
	assert.match(shown(rest), /Internal note/);
	m.session = other;
	assert.match(shown(main), /Internal note/);
	m.session = mainSession;
	expectHidden(shown(main));
});

test("thinking either side of hidden text stays apart, and the message's own thinking folds are untouched", () => {
	const step = assistant([{ type: "thinking", thinking: "First thought" }, { type: "text", text: "Note" }, { type: "thinking", thinking: "Second thought" }], "stop");
	const c = new Container();
	c.addChild(step);
	wrapped(c);
	const before = new Map(step.thinkingVisibilityOverrides);
	assert.match(shown(c), /First thought\s+Second thought/);
	assert.doesNotMatch(shown(c), /Note/);
	// A click folding the first thought on the copy folds that one alone, and the message keeps its folds.
	c.handleMouse({ type: "click", button: "left", x: 2, y: 1, width: 80, height: c.render(80).length });
	assert.match(shown(c), /Thinking\.\.\.\s+Second thought/);
	assert.deepEqual(step.thinkingVisibilityOverrides, before);
});

test("the chat wraps once, and another wrapper of render composes with it in either order", () => {
	const callThrough = (c) => { const below = c.render; c.render = function (w) { return [...below.call(this, w), "MARK"]; }; return below; };
	// One that renders the children itself, as a projection does, and restores what it read.
	const projecting = (c) => {
		const below = c.render;
		c.render = (w) => [...c.children.flatMap((child) => child.render(w)), "PROJECTED"];
		return () => { c.render = below; };
	};
	for (const first of ["ours", "theirs"]) {
		const a = chat();
		if (first === "ours") { wrapped(a); wrapped(a); callThrough(a); } else { callThrough(a); wrapped(a); }
		expectHidden(shown(a));
		assert.match(shown(a), /MARK$/);
		const b = chat();
		let restore;
		if (first === "ours") { wrapped(b); restore = projecting(b); } else { restore = projecting(b); wrapped(b); }
		expectHidden(shown(b));
		assert.match(shown(b), /PROJECTED$/);
		restore();
		expectHidden(shown(b));
		assert.doesNotMatch(shown(b), /PROJECTED/);
	}
});

test("a chat whose render was deleted renders as its prototype's until wrapped again", () => {
	const c = wrapped();
	delete c.render;
	assert.match(shown(c), /Internal note/);
	wrapped(c);
	expectHidden(shown(c));
});

test("the hook wraps the chat of an interactive mode as it renders entries, and missing fields leave it alone", () => {
	const proto = { renderSessionEntries() { return this.chatContainer?.children.length; } };
	hookInteractiveMode(proto);
	const hooked = proto.renderSessionEntries;
	hookInteractiveMode(proto);
	assert.equal(proto.renderSessionEntries, hooked);
	const m = Object.assign(Object.create(proto), mode());
	assert.equal(m.renderSessionEntries(), 4);
	expectHidden(shown(m.chatContainer));
	// Without a chat, or a method to hook, nothing happens and nothing throws.
	assert.equal(Object.create(proto).renderSessionEntries(), undefined);
	assert.doesNotThrow(() => { hookInteractiveMode({}); hookInteractiveMode(undefined); wrapChat(undefined); wrapChat({}); wrapChat({ chatContainer: {} }); });
	// A chat of an interactive mode without a Session, or one that throws, shows everything.
	for (const session of [undefined, { getActiveToolNames() { throw new Error("stale"); } }]) {
		const bare = chat();
		wrapChat({ chatContainer: bare, session });
		assert.match(shown(bare), /Internal note/);
	}
});
