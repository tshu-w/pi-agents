// The plugin's own server object for root Agents (pi-agents' `disown` and root `send` on Roam): a root Agent is
// another session's main conversation. One per calling session (`session`), admitted only to that session's own
// worker (its principal), so the caller is never an argument; the server decides each call by what that session's
// creator, a person, may see (docs/disown.md).

import { arr, bool, int, method, obj, oneOf, opt, Server, SessionId, str, unknown } from "@earendil-works/pi-roam/v1";
import { ConversationKey, LocationInput, ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { agentsPlugin } from "./plugin.ts";

/** A root Agent the caller sees: its session, name, and whether it works now. */
export const RootRow = obj({
	session: SessionId,
	name: str(),
	state: oneOf("running", "idle"),
	/** Its main conversation's model and folder, as its agent thing says them; absent: none. */
	model: opt(ModelChoice),
	/** The model's provider by its name, when it has one. */
	providerName: opt(str()),
	cwd: opt(str()),
});

export const Roots = agentsPlugin.remote("roots", {
	version: 1,
	params: { session: SessionId },
	hostAddress: () => Server(),
	admission: obj({}),
	methods: {
		/** Makes a session beside the caller's as its creator, and gives its main agent `message` (pi-agents' disown). */
		make: method(
			obj({
				name: str({ min: 1, max: 200 }),
				message: str({ min: 1, max: 1_000_000 }),
				model: opt(ModelChoice),
				location: opt(LocationInput),
				requestId: str({ min: 1, max: 150 }),
			}),
			// `failed`: made, but the first message was refused (`refused`) or its outcome is unknown (`unknown`), and why.
			obj({
				session: SessionId,
				name: str(),
				failed: opt(obj({ kind: oneOf("refused", "unknown"), why: str() })),
			}),
		),
		/** Puts `message` in front of a visible session's main agent; whether it waits for a turn under way. */
		send: method(
			obj({
				session: SessionId,
				message: str({ min: 1, max: 1_000_000 }),
				deliverAs: oneOf("followUp", "steer"),
				requestId: str({ min: 1, max: 150 }),
			}),
			obj({ name: str() }),
		),
		/** The sessions the caller sees, but its own. */
		list: method(obj({}), arr(RootRow)),
		/** A page of a visible session's main conversation, oldest first, after entry `after`. */
		// `conversation`: the main conversation the first page read; a later page refuses once it changed.
		entries: method(
			obj({ session: SessionId, conversation: opt(ConversationKey), after: opt(int({ min: 0 })) }),
			obj({ conversation: ConversationKey, items: arr(unknown()), more: bool() }),
		),
	},
});
