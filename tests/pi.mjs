import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

// Session locks and sockets of the tests stay out of the user's state directory.
// Socket paths must stay short, so the directory lives under /tmp.
if (!process.env.PI_AGENTS_STATE_DIR) {
	const state = mkdtempSync(join("/tmp", "pi-agents-state-"));
	process.env.PI_AGENTS_STATE_DIR = state;
	process.on("exit", () => rmSync(state, { recursive: true, force: true }));
}

// npm links `pi` to the package's `dist/bundle/cli.js`; Homebrew wraps it in a script beside `libexec`.
const bin = realpathSync(execFileSync("which", ["pi"], { encoding: "utf8" }).trim());
export const PI_PACKAGE = bin.endsWith(join("dist", "bundle", "cli.js"))
	? dirname(dirname(dirname(bin)))
	: join(dirname(dirname(bin)), "libexec/lib/node_modules/@earendil-works/pi-coding-agent");
export const EXTENSION = fileURLToPath(new URL("../src/index.ts", import.meta.url));

export const pi = await import(join(PI_PACKAGE, "dist/index.js"));
// Nested in a global install, beside it in a project's node_modules.
const AI_PACKAGE = [join(PI_PACKAGE, "node_modules/@earendil-works/pi-ai"), join(dirname(PI_PACKAGE), "pi-ai")].find((dir) => existsSync(dir));
export const ai = await import(join(AI_PACKAGE, "dist/index.js"));

export const textOf = (content) => typeof content === "string"
	? content
	: content.filter((block) => block.type === "text").map((block) => block.text).join("\n");

/** The notifications a Session has received. */
export const notificationsOf = (session) =>
	session.messages.filter((message) => message.role === "custom" && message.details?.results !== undefined);

/** Waits for a notification whose text matches `pattern`, and returns it. */
export const notification = (session, pattern) =>
	until(() => notificationsOf(session).find((message) => pattern.test(textOf(message.content))), `notification ${pattern}`);

/** A gate that holds work until opened. */
export function gate() {
	let open;
	const promise = new Promise((resolve) => { open = resolve; });
	return { promise, open };
}

/** Resolves with the first truthy value of `check`, polled until the deadline. */
export async function until(check, label, timeoutMs = 20000) {
	const deadline = Date.now() + timeoutMs;
	do {
		const value = await check();
		if (value) return value;
		await delay(10);
	} while (Date.now() < deadline);
	throw new Error(`Timed out: ${label}`);
}

/**
 * Creates a Session in `cwd` with the given extensions, whose faux model answers every request
 * with `route`. Other options go to `createAgentSession`.
 */
export async function createSession({ cwd, route, extensions, extensionFactories, ...options }) {
	const agentDir = process.env.PI_CODING_AGENT_DIR;
	const faux = ai.fauxProvider({ provider: "faux", models: [{ id: "model" }], tokensPerSecond: 0 });
	faux.setResponses(Array.from({ length: 200 }, () => route));
	const modelRuntime = await pi.ModelRuntime.create({ authPath: join(cwd, "auth.json"), modelsPath: null });
	modelRuntime.registerNativeProvider(faux.provider);
	const settingsManager = pi.SettingsManager.create(cwd, agentDir, { projectTrusted: true });
	const resourceLoader = new pi.DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, extensionFactories, additionalExtensionPaths: extensions });
	await resourceLoader.reload();
	const { session } = await pi.createAgentSession({ cwd, agentDir, settingsManager, resourceLoader, modelRuntime, model: faux.getModel(), ...options });
	return session;
}

export async function closeSession(session) {
	await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	session.dispose();
}

export const execTool = (session, name, args, { id = name, signal = new AbortController().signal } = {}) =>
	session.getToolDefinition(name).execute(id, args, signal, undefined, session.extensionRunner.createToolContext(id, signal));

export const plainTheme = { fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text };

const noop = () => {};
export const noopUiContext = (overrides = {}) => ({
	notify: noop, setStatus: noop, setWidget: noop, setFooter: noop, setTitle: noop, setWorkingMessage: noop,
	select: noop, confirm: noop, input: noop, editor: noop, custom: noop, onTerminalInput: () => noop, ...overrides,
});

const BUILTINS = { codemode: "createCodemodeExtension", tool_search: "createToolSearchExtension", mcp: "createMcpExtension" };
export const builtinExtensions = (...names) => names.map((name) => ({ name, builtin: true, factory: pi[BUILTINS[name]]() }));

export const runtimeNode = (session) =>
	globalThis[Symbol.for("pi-agents:runtime")].nodes.get(session.sessionManager.getSessionId());

export function renderNotice(session, message, options = {}) {
	pi.initTheme("dark");
	const component = session.extensionRunner.getMessageRenderer("pi-agents")(message, { expanded: false, outputPad: 1, ...options }, plainTheme);
	return component && stripVTControlCharacters(component.render(10000).map((line) => line.trimEnd()).join("\n"));
}

export const openTasks = (session, custom) => {
	const runner = session.extensionRunner;
	return runner.getCommand("tasks").handler("", { ...runner.createCommandContext(), ui: { notify: noop, custom } });
};

export async function openTasksViewer(session, targetId, inspect, { rows = 60, columns = 100 } = {}) {
	pi.initTheme();
	const { theme } = await import(join(PI_PACKAGE, "dist/modes/interactive/theme/theme.js"));
	let selected = false;
	let result;
	await openTasks(session, async (factory) => {
		if (!selected) return (selected = true, targetId);
		const viewer = factory({ terminal: { rows, columns }, requestRender: noop }, theme, { matches: () => false, getKeys: () => [] }, noop);
		try { result = await inspect(viewer); }
		finally { viewer.dispose(); }
	});
	return result;
}
