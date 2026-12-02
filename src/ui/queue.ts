import type { AgentSession, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { TruncatedText, type TUI } from "@earendil-works/pi-tui";
import { messageBody, MESSAGE_TYPE, type Sender } from "../agents/registry.ts";

const WIDGET_KEY = "pi-agents-queue";

type Queued = { role: string; customType?: string; content?: unknown; details?: { delivery?: string; sender?: Sender } };

function summary({ content, details }: Queued): string {
	const text = typeof content === "string" ? content : "";
	const sender = details?.sender;
	const body = sender && messageBody(text, sender);
	return (body === undefined ? text : `[${sender!.name ?? sender!.id}] ${body}`).replace(/\s+/g, " ").trim();
}

/** Agent messages waiting in the Session's queues, which Pi does not list as it lists the user's. */
export function queuedLines(agent: AgentSession["agent"]): string[] {
	const queues = agent as unknown as Record<"steeringQueue" | "followUpQueue", { messages: Queued[] }>;
	const lines = (label: string, messages: Queued[]) => messages
		.filter((message) => message.role === "custom" && message.customType === MESSAGE_TYPE)
		.map((message) => `${message.details?.delivery === "write" ? "Write" : label}: ${summary(message)}`);
	return [...lines("Steering", queues.steeringQueue.messages), ...lines("Follow-up", queues.followUpQueue.messages)];
}

export function showQueue(ctx: ExtensionContext, session: () => AgentSession | undefined) {
	let tui: TUI | undefined;
	if (ctx.hasUI) {
		ctx.ui.setWidget(WIDGET_KEY, (current, theme) => {
			tui = current;
			return {
				render: (width: number) => {
					const agent = session()?.agent;
					return agent ? queuedLines(agent).flatMap((line) => new TruncatedText(theme.fg("dim", line), 1, 0).render(width)) : [];
				},
				invalidate() {},
			};
		});
	}
	return { update: () => tui?.requestRender() };
}
