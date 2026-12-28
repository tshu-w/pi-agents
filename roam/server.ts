// The agents plugin on the server: `Roots` (own.ts), root Agents across sessions (pi-agents' disown and root `send`).
// Admitted only to the calling session's own worker, so the caller is its principal, never an argument. Every call
// decides again, as the server, what the caller's session's creator (a person) may see now: a session they have no
// answer on, an archived one, or no session at all is no root Agent of theirs (docs/disown.md). The server reads and
// writes as itself only after that check.

import {
	allow,
	type Ctx,
	callerKeyOf,
	constant,
	defineFacet,
	deny,
	forbidden,
	isChordError,
	type PersonId,
	type PiRoamPrincipal,
	SelectionList,
	type SessionId,
	ShareList,
	sessionOf,
	type ThingId,
	ThingsList,
	until,
	Workspace,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { ServerRuntime, serveSelections, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, AgentKind, SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { Roots } from "./own.ts";
import { agentsPlugin } from "./plugin.ts";
import { REPLY_NOTE } from "./text.ts";

/** Every session in Pi, in id order: what `list` reads, each then checked for the creator. */
const AllSessions = agentsPlugin.selection("sessions", { kinds: [SessionWorkspace], depth: "everything", sort: [] });

/** The refusal of a session the caller does not see (pi-agents' words for an unknown target). */
const notVisible = (session: string) => forbidden(`No visible Agent matches "${session}". Use \`list\` to find Agents.`);

/** A session's creator: its maker's row, else the owner (whose make writes no maker row). */
async function creatorOf(session: SessionId, root: Ctx<PiRoamPrincipal>): Promise<PersonId> {
	const share = await root.get(ShareList, { workspace: session as WorkspaceId, thing: "" as ThingId });
	try {
		const { rows } = (await until(share.list, () => true, root)) as unknown as { rows: ShareRow[] };
		const maker = rows.find(
			(row) => row.party.kind === "person" && row.by?.kind === "system" && row.by.as === "maker",
		);
		const owner = rows.find((row) => row.party.kind === "person" && row.owner);
		const person = (maker ?? owner)?.party.person;
		if (person === undefined) throw forbidden("agents: the caller's session has no creator");
		return person;
	} finally {
		share.release();
	}
}
type ShareRow = {
	party: { kind: string; person?: PersonId };
	owner: boolean;
	by?: { kind: string; as?: string };
};

/** Workspace `workspace`'s info, read as the server; `undefined` once it is gone. */
async function infoOf(workspace: WorkspaceId, root: Ctx<PiRoamPrincipal>) {
	let place: Awaited<ReturnType<typeof root.get<typeof Workspace>>>;
	try {
		place = await root.get(Workspace, { workspace });
	} catch (error) {
		if (isChordError(error, "forbidden")) return undefined;
		throw error;
	}
	try {
		return (await until(place.info, () => true, root)) as { kind: string; name: string; parent: WorkspaceId | null };
	} catch (error) {
		if (isChordError(error, "forbidden")) return undefined;
		throw error;
	} finally {
		place.release();
	}
}

/** `person`'s answer on workspace `workspace`; `null`: they get nothing there. */
async function answerOf(person: PersonId, workspace: WorkspaceId, root: Ctx<PiRoamPrincipal>) {
	const things = await root.get(Things, {});
	return things.answerOf({ workspace, thing: workspace, callerKey: callerKeyOf({ kind: "person", person }) }, root);
}

/** Session `session`'s main conversation, as its agent thing says it (the one the session's settings follow). */
async function mainOf(session: SessionId, root: Ctx<PiRoamPrincipal>): Promise<ConversationKey> {
	return withAgent(
		session,
		root,
		async (agent) =>
			(await until(agent.main!, (value) => value !== undefined && value !== null, root)) as ConversationKey,
	);
}

/** Session `session`'s model and folder, as its agent thing says them (pi-agents' list row). */
function modelAndCwd(session: SessionId, root: Ctx<PiRoamPrincipal>) {
	return withAgent(session, root, async (agent) => {
		// The main conversation's own choices, else the session's (`setMain` copies none into the defaults).
		const main = await until(agent.main!, (value) => value !== undefined && value !== null, root);
		const { rows } = (await until(agent.settings!, (value) => value !== undefined, root)) as unknown as {
			rows: { conversation: string; model?: Model | null; location?: { folder: string } | null }[];
		};
		const own = rows.find((row) => row.conversation === main);
		// A null model is no choice of its own (Roam's `ownChoice`): the session's. A null location is nowhere.
		const model = own?.model ?? ((await until(agent.model!, (v) => v !== undefined, root)) as Model | null);
		const location =
			own?.location !== undefined
				? own.location
				: ((await until(agent.location!, (v) => v !== undefined, root)) as { folder: string } | null);
		// The provider's name as people know it: the caller's worker may not have it.
		const things = await root.get(Things, {});
		const providerName = model === null ? null : await things.nameOf({ thing: model.provider as ThingId }, root);
		return {
			...(model === null ? {} : { model: model as never }),
			...(providerName ? { providerName } : {}),
			...(location === null ? {} : { cwd: location.folder }),
		};
	});
}

type Model = { provider: string; model: string; thinking: string };

/** `fn` over session `session`'s agent thing, held as the server. */
async function withAgent<T>(
	session: SessionId,
	root: Ctx<PiRoamPrincipal>,
	fn: (agent: Awaited<ReturnType<typeof root.get<typeof AgentKind.contract>>>) => Promise<T>,
): Promise<T> {
	const things = await root.get(ThingsList, { workspace: session as WorkspaceId, kind: AgentKind.name, from: "here" });
	let thing: ThingId | undefined;
	try {
		const listed = await things.list.watch(root);
		await listed.stop();
		thing = listed.value.rows[0]?.thing;
	} finally {
		things.release();
	}
	if (thing === undefined) throw forbidden(`No visible Agent matches "${session}". Use \`list\` to find Agents.`);
	const agent = await root.get(AgentKind.contract, { workspace: session as WorkspaceId, thing: thing as never });
	try {
		return await fn(agent);
	} finally {
		agent.release();
	}
}

/** Whether `person` sees session `session` now: a live session they have an answer on. */
async function sees(person: PersonId, session: SessionId, root: Ctx<PiRoamPrincipal>): Promise<boolean> {
	const workspace = session as WorkspaceId;
	if ((await answerOf(person, workspace, root)) === null) return false;
	const things = await root.get(Things, {});
	const [archived] = await things.archivedOf({ workspaces: [workspace] }, root);
	if (archived?.archived) return false;
	return (await infoOf(workspace, root))?.kind === SessionWorkspace.name;
}

export default defineFacet((host) => {
	serveSelections(host, [AllSessions]);
	host.serve(
		Roots,
		({ session: caller }, _principal, _admitted, self) => {
			const runtime = self.registry(ServerRuntime);
			const asServer = <T>(fn: (root: Ctx<PiRoamPrincipal>) => Promise<T>, ctx: Ctx<PiRoamPrincipal>) =>
				runtime.value.host.root(fn, ctx);
			/** The caller's session's creator, and the target checked against them: refused unless they see it. */
			const visible = async (target: SessionId, root: Ctx<PiRoamPrincipal>) => {
				if (target === caller) throw forbidden("An Agent cannot send to itself.");
				const person = await creatorOf(caller, root);
				if (!(await sees(person, target, root))) throw notVisible(target);
				return (await infoOf(target as WorkspaceId, root))?.name ?? "";
			};
			/** Puts `text` in front of `target`'s main agent from the caller's session. */
			const deliver = async (
				target: SessionId,
				text: string,
				whenBusy: "followUp" | "steer",
				requestId: string,
				root: Ctx<PiRoamPrincipal>,
			) => {
				// The sender block names the caller by its session id alone: a session's name defaults to an excerpt of its
				// first message, an instruction the receiving model may follow, and Roam keeps no mark of whether it was given
				// (docs/disown.md). `list` shows names; `send` takes a name or an id.
				const name = caller as string;
				const control = await root.get(SessionControl, { session: target });
				await control.send(
					{
						text: `${text}\n\n(${REPLY_NOTE})`,
						author: { kind: "agent", session: caller, name },
						requestId: `tshuw-agents-root-${caller}-${requestId}`,
						whenBusy,
					},
					root,
				);
				return {};
			};
			return {
				make: ({ name, message, model, location, requestId }, ctx) =>
					asServer(async (root) => {
						const person = await creatorOf(caller, root);
						const parent = (await infoOf(caller as WorkspaceId, root))?.parent;
						const there = parent == null ? null : await answerOf(person, parent, root);
						if (parent == null || !there?.makes?.includes(SessionWorkspace.name))
							throw forbidden(
								"The caller's creator cannot make a session where the caller's session is. They need Editor there.",
							);
						const things = await root.get(Things, {});
						const { workspace } = await things.makeWorkspace(
							{
								kind: SessionWorkspace.name,
								workspace: parent,
								name,
								input: {
									...(model === undefined ? {} : { model }),
									...(location === undefined ? {} : { location: { kind: "folder", location } }),
								},
								by: { kind: "person", person },
							},
							root,
						);
						const session = sessionOf(workspace);
						// Made: a failed first message is answered with the session, never made again.
						try {
							await deliver(session, message, "followUp", requestId, root);
						} catch (error) {
							const why = error instanceof Error ? error.message : String(error);
							// A refusal placed nothing; any other failure (a lost answer) may have placed it.
							const refused = isChordError(error, "forbidden") || isChordError(error, "invalid");
							return {
								session,
								name,
								failed: { kind: refused ? ("refused" as const) : ("unknown" as const), why },
							};
						}
						return { session, name };
					}, ctx),
				send: ({ session, message, deliverAs, requestId }, ctx) =>
					asServer(async (root) => {
						// The name is read before the message goes in: nothing after it can fail the send.
						const name = await visible(session, root);
						await deliver(session, message, deliverAs, requestId, root);
						return { name };
					}, ctx),
				list: (_args, ctx) =>
					asServer(async (root) => {
						const person = await creatorOf(caller, root);
						const things = await root.get(Things, {});
						const pi = await things.pi({}, root);
						const list = await root.get(SelectionList, {
							// One screen per calling session: its own paging window.
							screen: `${agentsPlugin.id("roots")}:${caller}`,
							selection: AllSessions.name,
							workspace: pi,
						});
						const followed = await list.list.watch(root);
						followed.start(async () => {});
						try {
							while (followed.value.moreAfter) await list.more(root);
							const rows = followed.value.rows;
							const seen = [];
							for (const row of rows) {
								const session = sessionOf(row.row as WorkspaceId);
								if (session === caller || !(await sees(person, session, root))) continue;
								seen.push({
									session,
									name: row.name,
									state: row.attention === "working" ? ("running" as const) : ("idle" as const),
									...(await modelAndCwd(session, root).catch(() => ({}))),
								});
							}
							return seen;
						} finally {
							await followed.stop();
							list.release();
						}
					}, ctx),
				entries: ({ session, conversation: first, after }, ctx) =>
					asServer(async (root) => {
						await visible(session, root);
						const main = await mainOf(session, root);
						if (first !== undefined && first !== main)
							throw forbidden("The Agent's main conversation changed while it was read. Read it again.");
						const conversation = await root.get(AgentConversation, { session, conversation: main });
						try {
							// The server is admitted with every tick: Read gives `entries`.
							const page = await conversation.entries!(
								{
									...(after === undefined ? {} : { minEntry: (after + 1) as never }),
									order: "ascending",
									limit: 100,
								},
								root,
							);
							return { conversation: main, items: page.items, more: page.more };
						} finally {
							conversation.release();
						}
					}, ctx),
			};
		},
		{
			// The calling session's own worker only: its principal names the caller.
			admit: ({ session }, principal) =>
				constant(
					principal.kind === "worker" && principal.session === session
						? allow({})
						: deny("agents: a session's roots are its own worker's"),
				),
		},
	);
});
