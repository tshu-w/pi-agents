// The agents plugin on a session's worker: one always-installed extension with the `agent` tool, the anchor and input
// tasks, and the hook that wakes inputs waiting at a conversation's gate once its run ends. Beside it, followers of the
// session's Durable once the harness opens: one wakes the tasks parked until a steer reaches their conversation when a
// steer comes from outside the plugin (a person's Enter in an Agent's page, another plugin); a reconcile forgets inputs
// whose task ended otherwise; interrupts a restart cut off are finished; and the anchors no Agent is (a spawn cut off
// between its conversation and its row in the session's registry, by an earlier worker process) are ended.

import { type Context, contribute, defineFacet, isChordError, until, withTicks } from "@earendil-works/pi-roam/v1";
import { conversationId, conversationKey } from "@earendil-works/pi-roam/v1/harness";
import {
	type ConversationId,
	chord,
	defineExtension,
	GenerationTask,
	hook,
	InboxDoc,
	section,
	type Tx,
	WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import type { SessionSettings as Settings } from "@earendil-works/pi-roam/v1/worker/harness";
import {
	HarnessPlugins,
	type KnownSettings,
	type OpenHarness,
	SessionHarness,
	SessionSettings,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { AGENT_TOOL, agentTool, finishInterrupt } from "./agent-tool.ts";
import { agentsPlugin } from "./plugin.ts";
import { AgentsDoc, ownedAgentOf, gateWakes, registering, type State, stateIn, steerWakes } from "./state.ts";
import { Anchor, inputTask, reconcile, type Sources, wake } from "./tasks.ts";
import { DEFAULT_LIMITS, GUIDELINES, MAIN_GUIDELINES, sendersFor } from "./text.ts";

export default defineFacet((host) => {
	contribute(host, agentsPlugin.id("agents"), (self) => {
		const runtime = self.registry(WorkerRuntime);
		const sources: Sources = {
			harness: self.registry(SessionHarness),
			settings: self.registry(SessionSettings),
			limits: DEFAULT_LIMITS,
			session: () => runtime.value.session,
		};
		const Input = inputTask(sources);
		self.contribute(HarnessPlugins, [
			defineExtension({
				name: agentsPlugin.id("agents"),
				tools: [agentTool(sources, Input) as never],
				// Where the model can call `agent` (an allowlist without it, or a place's switch, leaves it out).
				sections: [
					section("agent_guidelines", ({ agent, conversationId }) => {
						if (!agent.tools.some((tool) => tool.name === AGENT_TOOL)) return undefined;
						const now = sources.settings.value;
						const main = now?.known === true && now.main === conversationKey(conversationId);
						return main ? MAIN_GUIDELINES : GUIDELINES;
					}),
				],
				// Roam's own `senders` section names its subagent send; for the plugin's own Agents, `agent`'s send instead.
				wraps: [
					{
						kind: "section",
						section: "senders",
						wrap: (senders) => ({
							...senders,
							render: async (input, context) => {
								const text = await senders.render(input, context);
								if (text === undefined || !input.agent.tools.some((tool) => tool.name === AGENT_TOOL)) return text;
								// The plugin's own Agents only: Roam's own subagents reach their main conversation by Roam's send.
								const state = await input.read.snapshot(AgentsDoc, context);
								return state && ownedAgentOf(state, String(input.conversationId)) ? sendersFor(text) : text;
							},
						}),
					},
				],
				tasks: [Anchor, Input],
				hooks: [
					hook(GenerationTask, {
						// A run ended: the inputs waiting at the conversation's gate look again.
						onRunEnd: async (_end, api, context) => {
							const open = sources.harness.value;
							if (open === undefined || open.closing) return;
							await reconcile(open, context);
							const state = await open.durable.snapshot(AgentsDoc, context);
							await wake(open, gateWakes(state, String(api.conversationId)), context);
						},
					}),
				],
			}),
		]);
		// An allowlist set on one of the plugin's Agents (Roam's own tools, a person's settings) keeps `agent`.
		self.on(sources.settings, async (_change, ctx) =>
			keepAgentTool(sources.harness.value, () => sources.settings.value, ctx),
		);
		self.on(sources.harness, async ({ value }, ctx) => {
			if (value === undefined) return;
			// `watchDoc` makes no document: on a fresh session the plugin's state is made first.
			await value.durable.commit(async (tx) => void (await stateIn(tx)), ctx);
			await followSteers(value, ctx);
			await reconcile(value, ctx);
			const known = await until(sources.settings, (now) => now !== undefined, ctx);
			if (known?.known !== true || value.closing) return;
			await endOrphans(value, () => (sources.settings.value?.known === true ? sources.settings.value : known), ctx);
			await keepAgentTool(value, () => sources.settings.value, ctx);
			const state = await value.durable.snapshot(AgentsDoc, ctx);
			for (const [id, agent] of Object.entries(state?.agents ?? {}))
				if (agent.interrupting) await finishInterrupt(value, id, ctx);
		});
	});
});

/**
 * While tasks are parked until a steer reaches a conversation, follows that conversation's queue: a steer queued there
 * by anyone wakes them (the plugin's own steers wake them right after they go in).
 */
async function followSteers(open: OpenHarness, context: Context) {
	const watching = new Map<string, () => void>();
	const follow = (state: State | undefined) => {
		const wanted = new Set(Object.values(state?.parks ?? {}));
		for (const [conversation, stop] of watching)
			if (!wanted.has(conversation)) {
				stop();
				watching.delete(conversation);
			}
		for (const conversation of wanted) {
			if (watching.has(conversation)) continue;
			let stopped = false;
			watching.set(conversation, () => {
				stopped = true;
			});
			void (async () => {
				const watch = await open.durable.watchDoc(InboxDoc, Number(conversation) as ConversationId, context);
				if (watch === undefined) return;
				if (stopped) return void (await watch.stop());
				watching.set(conversation, () => void watch.stop());
				const steer = async (items: readonly { mode: string }[]) => {
					if (!items.some((item) => item.mode === "steer")) return;
					const now = await open.durable.snapshot(AgentsDoc, context);
					await wake(open, steerWakes(now, conversation), context);
				};
				await steer(watch.value.items);
				watch.start(async (call) => {
					if (call.kind === "value") await steer(call.value.items);
				});
			})().catch(() => undefined);
		}
	};
	const state = await open.durable.watchDoc(AgentsDoc, context);
	if (state === undefined) return;
	follow(state.value);
	state.start(async (call) => {
		if (call.kind === "value") follow(call.value);
	});
	context.abortSignal?.addEventListener("abort", () => {
		void state.stop();
		for (const stop of watching.values()) stop();
	});
}

/**
 * Ends every live anchor of the plugin (not yet run included) whose conversation the session's registry names no
 * Agent of, unless this worker process is registering it (`addAgent` under way), and forgets the Agent it held (as
 * Roam's subagents' `endOrphans`, for this plugin's anchors). Its inputs end with it, owned by the anchor.
 */
async function endOrphans(open: OpenHarness, settingsNow: () => KnownSettings, context: Context) {
	for (const status of ["pending", "running", "completing"] as const) {
		let cursor: Parameters<Tx["scanTasks"]>[2];
		for (;;) {
			const page = await open.durable.commit(async (tx) => {
				const state = await stateIn(tx);
				const anchors = await tx.scanTasks({ kind: Anchor.definition.name, status }, 50, cursor);
				const orphans: { anchor: number; conversation?: string }[] = [];
				for (const anchor of anchors.items) {
					const owned = (await tx.scanConversations({ ownerTaskId: anchor.id }, 1)).items[0];
					if (registering.has(Number(anchor.id))) continue;
					// `addAgent` answered: registered, whatever the settings show yet.
					if (Object.values(state.agents).some((agent) => agent.anchor === Number(anchor.id) && agent.registered))
						continue;
					if (
						owned === undefined ||
						settingsNow().conversations.get(conversationKey(owned.id))?.name === undefined
					)
						orphans.push({ anchor: Number(anchor.id), ...(owned && { conversation: String(owned.id) }) });
				}
				return { orphans, next: anchors.next };
			}, context);
			for (const { anchor, conversation } of page.orphans) {
				// Looked at again just before: a registration that arrived since keeps it.
				if (
					conversation !== undefined &&
					settingsNow().conversations.get(conversationKey(Number(conversation) as never))?.name !== undefined
				)
					continue;
				if (registering.has(anchor)) continue;
				// Its record goes first, checked in the commit (`registered` stored since keeps it), then its anchor.
				const gone = await open.durable.commit(async (tx) => {
					const state = await stateIn(tx);
					const held = Object.entries(state.agents).filter(
						([, agent]) => agent.anchor === anchor || agent.conversationId === conversation,
					);
					if (held.some(([, agent]) => agent.registered)) return false;
					for (const [id] of held) delete state.agents[id];
					return true;
				}, context);
				if (gone) await open.durable.abortTask(anchor as never, context);
			}
			if (page.next === undefined) break;
			cursor = page.next;
		}
	}
	await reconcile(open, context);
}

/**
 * Adds `agent` to the tools allowlist of each of the plugin's Agents whose allowlist lacks it (Roam's allowlist keeps
 * only its own subagent tools), as the agents (Spawn gives `setTools`). Nothing of it reaches the model. `setTools`
 * replaces the whole list with no compare: each write reads the newest settings first, which narrows, not closes, the
 * window where a narrower list set meanwhile is overwritten (docs/roam.md).
 */
async function keepAgentTool(
	open: OpenHarness | undefined,
	settingsNow: () => Settings | undefined | null,
	context: Context,
) {
	if (open === undefined || open.objects === undefined) return;
	const state = await open.durable.snapshot(AgentsDoc, context);
	const ours = new Set(Object.values(state?.agents ?? {}).map((agent) => agent.conversationId));
	const lacking = (settings: Settings | undefined | null) =>
		settings?.known !== true
			? []
			: [...settings.conversations].filter(
					([key, own]) =>
						Array.isArray(own.tools) && !own.tools.includes(AGENT_TOOL) && ours.has(String(conversationId(key))),
				);
	for (const [key] of lacking(settingsNow())) {
		for (let attempt = 0; attempt < KEEP_ATTEMPTS && !open.closing; attempt++) {
			const own = lacking(settingsNow()).find(([k]) => k === key)?.[1];
			const spawn = withTicks(open.objects.agent, "spawn");
			if (own === undefined || spawn === undefined) break;
			const tools = [...(own.tools as string[]), AGENT_TOOL];
			const done = await chord((ctx) => spawn.setTools({ conversation: key, tools }, ctx), context).then(
				() => true,
				// Refused for good (gone, forbidden, invalid): no retry; `unavailable` or a lost link: retried.
				(error: unknown) => isChordError(error) && error.code !== "unavailable",
			);
			if (done) break;
			await new Promise((resolve) => setTimeout(resolve, 1_000 * (attempt + 1)));
		}
	}
}

/** How many times a failed write of `agent` back into an allowlist is tried. */
const KEEP_ATTEMPTS = 3;
