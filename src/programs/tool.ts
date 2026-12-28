import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Box } from "@earendil-works/pi-tui";
import { randomUUID } from "node:crypto";
import { writeSync } from "node:fs";
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Type } from "typebox";
import { SUBMIT_RESULT_TOOL_NAME, type Limits } from "../agents/agents.ts";
import { CANCELLED_BY_USER, nodes, OFFLINE_RESULT, trackTreeWork, treeChanged, type AgentNode } from "../agents/registry.ts";
import { deferred, settlesBy, throwSettled, waitText } from "../agents/wait.ts";
import { rejectFields } from "../../core/fields.ts";
import { agentSession, lane, steerQueued } from "../roots/rpc-patches.ts";
import { pendingNamespaces, programDescription, programLoadout, programRenderers, type PiCodemode } from "./codemode.ts";
import { CLEANUP_TIMEOUT_MS, executeProgram, PROGRAM_TOOL_NAME, programScope, withAgentPrefix, type ModelUsage, type ProgramRunOptions } from "./execute.ts";
import { commandSession, runDetached } from "./pi-patches.ts";
import { CLEANUP_ERROR, programListLine } from "./programs.ts";
import { PROGRAM_MESSAGE, runOutput } from "../roots/paths.mjs";

const PROGRAM_DESCRIPTION = `Run JavaScript that composes tool calls and Agents; only its output and return value reach the caller. \`run\` runs a Program in the foreground, or in the background with \`background\`; \`wait\` waits for background Programs to end; \`list\` lists background Programs; \`stop\` stops a running Program. When a background Program ends, the caller receives a notification with the result.

Program code is the body of an async function. It calls the caller's tools through \`tools.*\`, which excludes \`program\`, and creates Agents through \`agent()\`. These Agents belong to the Program, are isolated from other Agents, and go offline when it ends.

\`program\` replaces the \`codemode\` tool; wherever \`codemode\` is mentioned, use \`program\`.`;

const AGENT_API = `Agent API:
\`\`\`ts
type JsonSchema = boolean | Record<string, unknown>;
interface AgentOptions {
  /** Default: generated, unique within the Program. */
  name?: string;
  /** Default: the caller's cwd. */
  cwd?: string;
  /** \`fresh\` starts without the caller's conversation; \`fork\` snapshots it. Default: \`fresh\`. */
  context?: "fresh" | "fork";
  /** provider/modelId. Default: the caller's model. */
  model?: string;
  /** Default: the caller's level. */
  thinkingLevel?: string;
}
interface SendOptions {
  /** Default: \`followUp\`. */
  deliverAs?: "followUp" | "steer" | "write";
  /** \`followUp\` only. The Agent must submit a value matching it. */
  schema?: JsonSchema;
  /** \`followUp\` only. Seconds before the input fails. Default: none. */
  timeout?: number;
}
interface AgentHandle {
  readonly id: string;
  readonly name: string;
  /** Resolves with the answer, or with the submitted value when \`schema\` is set; a write resolves with \`undefined\` once accepted. Throws if the input fails, is cancelled, or times out. */
  send(message: string, options?: SendOptions): Promise<unknown>;
  /** Interrupts the Agent's current turn and queued inputs; the Agent stays usable. */
  interrupt(): Promise<void>;
}

/** Creates an idle Agent that belongs to the Program. */
declare function agent(options?: AgentOptions): AgentHandle;
\`\`\``;

/** The parameters each action does not take. */
const REJECTED = { run: ["target", "limit", "offset"], wait: ["code", "background", "limit", "offset"], list: ["code", "background", "timeout", "target"], stop: ["code", "background", "timeout", "limit", "offset"] };
const BACKGROUND_AFTER_MS = Number(process.env.PI_AGENTS_BACKGROUND_AFTER_MS ?? 120_000);
interface ProgramCall { path: string; args?: string; code: string; }
interface ProgramMessageDetails { call: ProgramCall; calls?: unknown[]; fullOutputPath?: string; isError: boolean; }

