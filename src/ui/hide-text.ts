import { AssistantMessageComponent, InteractiveMode } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";

// While message_user is active, as only for a main Agent with messageUser, the user reads only what it says, so the
// transcript of the mode's Session leaves out an assistant message's text and keeps its thinking, its error, and every
// other component.
// Pi's private fields read here may be missing in other versions; without them nothing is hidden.
type Name = "render" | "handleMouse";
type Chat = { children: Component[] } & Partial<Record<Name, unknown>>;
type Mode = { chatContainer?: Chat; session?: { getActiveToolNames?(): string[] } };
type Content = { type: string };
type Source = {
	lastMessage?: { content?: Content[] }; contentContainer?: { children?: unknown }; isStreaming?: boolean;
	hideThinkingBlock?: boolean; markdownTheme?: unknown; hiddenThinkingLabel?: string; outputPad?: number;
	markdownTransformers?: unknown; messageId?: unknown; timestamp?: unknown; thinkingVisibilityOverrides?: unknown;
};
type State = {
	hooked: WeakSet<object>; getters: WeakSet<object>; modes: WeakMap<object, Mode>;
	copies: WeakMap<object, { key: unknown; hide: unknown; copy: Component }>; shown: WeakSet<object>;
};

// Shared across reloads of the extension, which install each wrapper once per prototype and per chat.
const state: State = ((globalThis as Record<symbol, State>)[Symbol.for("pi-agents.hide-assistant-text.v3")] ??= {
	hooked: new WeakSet(), getters: new WeakSet(), modes: new WeakMap(), copies: new WeakMap(), shown: new WeakSet(),
});

const hiding = (chat: Chat) => {
	try { return state.modes.get(chat)?.session?.getActiveToolNames?.().includes("message_user") === true; }
	catch { return false; }
};

/** The component shown for `child`: a copy without text for an assistant message with text, else `child`. */
function shownAs(child: Component): Component {
	if (!(child instanceof AssistantMessageComponent)) return child;
	const src = child as unknown as Source, message = src.lastMessage, key = src.contentContainer?.children;
	if (!Array.isArray(message?.content) || !Array.isArray(key) || !message.content.some(p => p.type === "text")) return child;
	let cached = state.copies.get(child);
	// Pi's updateContent, which every change of the message or its display goes through, gives the content a new array.
	if (cached?.key !== key) {
		const copy = new (AssistantMessageComponent as new (...args: unknown[]) => AssistantMessageComponent)(undefined, src.hideThinkingBlock, src.markdownTheme,
			src.hiddenThinkingLabel, src.outputPad, src.markdownTransformers, src.messageId, src.timestamp);
		// The copy's thinking starts folded as the message's, and keeps what was toggled on the copy until thinking is shown or hidden for all.
		const from = (cached && cached.hide === src.hideThinkingBlock ? cached.copy : src) as Source;
		if (from.thinkingVisibilityOverrides instanceof Map) (copy as unknown as Source).thinkingVisibilityOverrides = new Map(from.thinkingVisibilityOverrides);
		// Emptied, not dropped, text keeps the thinking on either side of it apart.
		copy.updateContent({ ...message, content: message.content.map(p => p.type === "text" ? { ...p, text: "" } : p) } as never, src.isStreaming === true);
		state.copies.set(child, cached = { key, hide: src.hideThinkingBlock, copy });
	}
	return cached.copy;
}

function through(chat: Chat, fn: (...args: unknown[]) => unknown, self: unknown, args: unknown[]): unknown {
	const own = chat.children;
	if (!Array.isArray(own) || state.shown.has(own) || !hiding(chat)) return fn.apply(self, args);
	let changed = false;
	const shown = own.map(c => { const s = shownAs(c); changed ||= s !== c; return s; });
	if (!changed) return fn.apply(self, args);
	state.shown.add(shown);
	chat.children = shown;
	try { return fn.apply(self, args); } finally { if (chat.children === shown) chat.children = own; }
}

/**
 * Makes `chat.render` and `chat.handleMouse` of `mode` see the children as shown. What another extension assigns to them
 * runs inside, so it sees them too, whichever wraps first; assigning back what it read restores the layer below.
 * Deleting one leaves the prototype's, until the next call wraps it again.
 */
export function wrapChat(mode: Mode | undefined): void {
	const chat = mode?.chatContainer;
	if (!chat || typeof chat !== "object" || !Array.isArray(chat.children)) return;
	state.modes.set(chat, mode);
	for (const name of ["render", "handleMouse"] as const) {
		const own = Object.getOwnPropertyDescriptor(chat, name);
		if (own?.get && state.getters.has(own.get)) continue;
		const inherited = function (this: unknown, ...args: unknown[]) {
			return (Object.getPrototypeOf(chat)[name] as (...a: unknown[]) => unknown).apply(this, args);
		};
		if (typeof (own ? own.value : Object.getPrototypeOf(chat)?.[name]) !== "function") continue;
		let inner: unknown = own ? own.value : inherited;
		const views = new WeakMap<object, unknown>(), layers = new WeakMap<object, unknown>();
		const get = () => {
			if (typeof inner !== "function") return inner;
			let v = views.get(inner);
			if (!v) {
				const fn = inner as (...a: unknown[]) => unknown;
				v = function (this: unknown, ...args: unknown[]) { return through(chat, fn, this, args); };
				views.set(fn, v); layers.set(v as object, fn);
			}
			return v;
		};
		state.getters.add(get);
		Object.defineProperty(chat, name, {
			configurable: true, get,
			set: (v: unknown) => { inner = (typeof v === "function" && layers.get(v)) || v; },
		});
	}
}

/** Wraps the chat of every interactive mode as it renders a Session's entries, as on startup, a switch, or a reload. */
export function hookInteractiveMode(proto: unknown = (InteractiveMode as { prototype?: unknown } | undefined)?.prototype): void {
	const p = proto as { renderSessionEntries?: unknown } | undefined;
	if (!p || state.hooked.has(p)) return;
	const original = p.renderSessionEntries;
	if (typeof original !== "function") return;
	state.hooked.add(p);
	p.renderSessionEntries = function (this: Mode, ...args: unknown[]) {
		try { wrapChat(this); } catch {}
		return original.apply(this, args);
	};
}
