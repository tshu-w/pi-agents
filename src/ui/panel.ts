import { getMarkdownTheme, UserMessageComponent, type AgentSession, type ExtensionContext, type MessageRenderer } from "@earendil-works/pi-coding-agent";
import { Box, Container, Markdown, Spacer, Text, TruncatedText, type TUI } from "@earendil-works/pi-tui";
import { RESULT_TAG } from "../agents/agents.ts";
import { label, messageBody, MESSAGE_TYPE, onTreeChange, programLabel, taskLive, tasksOf, type AgentNode, type NotifiedResult, type Sender, type Spend, type Task } from "../agents/registry.ts";
import { PROGRAM_RESULT_TAG, SCRIPT_HEADER } from "../programs/programs.ts";
import { formatDuration, renderResultList } from "../render-call.ts";

const AGENT_NOTIF = new RegExp(`^<${RESULT_TAG} name="([^"]*)" id="([^"]*)" status="([^"]*)">\\n([\\s\\S]*)\\n</${RESULT_TAG}>(?:\\n+([\\s\\S]*))?$`);
const PROGRAM_NOTIF = new RegExp(`^<${PROGRAM_RESULT_TAG} id="([^"]*)" status="([^"]*)">\\n([\\s\\S]*)\\n</${PROGRAM_RESULT_TAG}>(?:\\n+([\\s\\S]*))?$`);

