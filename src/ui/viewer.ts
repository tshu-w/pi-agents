import {
	AssistantMessageComponent, BashExecutionComponent, BranchSummaryMessageComponent, CompactionSummaryMessageComponent,
	CustomEditor, CustomMessageComponent, DynamicBorder, FooterComponent, getMarkdownTheme, getSelectListTheme, keyHint,
	keyText, parseSkillBlock, SkillInvocationMessageComponent, ToolExecutionComponent, UserMessageComponent,
	type AgentSession, type AgentSessionEvent, type ExtensionContext, type ReadonlyFooterDataProvider, type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	Container, fuzzyFilter, Input, isViewportTUI, Loader, ScrollView, SelectList, Spacer, Text, truncateToWidth, visibleWidth, VStack,
	type Component, type Focusable, type KeybindingsManager, type SelectItem, type TUI, type TuiMouseEvent, type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { execFileSync } from "node:child_process";
import { MESSAGE_TYPE, nodes, onTreeChange, programLabel, tasksOf, type AgentNode, type Entry, type Task } from "../agents/registry.ts";
import { latestActivity } from "../agents/search.ts";
import { PROGRAM_TOOL_NAME } from "../programs/execute.ts";
import type { Programs } from "../programs/programs.ts";
import { agentSession } from "../roots/rpc-patches.ts";

type Message = AgentSession["messages"][number];
type ToolResult = Parameters<ToolExecutionComponent["updateResult"]>[0];
type StatusIndicator = Parameters<CustomEditor["setWorkingStatusIndicator"]>[0];
type Conversation = NonNullable<ReturnType<AgentNode["agents"]["conversation"]>>;
type ToolCall = Extract<Extract<Message, { role: "assistant" }>["content"][number], { type: "toolCall" }>;

function stopTimer(tool: ToolExecutionComponent): void {
	const s = (tool as unknown as { rendererState: { interval?: ReturnType<typeof setInterval> } }).rendererState;
	clearInterval(s.interval); s.interval = undefined;
}

class WorkingStatus extends Loader {
	renderInBorder(w: number): string { const l = super.render(w + 2)[1] ?? ""; return truncateToWidth(l.startsWith(" ") ? l.slice(1).trimEnd() : l.trimEnd(), w, ""); }
	renderSpinnerInBorder(w: number): string { return truncateToWidth(this.getRenderedIndicator(), w, ""); }
	dispose(): void { this.stop(); }
}

function footerData(cwd: string, ctx: ExtensionContext): ReadonlyFooterDataProvider {
	let branch: string | null = null;
	try { branch = execFileSync("git", ["-C", cwd, "branch", "--show-current"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null; } catch {}
	const providers = new Set(ctx.modelRegistry.getAvailable().map(m => m.provider)).size;
	return { getGitBranch: () => branch, getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => providers, onBranchChange: () => () => {} };
}

function scrollKey(keys: KeybindingsManager, data: string, page: number): number | undefined {
	const half = Math.ceil(page / 2);
	const moves = [["pageUp", page], ["pageDown", -page], ["halfPageUp", half], ["halfPageDown", -half], ["lineUp", 1], ["lineDown", -1], ["top", Infinity], ["bottom", -Infinity]] as const;
	return moves.find(([a]) => keys.matches(data, `tui.altScreen.${a}`))?.[1];
}

class AgentViewer implements Component, Focusable {
	private readonly editor: CustomEditor;
	private readonly transcript = new Container();
	private readonly footer: FooterComponent;
	private tui: TUI; private theme: Theme; private keys: KeybindingsManager; private ctx: ExtensionContext; private owner: AgentNode; private entry: Entry;
	private session?: AgentSession; private streaming?: Message; private live?: { component: AssistantMessageComponent; calls: Set<string> };
	private tools = new Map<string, ToolExecutionComponent>(); private running = new Map<string, { partial?: ToolResult }>();
	private shown = 0; private last?: Message; private ended = 0; private expanded = false; private scroll = 0; private fullscreen: boolean;
	private status = ""; private indicator?: WorkingStatus; private disposers: Array<() => void> = []; private _focused = false;

	constructor(tui: TUI, theme: Theme, keys: KeybindingsManager, ctx: ExtensionContext, owner: AgentNode, entry: Entry, session: AgentSession, paddingX: number, done: () => void) {
		this.tui = tui; this.theme = theme; this.keys = keys; this.ctx = ctx; this.owner = owner; this.entry = entry;
		this.footer = new FooterComponent(session, footerData(entry.cwd, ctx));
		this.editor = new CustomEditor(tui, { borderColor: t => theme.fg("border", t), selectList: getSelectListTheme() }, keys as never, { paddingX, embedWorkingStatus: true });
		this.editor.onSubmit = t => this.send(t, "steer");
		this.editor.onEscape = () => this.abort();
		this.editor.onAction("app.clear", () => { this.editor.getText() ? this.editor.setText("") : done(); });
		this.editor.onAction("app.message.followUp", () => this.send(this.editor.getText(), "followUp"));
		this.editor.onAction("app.tools.expand", () => {
			this.expanded = !this.expanded;
			for (const c of this.transcript.children) (c as { setExpanded?: (e: boolean) => void }).setExpanded?.(this.expanded);
			this.tui.requestRender();
		});
		this.disposers.push(onTreeChange(() => { this.attach(); this.tui.requestRender(); }));
		this.attach();
		this.fullscreen = isViewportTUI(tui);
		if (isViewportTUI(tui)) {
			const prev = (tui as unknown as { layoutRoot?: Component }).layoutRoot;
			const part = (render: (w: number) => readonly string[]): Component => ({ render, invalidate: () => this.invalidate() });
			const view = new ScrollView(part(w => (this.prepare(), this.transcript.render(w))), {
				follow: "end", primary: true, overscroll: "chain", scrollbar: agentSession(ctx.sessionManager)!.settingsManager.getFullscreenScrollbar(),
				scrollbarTrackStyle: t => theme.fg("scrollbarTrack", t), scrollbarThumbStyle: t => theme.fg("scrollbarThumb", t),
			});
			const dock = [part(w => [" ".repeat(w), ...this.renderQueue(w)]), this.editor, part(w => this.renderFooter(w))];
			tui.setLayoutRoot(new VStack([{ component: view, basis: 0, grow: 1, shrink: 1, minSize: 1 }, { component: new VStack(dock.map(component => ({ component, shrink: 1, minSize: 0 }))), basis: "auto", grow: 0, shrink: 1, minSize: 1 }]));
			this.disposers.push(() => tui.setLayoutRoot(prev));
		}
	}

	get focused() { return this._focused; }
	set focused(v: boolean) { this._focused = v; this.editor.focused = v; }

	handleInput(data: string): void {
		const lines = this.fullscreen ? undefined : scrollKey(this.keys, data, Math.max(1, this.tui.terminal.rows - 8));
		if (lines !== undefined) this.scroll = Math.max(0, this.scroll + lines); else this.editor.handleInput(data);
		this.tui.requestRender();
	}

	render(w: number): string[] {
		if (this.fullscreen) return [];
		const queue = this.renderQueue(w), editor = this.editor.render(w), footer = this.renderFooter(w);
		const budget = Math.max(1, this.tui.terminal.rows - queue.length - editor.length - footer.length - 1);
		this.prepare();
		const lines = this.transcript.render(w);
		this.scroll = Math.min(this.scroll, Math.max(0, lines.length - budget));
		const end = lines.length - this.scroll, shown = lines.slice(Math.max(0, end - budget), end), blank = " ".repeat(w);
		return [...Array(budget - shown.length).fill(blank), ...shown, blank, ...queue, ...editor, ...footer];
	}

	private renderQueue(w: number): string[] {
		this.prepare();
		return this.owner.agents.userQueue(this.entry.id).map(({ text, delivery }) =>
			truncateToWidth(this.theme.fg("dim", ` ${delivery === "steer" ? "Steering" : "Follow-up"}: ${text.replace(/\s+/g, " ")}`), w));
	}

	private renderFooter(w: number): string[] {
		const [cwd = "", ...rest] = this.footer.render(w), back = this.theme.fg("accent", `${keyText("app.clear")} back`);
		const gap = w - visibleWidth(cwd) - visibleWidth(back);
		return [gap >= 2 ? cwd + " ".repeat(gap) + back : cwd, ...rest];
	}

	invalidate(): void { this.transcript.invalidate(); this.editor.invalidate(); }
	dispose(): void { this.indicator?.dispose(); this.footer.dispose(); for (const t of this.tools.values()) stopTimer(t); for (const d of this.disposers.splice(0)) d(); }

	private send(text: string, delivery: "followUp" | "steer"): void {
		const trimmed = text.trim(); if (!trimmed) return;
		try { this.owner.agents.prompt(this.entry.id, trimmed, delivery); this.editor.addToHistory(trimmed); this.editor.setText(""); this.scroll = 0; this.tui.requestRender(); }
		catch (e) { this.ctx.ui.notify(e instanceof Error ? e.message : String(e), "error"); }
	}

	private abort(): void {
		const queued = this.owner.agents.userQueue(this.entry.id, true).map(i => i.text).join("\n\n");
		if (queued) this.editor.setText([queued, this.editor.getText()].filter(t => t.trim()).join("\n\n"));
		this.owner.agents.abortAgent(this.entry.id).catch((e: unknown) => this.ctx.ui.notify(e instanceof Error ? e.message : String(e), "error"));
	}

	private attach(): void {
		const session = this.owner.agents.conversation(this.entry.id)?.session;
		if (!session || session === this.session) return;
		this.session = session;
		this.disposers.push(session.subscribe((ev: AgentSessionEvent) => {
			if (ev.type === "message_start" || ev.type === "message_update") this.streaming = ev.message;
			else if (ev.type === "message_end") this.streaming = undefined;
			else if (ev.type === "tool_execution_start") { this.running.set(ev.toolCallId, {}); this.tools.get(ev.toolCallId)?.markExecutionStarted(); }
			else if (ev.type === "tool_execution_update") { const t = this.running.get(ev.toolCallId); if (t) t.partial = ev.partialResult as ToolResult; this.tools.get(ev.toolCallId)?.updateResult(ev.partialResult as ToolResult, true); }
			else if (ev.type === "tool_execution_end") this.running.delete(ev.toolCallId);
			if (ev.type === "message_update" && this.live && ev.message.role === "assistant") {
				this.live.component.updateContent(ev.message, true);
				const conv = this.owner.agents.conversation(this.entry.id);
				for (const p of ev.message.content) {
					if (p.type !== "toolCall") continue;
					if (this.live.calls.has(p.id)) this.tools.get(p.id)?.updateArgs(p.arguments);
					else if (conv) this.addTool(p, conv, this.display(conv), this.live.calls);
				}
			} else if (ev.type === "message_end" && this.live && ev.message.role === "assistant") {
				const conv = this.owner.agents.conversation(this.entry.id);
				if (conv) this.end(ev.message, conv, this.display(conv));
				this.ended++;
			}
			this.tui.requestRender();
		}));
	}

	private prepare(): void {
		const conv = this.owner.agents.conversation(this.entry.id);
		this.sync(conv);
		this.editor.borderColor = this.theme.getThinkingBorderColor((conv?.thinkingLevel ?? "off") as never);
		const counts = this.owner.agents.counts(this.entry.id);
		const text = counts?.state === "running" || (counts?.state === "waiting" && counts.since !== undefined) ? "Working" : "";
		if (text !== this.status) {
			this.status = text; this.indicator?.dispose();
			const color = (p: string) => this.editor.borderColor(p);
			this.indicator = text ? new WorkingStatus(this.tui, color, color, text) : undefined;
			this.editor.setWorkingStatusIndicator(this.indicator as unknown as StatusIndicator);
		}
	}

	private display(conv: Conversation) {
		const cur = agentSession(this.ctx.sessionManager)!, settings = cur.settingsManager, pad = settings.getOutputPad();
		return {
			settings, pad, markdown: { ...getMarkdownTheme(), codeBlockIndent: settings.getCodeBlockIndent() },
			transformers: cur.extensionRunner.getMarkdownTransformers(), runner: (conv.session ?? cur).extensionRunner,
			images: { showImages: settings.getShowImages(), imageWidthCells: settings.getImageWidthCells(), outputPad: pad },
		};
	}

	private sync(conv: Conversation | undefined): void {
		const msgs = conv?.messages ?? [];
		if (msgs.length < this.shown || (this.shown > 0 && msgs[this.shown - 1] !== this.last)) {
			this.transcript.clear(); this.live = undefined;
			for (const t of this.tools.values()) stopTimer(t);
			this.tools.clear(); this.shown = 0; this.ended = 0;
		}
		if (!conv) return;
		const streaming = this.streaming?.role === "assistant" && !this.live && !msgs.includes(this.streaming) ? this.streaming : undefined;
		if (msgs.length === this.shown && !streaming) return;
		const display = this.display(conv);
		for (const m of msgs.slice(this.shown)) {
			if (m.role !== "assistant") this.add(m, conv, display);
			else if (this.ended > 0) this.ended--;
			else if (this.live) this.end(m, conv, display);
			else this.add(m, conv, display);
		}
		this.shown = msgs.length; this.last = msgs.at(-1);
		if (streaming?.role === "assistant") {
			const c = new AssistantMessageComponent(streaming, display.settings.getHideThinkingBlock(), display.markdown, undefined, display.pad, display.transformers);
			c.updateContent(streaming, true);
			this.transcript.addChild(c);
			this.live = { component: c, calls: new Set() };
			for (const p of streaming.content) if (p.type === "toolCall") this.addTool(p, conv, display, this.live.calls);
		}
	}

	private end(m: Message, conv: Conversation, display: ReturnType<AgentViewer["display"]>): void {
		if (!this.live || m.role !== "assistant") return;
		this.live.component.updateContent(m);
		for (const p of m.content) if (p.type === "toolCall" && !this.live.calls.has(p.id)) this.addTool(p, conv, display);
		this.live = undefined; this.settle(m);
	}

	private addTool(call: ToolCall, conv: Conversation, display: ReturnType<AgentViewer["display"]>, calls?: Set<string>): void {
		const tool = new ToolExecutionComponent(call.name, call.id, call.arguments, display.images, conv.session?.getToolDefinition(call.name), this.tui, conv.cwd);
		tool.setExpanded(this.expanded); this.transcript.addChild(tool); this.tools.set(call.id, tool); calls?.add(call.id);
		const r = this.running.get(call.id);
		if (r) { tool.markExecutionStarted(); if (r.partial) tool.updateResult(r.partial, true); }
	}

	private settle(m: Message): void {
		if (m.role !== "assistant" || (m.stopReason !== "aborted" && m.stopReason !== "error")) return;
		const text = m.stopReason === "aborted" ? "Operation aborted" : m.errorMessage || "Error";
		for (const p of m.content) if (p.type === "toolCall") { this.tools.get(p.id)?.updateResult({ content: [{ type: "text", text }], isError: true }); this.tools.delete(p.id); }
	}

	private add(m: Message, conv: Conversation, d: ReturnType<AgentViewer["display"]>): void {
		const { markdown, transformers, pad, runner } = d;
		if (m.role === "assistant") {
			this.transcript.addChild(new AssistantMessageComponent(m, d.settings.getHideThinkingBlock(), markdown, undefined, pad, transformers));
			for (const p of m.content) if (p.type === "toolCall") this.addTool(p, conv, d);
			this.settle(m);
		} else if (m.role === "toolResult") { this.tools.get(m.toolCallId)?.updateResult(m); this.tools.delete(m.toolCallId); }
		else if (m.role === "user") {
			const text = typeof m.content === "string" ? m.content : m.content.flatMap(p => p.type === "text" ? [p.text] : []).join("");
			if (!text) return;
			this.transcript.addChild(new Spacer(1));
			const skill = parseSkillBlock(text);
			if (skill) {
				const c = new SkillInvocationMessageComponent(skill, markdown, pad, transformers); c.setExpanded(this.expanded); this.transcript.addChild(c);
				if (skill.userMessage) { this.transcript.addChild(new Spacer(1)); this.transcript.addChild(new UserMessageComponent(skill.userMessage, markdown, pad, transformers)); }
			} else this.transcript.addChild(new UserMessageComponent(text, markdown, pad, transformers));
		} else if (m.role === "custom" && m.display) {
			if (m.customType === MESSAGE_TYPE && (m.details as { user?: boolean } | undefined)?.user && typeof m.content === "string") {
				this.transcript.addChild(new Spacer(1)); this.transcript.addChild(new UserMessageComponent(m.content, markdown, pad, transformers));
			} else {
				const c = new CustomMessageComponent(m, runner.getMessageRenderer(m.customType), markdown, pad, transformers); c.setExpanded(this.expanded); this.transcript.addChild(c);
			}
		} else if (m.role === "bashExecution") {
			const c = new BashExecutionComponent(m.command, this.tui, m.excludeFromContext, pad);
			if (m.output) c.appendOutput(m.output);
			c.setComplete(m.exitCode, m.cancelled, m.truncated ? { truncated: true } as never : undefined, m.fullOutputPath);
			c.setExpanded(this.expanded); this.transcript.addChild(c);
		} else if (m.role === "compactionSummary" || m.role === "branchSummary") {
			this.transcript.addChild(new Spacer(1));
			const c = m.role === "compactionSummary" ? new CompactionSummaryMessageComponent(m, markdown, pad, transformers) : new BranchSummaryMessageComponent(m, markdown, pad, transformers);
			c.setExpanded(this.expanded); this.transcript.addChild(c);
		}
	}
}

class ProgramViewer implements Component, Focusable {
	private readonly tool: ToolExecutionComponent;
	private tui: TUI; private theme: Theme; private keys: KeybindingsManager; private ctx: ExtensionContext; private programs: Programs; private id: string; private done: () => void;
	private expanded = false; private scroll = 0; private unsub: () => void; focused = false;

	constructor(tui: TUI, theme: Theme, keys: KeybindingsManager, ctx: ExtensionContext, programs: Programs, id: string, done: () => void) {
		this.tui = tui; this.theme = theme; this.keys = keys; this.ctx = ctx; this.programs = programs; this.id = id; this.done = done;
		const code = programs.view(id)?.code, session = agentSession(ctx.sessionManager)!, s = session.settingsManager;
		this.tool = new ToolExecutionComponent(PROGRAM_TOOL_NAME, `program-${id}`, { action: "run", background: true, ...(code !== undefined && { code }) },
			{ showImages: s.getShowImages(), imageWidthCells: s.getImageWidthCells(), outputPad: s.getOutputPad() }, session.getToolDefinition(PROGRAM_TOOL_NAME), tui, ctx.cwd);
		this.tool.markExecutionStarted();
		const sync = () => { const v = programs.view(id); if (v?.result) this.tool.updateResult(v.result as ToolResult, v.record.state === "running"); };
		sync();
		this.unsub = programs.onView(() => { sync(); tui.requestRender(); });
	}
	handleInput(data: string): void {
		const lines = scrollKey(this.keys, data, Math.max(1, this.tui.terminal.rows - 4));
		if (this.keys.matches(data, "app.clear" as never)) return this.done();
		if (this.keys.matches(data, "app.interrupt" as never)) this.programs.stop(this.programs.target(this.id)).catch((e: unknown) => this.ctx.ui.notify(e instanceof Error ? e.message : String(e), "error"));
		else if (this.keys.matches(data, "app.tools.expand" as never)) { this.expanded = !this.expanded; this.tool.setExpanded(this.expanded); }
		else if (lines !== undefined) this.scroll = Math.max(0, this.scroll + lines);
		this.tui.requestRender();
	}
	handleMouse(ev: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (ev.type !== "wheel" || !ev.wheelDelta) return undefined;
		this.scroll = Math.max(0, this.scroll - ev.wheelDelta); return { handled: true };
	}
	render(w: number): string[] {
		const running = this.programs.view(this.id)?.record.state === "running";
		const hints = [...(running ? [keyHint("app.interrupt", "stop")] : []), this.theme.fg("accent", `${keyText("app.clear")} back`)].join("  ");
		const footer = truncateToWidth(" ".repeat(Math.max(0, w - visibleWidth(hints))) + hints, w), border = new DynamicBorder().render(w);
		const budget = Math.max(1, this.tui.terminal.rows - border.length - 2), lines = this.tool.render(w);
		this.scroll = Math.min(this.scroll, Math.max(0, lines.length - budget));
		const end = lines.length - this.scroll;
		return [...border, ...lines.slice(Math.max(0, end - budget), end), " ".repeat(w), footer];
	}
	invalidate(): void { this.tool.invalidate(); }
	dispose(): void { stopTimer(this.tool); this.unsub(); }
}

class ListSelector extends Container implements Focusable {
	private readonly input = new Input();
	private readonly listBox = new Container();
	private list: SelectList;
	private items: SelectItem[]; private theme: Theme; private keys: KeybindingsManager; private onSelect: (v: string) => void; private onCancel: () => void;
	private _focused = false;

	constructor(title: string, items: SelectItem[], theme: Theme, keys: KeybindingsManager, onSelect: (v: string) => void, onCancel: () => void) {
		super(); this.items = items; this.theme = theme; this.keys = keys; this.onSelect = onSelect; this.onCancel = onCancel;
		this.list = this.build(items);
		for (const c of [new DynamicBorder(), new Spacer(1), new Text(theme.fg("accent", theme.bold(title)), 1, 0), this.input, new Spacer(1), this.listBox, new DynamicBorder()]) this.addChild(c);
	}
	get focused() { return this._focused; }
	set focused(v: boolean) { this._focused = v; this.input.focused = v; }
	handleInput(data: string): void {
		if ((["tui.select.up", "tui.select.down", "tui.select.confirm", "tui.select.cancel"] as const).some(a => this.keys.matches(data, a))) return this.list.handleInput(data);
		this.input.handleInput(data);
		const q = this.input.getValue();
		this.list = this.build(q ? fuzzyFilter(this.items, q, i => `${i.label} ${i.value}`) : this.items);
	}
	private build(items: SelectItem[]): SelectList {
		const list = new SelectList(items, 10, { ...getSelectListTheme(), selectedPrefix: t => this.theme.fg("accent", t), selectedText: t => this.theme.fg("accent", t), description: t => this.theme.fg("muted", t) });
		list.onSelect = i => this.onSelect(i.value); list.onCancel = this.onCancel;
		this.listBox.clear(); this.listBox.addChild(list); return list;
	}
}

export function ownedEntries(self: AgentNode): Entry[] {
	const entries: Entry[] = [];
	const visit = (tasks: Task[]) => { for (const t of tasks) { if ("entry" in t) entries.push(t.entry); visit(t.tasks); } };
	visit(tasksOf(self));
	return entries.sort((a, b) => Number(b.state !== "idle") - Number(a.state !== "idle") || (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
}

export async function openTaskViewer(ctx: ExtensionContext, self: AgentNode, paddingX: number): Promise<void> {
	const entries = ownedEntries(self);
	const records = [self, ...entries.flatMap(e => nodes.get(e.id) ?? [])]
		.flatMap(caller => caller.programs?.list().map(record => ({ caller, programs: caller.programs!, record })) ?? [])
		.filter(({ caller, record }) => caller === self || record.state === "running");
	if (!entries.length && !records.length) { ctx.ui.notify("No tasks.", "info"); return; }
	const byId = new Map(entries.map(e => [e.id, e]));
	const owners = (ownerId: string | undefined): string => {
		const o = ownerId === undefined ? undefined : byId.get(ownerId);
		if (o) return ` ‹ ${path(o)}`;
		const p = ownerId === undefined ? undefined : nodes.get(ownerId);
		return p?.program ? ` ‹ ${programLabel(p)}${owners(p.ownerId)}` : "";
	};
	const path = (e: Entry): string => `${e.name ?? e.id}${owners(e.ownerId)}`;
	const items: SelectItem[] = [
		...entries.map(e => ({ live: e.state !== "idle", at: e.createdAt ?? "", item: { value: e.id, label: path(e), description: [e.state, latestActivity(e.sessionFile)?.text ?? ""].filter(Boolean).join("  ") } })),
		...records.map(({ caller, programs, record }) => ({ live: record.state === "running", at: new Date(record.startedAt).toISOString(), item: { value: `program:${record.id}`, label: `Program ${programs.label(record)}${caller === self ? "" : ` ‹ ${path(byId.get(caller.id)!)}`}`, description: record.state } })),
	].sort((a, b) => Number(b.live) - Number(a.live) || b.at.localeCompare(a.at)).map(t => t.item);
	let overlay = true;
	const id = await ctx.ui.custom<string | undefined>((tui, theme, keys, done) => {
		overlay = !isViewportTUI(tui);
		return new ListSelector("Open task:", items, theme, keys, done, () => done(undefined));
	});
	const prog = id?.startsWith("program:") ? records.find(({ record }) => record.id === id.slice(8)) : undefined;
	if (prog) {
		await ctx.ui.custom<void>((tui, theme, keys, done) => new ProgramViewer(tui, theme, keys, ctx, prog.programs, prog.record.id, done),
			{ overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", anchor: "bottom-center" } });
		return;
	}
	const entry = id === undefined ? undefined : byId.get(id), owner = entry?.ownerId === undefined ? undefined : nodes.get(entry.ownerId);
	if (!entry || !owner) return;
	let session: AgentSession;
	try { session = await owner.agents.open(entry.id); } catch (e) { ctx.ui.notify(e instanceof Error ? e.message : String(e), "error"); return; }
	await ctx.ui.custom<void>((tui, theme, keys, done) => new AgentViewer(tui, theme, keys, ctx, owner, entry, session, paddingX, done),
		overlay ? { overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", anchor: "bottom-center" } } : undefined);
}