export function registerProgramTools(
	pi: ExtensionAPI,
	{ agentDir, settings, piCodemode, requireNode }: { agentDir: string; settings: Limits & { extensions: string[] }; piCodemode: PiCodemode; requireNode: (c: ExtensionContext) => AgentNode },
): { shutdown(): Promise<void> } {
	const renderers = programRenderers(piCodemode);
	const commands = new Set<{ abort(): void; done: Promise<void>; abandoned(): boolean }>();

	const runProgram = async (
		id: string, caller: AgentNode, toolCallId: string, code: string, signal: AbortSignal, current: Parameters<typeof executeProgram>[3],
		{ background, args, ...options }: Pick<ProgramRunOptions, "timeout" | "onUpdate" | "detached" | "abort"> & { background?: boolean; args?: string },
	) => {
		const scope = programScope(id, caller, pi, current, { agentDir, limits: settings, extensions: settings.extensions, background: background === true });
		const modelUsage = new Map<string, ModelUsage>();
		let run: Awaited<ReturnType<typeof executeProgram>> | undefined;
		try {
			run = await executeProgram(toolCallId, code, signal, current, {
				...options, modelUsage, globals: scope.globals,
				prepare: src => withAgentPrefix(args === undefined ? src : `const args = ${JSON.stringify(args)};${src}`),
				appendEntry: (t, d) => pi.appendEntry(t, d),
				getToolNamespace: name => pi.getAllTools().find(t => t.name === name)?.namespace,
				getToolGuidelines: () => new Map(pi.getAllTools().map(t => [t.name, t.promptGuidelines ?? []])),
				getPendingNamespaces: () => pendingNamespaces(pi),
			});
		} finally {
			const deadline = Date.now() + CLEANUP_TIMEOUT_MS;
			const stopped = await Promise.all([run ? settlesBy(run.toolCalls, deadline) : true, scope.close().then(() => true, () => false)]);
			if (run && stopped.includes(false)) { run.result.content.push({ type: "text", text: CLEANUP_ERROR }); run.result.isError = true; run.abandoned = true; }
			if (!run || options.detached()) for (const r of modelUsage.values()) (pi as { appendUsage?(r: object): void }).appendUsage?.({ kind: "program", ...r });
		}
		return run;
	};

	pi.registerTool({
		name: SUBMIT_RESULT_TOOL_NAME, label: "Submit Result",
		description: "Submit the result that the current input asks for. `value` must match the JSON Schema given in the input; an invalid value is rejected with the reasons.",
		promptSnippet: "Submit the result that the current input asks for", exposure: "model-only", defaultActive: false,
		parameters: Type.Object({ value: Type.Unknown({ description: "The result, matching the JSON Schema given in the input." }) }),
		async execute(_id, params, _s, _u, current) {
			const self = requireNode(current), owner = self.ownerId === undefined ? undefined : nodes.get(self.ownerId);
			if (!owner) throw new Error("No current input asks for a result.");
			owner.agents.submit(self.id, params.value);
			// An accepted value ends the turn when it is the only tool call of its batch, as Pi ends a batch only all of whose
			// results terminate; queued steers still go in.
			return { content: [{ type: "text", text: "Result submitted." }], details: {}, terminate: true };
		},
	});

	const codemodeReach = piCodemode.createCodemodeToolDefinition({}).reachesTools;
	pi.registerTool({
		name: PROGRAM_TOOL_NAME, label: "Program", exposure: "model-only", defaultActive: false,
		prepareLoadout: programLoadout(pi, piCodemode, PROGRAM_DESCRIPTION, AGENT_API),
		reachesTools: (input: { action?: string; code?: unknown }) => (input.action ?? "run") === "run" ? codemodeReach({ code: input.code }) : [],
		// From Pi 1.11, the model's direct call of a tool only scripts reach gets this in place of "Tool X not found", as codemode's.
		...{ directCallError: (name: string, loadout: { declared: readonly { name: string }[]; callable: readonly { name: string }[] }) =>
			loadout.declared.some(t => t.name === name) || !loadout.callable.some(t => t.name === name) ? undefined
				: `Tool ${name} is not available as a direct tool call: call it from a program script, as \`await tools.${piCodemode.toCodemodeIdentifier(name)}(args)\`` },
		...renderers, description: programDescription(piCodemode, PROGRAM_DESCRIPTION, AGENT_API),
		promptSnippet: "Run JavaScript that composes tool calls and Agents",
		promptGuidelines: [
			"Use `program(action='run', code=...)` to call tools or Agents several times without a model turn between the calls, for example to read many files, filter large tool output, fan out Agents, or loop until a condition holds.",
			"In `program` scripts, use `Promise.allSettled` for independent calls. Return only what the caller needs; use `text()` for progress worth reading.",
			"Use `background=true` for long Programs, and `program(action='wait', ...)` only when your next step or answer depends on their results.",
		],
		parameters: Type.Object({
			action: StringEnum(["run", "wait", "list", "stop"] as const, { description: "Operation and applicable parameters: `run(code, background?, timeout?)`, `wait(target?, timeout?)`, `list(limit?, offset?)`, or `stop(target)`." }),
			code: Type.Optional(Type.String({ description: "JavaScript async-function body for `run`." })),
			background: Type.Optional(Type.Boolean({ description: "Whether `run` returns the Program ID at once (default: false)." })),
			timeout: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "Maximum seconds. For `run` (default: none), expiry stops the Program. For `wait` (default: 300, min: 10, max: 3600), expiry does not stop Programs." })),
			target: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())], { description: "Program ID or unique ID prefix for `wait` or `stop`. `wait` also accepts an array. When omitted for `wait`, selects running Programs." })),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, description: "Maximum Programs returned by `list` (default: 20, max: 200)." })),
			offset: Type.Optional(Type.Integer({ minimum: 0, description: "Number of Programs to skip for `list` (default: 0)." })),
		}),
		async execute(toolCallId, params, signal, onUpdate, current) {
			const self = requireNode(current), programs = self.programs!;
			const targets = params.target === undefined ? undefined : Array.isArray(params.target) ? params.target : [params.target];
			switch (params.action) {
				case "run": {
					rejectFields(params, "run", REJECTED);
					if (!params.code?.trim()) throw new Error("`code` is required for `run`.");
					const code = params.code;
					if (params.background) {
						const r = programs.start(code, (id, sig, abort, u) => runProgram(id, self, toolCallId, code, sig, current, { timeout: params.timeout, background: true, detached: () => true, abort, onUpdate: u }));
						return { content: [{ type: "text", text: `Program ${programs.label(r)} started.` }], details: { id: r.id } };
					}
					const id = randomUUID(), startedAt = Date.now(), controller = new AbortController();
					const stopRun = () => controller.abort(signal?.reason);
					signal?.aborted ? stopRun() : signal?.addEventListener("abort", stopRun, { once: true });
					let moved = false, update = onUpdate, partial: Parameters<NonNullable<typeof onUpdate>>[0] | undefined;
					const running = runProgram(id, self, toolCallId, code, controller.signal, current, {
						timeout: params.timeout, detached: () => moved, abort: () => controller.abort(new Error(CANCELLED_BY_USER)),
						onUpdate: r => { partial = r; update?.(r); },
					});
					const session = agentSession(current.sessionManager);
					const printing = self.ownerId === undefined && (current.mode === "print" || current.mode === "json" || (session !== undefined && lane(session).holder !== undefined));
					return self.agents.whileSuspended(async () => {
						const timer = new AbortController();
						let ran;
						try { ran = await (printing || controller.signal.aborted ? running : Promise.race([running, delay(BACKGROUND_AFTER_MS, undefined, { signal: timer.signal })])); }
						finally { timer.abort(); signal?.removeEventListener("abort", stopRun); }
						if (ran) return ran.result;
						if (signal?.aborted || controller.signal.aborted) return (await running).result;
						moved = true;
						const node = nodes.get(id);
						if (node) { node.background = true; treeChanged(); }
						const record = programs.add(id, code, startedAt, controller, u => { update = u; if (partial) u(partial); return running; });
						return { content: [{ type: "text" as const, text: `Program ${programs.label(record)} moved to the background.` }], details: { id } };
					}, signal);
				}
				case "wait": {
					rejectFields(params, "wait", REJECTED);
					const timeout = params.timeout ?? 300;
					if (timeout < 10 || timeout > 3600) throw new Error("`timeout` must be between 10 and 3600 seconds for `wait`.");
					const selected = programs.select(targets), session = agentSession(current.sessionManager);
					onUpdate?.({ content: [], details: undefined });
					const doWait = () => programs.wait(selected, timeout, signal, () => steerQueued(session?.agent) || self.heldReports?.() === true);
					const { end, running } = programs.running(selected) ? await self.agents.whileSuspended(doWait, signal, true) : await doWait();
					return {
						content: [{ type: "text", text: waitText(end, "Programs", `Still running: ${running.map(r => programs.label(r)).join(", ")}`) }],
						details: { running: running.map(r => r.id), ...(end === "timedOut" && { timedOut: true }), ...(end === "interrupted" && { interrupted: true }) },
					};
				}
				case "list": {
					rejectFields(params, "list", REJECTED);
					const offset = params.offset ?? 0, limit = params.limit ?? 20, records = programs.list(), page = records.slice(offset, offset + limit);
					const details = { total: records.length, programs: page.map(({ id, state }) => ({ id, state })) };
					if (!page.length) return { content: [{ type: "text", text: "No Programs." }], details };
					const ids = programs.ids(), lines = page.map(r => programListLine(r, ids)), rem = records.length - offset - page.length;
					if (rem > 0) lines.push(`[${rem} more results. Use offset=${offset + page.length} to continue.]`);
					return { content: [{ type: "text", text: lines.join("\n") }], details };
				}
				case "stop": {
					rejectFields(params, "stop", REJECTED);
					if (!targets?.length) throw new Error("`target` is required for `stop`.");
					if (targets.length > 1) throw new Error("`target` must name one Program for `stop`.");
					const program = programs.target(targets[0]!), stopped = await programs.stop(program);
					return { content: [{ type: "text", text: `Program ${programs.label(program.record)} ${stopped ? "stopped" : "has already ended"}.` }], details: { id: program.record.id, stopped } };
				}
			}
		},
	});

	const renderRun = (call: ProgramCall, result: { content: unknown[]; details?: unknown }, isPartial: boolean, isError: boolean, expanded: boolean, outputPad: number, theme: Theme, state = {}) => {
		const box = new Box(outputPad, 1, t => theme.bg(isPartial ? "toolPendingBg" : isError ? "toolErrorBg" : "toolSuccessBg", t));
		const ctx = { args: call, state, executionStarted: true, expanded, isError, showImages: false, isPartial } as never;
		box.addChild(renderers.renderCall!(call, theme, ctx));
		box.addChild(renderers.renderResult!(result as never, { expanded, isPartial }, theme, ctx));
		return box;
	};

	pi.registerCommand(PROGRAM_TOOL_NAME, {
		description: "Run the Program script in a file, with the text after the path as `args`",
		handler: async (text: string, current: ExtensionCommandContext) => {
			try {
				const self = requireNode(current), session = commandSession()!, [, file, args = ""] = /^(\S+)\s*([\s\S]*)$/.exec(text.trim()) ?? [];
				if (!file) { if (!current.hasUI) throw new Error("Usage: /program <path> [args]"); return current.ui.notify("Usage: /program <path> [args]", "error"); }
				const controller = new AbortController(), stop = { abort: () => controller.abort(new Error(CANCELLED_BY_USER)) }, done = deferred();
				session._bashAbortControllers.add(stop);
				let closing = false, abandoned = false, partial: { content: unknown[]; details?: unknown; isError?: boolean } = { content: [] }, ended = false;
				let tui: { requestRender(): void } | undefined, call: ProgramCall, run: Awaited<ReturnType<typeof runProgram>>;
				const command = { abort: () => { closing = true; controller.abort(new Error(OFFLINE_RESULT)); }, done: done.promise, abandoned: () => abandoned };
				commands.add(command);
				const release = trackTreeWork(self.rootId), toolCallId = `program-command-${randomUUID()}`, widget = `${PROGRAM_MESSAGE}:${toolCallId}`, shown = current.mode === "tui";
				try {
					const code = await readFile(path.resolve(current.cwd, file), "utf8");
					if (closing || controller.signal.aborted) return;
					call = { path: file, ...(args && { args }), code };
					if (shown) {
						current.ui.setWidget(widget, (ui, theme) => {
							tui = ui; const pad = pi.getSettings().outputPad === 0 ? 0 : 1, st = {};
							return { render: (w: number) => renderRun(call, partial, !ended, partial.isError === true, current.ui.getToolsExpanded(), pad, theme, st).render(w), invalidate() {} };
						});
					}
					const blocked = await runDetached<{ block?: boolean; reason?: string } | undefined>(session, controller.signal, stop.abort, () => session._beforeToolCall({ toolCall: { name: PROGRAM_TOOL_NAME, id: toolCallId }, args: { action: "run", code } }));
					if (blocked?.block) throw new Error(blocked.reason || "Tool execution was blocked");
					if (closing || controller.signal.aborted) { if (shown) current.ui.setWidget(widget, undefined); return; }
					run = await runProgram(randomUUID(), self, toolCallId, code, controller.signal, session._extensionRunner.createToolContext(toolCallId, controller.signal), {
						detached: () => true, abort: stop.abort, args, onUpdate: r => { partial = r; tui?.requestRender(); },
					});
					if (run.abandoned) abandoned = true;
				} catch (e) { if (shown) current.ui.setWidget(widget, undefined); throw e; }
				finally { session._bashAbortControllers.delete(stop); commands.delete(command); done.resolve(); release(); }
				if (closing) { if (shown) current.ui.setWidget(widget, undefined); return; }
				const { result } = run, { calls, fullOutputPath } = (result.details ?? {}) as { calls?: unknown[]; fullOutputPath?: string };
				const details: ProgramMessageDetails = { call, calls, ...(fullOutputPath && { fullOutputPath }), isError: result.isError === true };
				if (shown) {
					partial = result; ended = true; tui?.requestRender();
					const unsub = session.subscribe((ev: { type: string; message?: { details?: unknown } }) => {
						if (ev.type === "message_start" && ev.message?.details === details) { unsub(); current.ui.setWidget(widget, undefined); }
					});
				}
				const send = () => pi.sendMessage({ customType: PROGRAM_MESSAGE, content: [{ type: "text", text: `Ran \`/program ${text.trim()}\`\n` }, ...result.content], display: true, details }, { triggerTurn: false });
				if (session.isStreaming) { const unsub = session.subscribe((ev: { type: string }) => { if (ev.type === "agent_settled") { unsub(); send(); } }); }
				else send();
				if (current.mode !== "print") return;
				const body = runOutput(result.content);
				if (result.isError) { process.stderr.write(`${body}\n`); process.exitCode = 1; }
				else {
					let rest = Buffer.from(`${body}\n`);
					while (rest.length) {
						try { rest = rest.subarray(writeSync(1, rest)); }
						catch (e) { if ((e as NodeJS.ErrnoException).code !== "EAGAIN") throw e; await delay(10); }
					}
				}
			} catch (e) { if (current.mode === "print") process.exitCode = 1; throw e; }
		},
	});

	pi.registerMessageRenderer<ProgramMessageDetails>(PROGRAM_MESSAGE, (msg, { expanded, outputPad }, theme) => {
		if (!msg.details) return undefined;
		return renderRun(msg.details.call, { content: (msg.content as unknown[]).slice(1), details: { calls: msg.details.calls, fullOutputPath: msg.details.fullOutputPath } }, false, msg.details.isError, expanded, outputPad, theme);
	});

	return {
		async shutdown(): Promise<void> {
			if (!commands.size) return;
			const deadline = Date.now() + CLEANUP_TIMEOUT_MS;
			throwSettled(await Promise.allSettled([...commands].map(async c => {
				c.abort();
				if (!await settlesBy(c.done, deadline) || c.abandoned()) throw new Error("A /program command did not stop within the timeout and may still be running.");
			})));
		},
	};
}