function elapsed(since: number, now: number): string {
	const s = Math.max(0, Math.floor((now - since) / 1000)), m = Math.floor(s / 60);
	return m === 0 ? `${s}s` : m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m ${s % 60}s`;
}

function spend(spent: Spend | undefined): string[] {
	if (!spent || (spent.cost <= 0 && spent.tokens <= 0)) return [];
	if (!spent.unpriced) return [`$${spent.cost.toFixed(2)}`];
	const t = spent.tokens;
	return [t < 1000 ? `${t} tok` : t < 10_000 ? `${(t / 1000).toFixed(1)}k tok` : t < 1_000_000 ? `${Math.round(t / 1000)}k tok` : t < 10_000_000 ? `${(t / 1_000_000).toFixed(1)}M tok` : `${Math.round(t / 1_000_000)}M tok`];
}

export function panelLines(self: AgentNode, now = Date.now()): string[] {
	const ids = self.agents.ids();
	const line = (task: Task): string => {
		if ("program" in task) return [programLabel(task.program), "running", elapsed(Date.parse(task.program.createdAt!), now), ...spend(task.program.spent)].join("  ");
		const own = task.owner.agents.counts(task.entry.id)!;
		return `Agent ${[label(task.entry, ids), task.entry.state, ...(own.since ? [elapsed(own.since, now), ...spend(own.spent)] : []), ...(own.pending ? [`${own.pending} pending`] : [])].join("  ")}`;
	};
	let live = 0;
	const rows = (tasks: Task[], lvl: number): string[] => tasks.flatMap(t => {
		if (taskLive(t)) live++;
		const under = rows(t.tasks, lvl + 1);
		return taskLive(t) || under.length ? [`${"  ".repeat(lvl)}${line(t)}`, ...under] : [];
	});
	const lines = rows(tasksOf(self), 0);
	if (!lines.length) return [];
	if (lines.length > 9) lines.splice(8, Infinity, `+${lines.length - 8} more`);
	return [`Tasks (${live} live, /tasks to view)`, ...lines.map(l => `  ${l}`)];
}

export function createPanel(getNode: () => AgentNode | undefined) {
	let ctx: ExtensionContext | undefined, hidden = false, scheduled = false, unsub: (() => void) | undefined, ticker: ReturnType<typeof setInterval> | undefined;
	const render = () => {
		scheduled = false;
		const node = getNode();
		if (!ctx?.hasUI || !node) return;
		const lines = hidden ? [] : panelLines(node);
		if (lines.length) ticker ??= setInterval(render, 1000);
		else { clearInterval(ticker); ticker = undefined; }
		ctx.ui.setWidget("pi-agents", !lines.length ? undefined : (_tui, theme) => {
			const panel = new Container();
			lines.forEach((l, i) => panel.addChild(new TruncatedText(theme.fg(i === 0 ? "accent" : "muted", l), 0, 0)));
			return panel;
		});
	};
	const update = () => { if (!scheduled) { scheduled = true; setImmediate(render); } };
	return {
		start(current: ExtensionContext) { ctx = current; unsub ??= onTreeChange(update); update(); },
		update,
		toggle() { hidden = !hidden; render(); },
		stop() { clearInterval(ticker); ticker = undefined; unsub?.(); unsub = undefined; if (ctx?.hasUI) ctx.ui.setWidget("pi-agents", undefined); ctx = undefined; },
	};
}

export function showQueue(ctx: ExtensionContext, session: () => AgentSession | undefined, held: () => string[] = () => []) {
	let tui: TUI | undefined;
	if (ctx.hasUI) {
		ctx.ui.setWidget("pi-agents-queue", (current, theme) => {
			tui = current;
			return {
				render: (width: number) => {
					const agent = session()?.agent;
					if (!agent) return [];
					const q = agent as unknown as Record<"steeringQueue" | "followUpQueue", { messages: any[] }>;
					const fmt = (lbl: string, msgs: any[]) => msgs
						.filter(m => m.role === "custom" && m.customType === MESSAGE_TYPE)
						.map(m => {
							const text = typeof m.content === "string" ? m.content : "", s = m.details?.sender as Sender | undefined;
							const body = s && messageBody(text, s);
							const sum = (body === undefined ? text : `[${s!.name ?? s!.id}] ${body}`).replace(/\s+/g, " ").trim();
							return `${m.details?.delivery === "write" ? "Write" : lbl}: ${sum}`;
						});
					// Results waiting for the root's next turn boundary show as the steers they become.
					const waiting = held().map(text => `Steering: ${text.replace(/\s+/g, " ").trim()}`);
					return [...fmt("Steering", q.steeringQueue.messages), ...waiting, ...fmt("Follow-up", q.followUpQueue.messages)]
						.flatMap(l => new TruncatedText(theme.fg("dim", l), 1, 0).render(width));
				},
				invalidate() {},
			};
		});
	}
	return { update: () => tui?.requestRender() };
}

export const renderAgentMessage: MessageRenderer = (message, { expanded, outputPad }, theme) => {
	if (expanded) return undefined;
	const details = message.details as { user?: boolean; sender?: Sender; results?: NotifiedResult[] } | undefined;
	const content = typeof message.content === "string" ? message.content : message.content.find(p => p.type === "text")?.text;
	if (content === undefined) return undefined;
	if (details?.user) return new UserMessageComponent(content, getMarkdownTheme(), outputPad);
	const box = new Box(outputPad, 1, t => theme.bg("customMessageBg", t));
	const hdr = theme.fg("customMessageLabel", `\x1b[1m[${message.customType}]\x1b[22m`);
	let results = details?.results;
	if (!results && !details?.sender) {
		const a = AGENT_NOTIF.exec(content), p = !a ? PROGRAM_NOTIF.exec(content) : null;
		if (a) results = [{ name: a[1], id: a[2]!, status: a[3]!, body: a[4]!, notice: a[5] }];
		else if (p) {
			const h = SCRIPT_HEADER.exec(p[3]!);
			results = [{ id: p[1]!, status: p[2]!, ...(h?.[1] !== undefined && { seconds: Number(h[1]) }), body: p[3]!.slice(h?.[0].length ?? 0), notice: p[4] }];
		}
	}
	if (results) {
		const lineOf = ({ name, id, status, seconds }: NotifiedResult) => name !== undefined ? `${name} (${id})  ${status}` : [`Program ${id}`, status, ...(seconds === undefined ? [] : [formatDuration(seconds * 1000)])].join("  ");
		box.addChild(new Text(hdr, 0, 0));
		box.addChild(new Spacer(1));
		box.addChild(renderResultList(results.map(r => ({ line: lineOf(r), body: r.body })), results.flatMap(r => r.notice ? [r.notice] : []), {}, theme));
		return box;
	}
	const body = details?.sender && messageBody(content, details.sender);
	if (body === undefined) return undefined;
	const { id, name } = details!.sender!;
	const from = name === undefined ? theme.fg("customMessageText", ` from ${id}`) : theme.fg("customMessageText", ` from ${name}`) + theme.fg("dim", ` (${id})`);
	box.addChild(new Text(hdr + from, 0, 0));
	box.addChild(new Spacer(1));
	box.addChild(new Markdown(body, 0, 0, getMarkdownTheme(), { color: t => theme.fg("customMessageText", t) }));
	return box;
};
