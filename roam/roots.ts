// The worker's side of `Roots` (own.ts): the calling session's own object on the server, reached as its worker.

import type { Context, SessionId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { chord } from "@earendil-works/pi-roam/v1/worker";
import { Roots } from "./own.ts";
import type { HistoryEntry } from "./view.ts";

type Make = Parameters<NonNullable<Awaited<ReturnType<typeof open>>["make"]>>[0];
const open = (session: SessionId, ctx: Parameters<Parameters<typeof chord>[0]>[0]) => ctx.get(Roots, { session });

/** `session`'s roots: each call one hold of its object, released after. */
export function rootsOf(session: SessionId) {
	const call = <T>(
		fn: (roots: Awaited<ReturnType<typeof open>>, ctx: Parameters<Parameters<typeof chord>[0]>[0]) => Promise<T>,
		context: Context,
	) =>
		chord(async (ctx) => {
			const roots = await open(session, ctx);
			try {
				return await fn(roots, ctx);
			} finally {
				roots.release();
			}
		}, context);
	return {
		make: (args: Make, context: Context) => call((roots, ctx) => roots.make(args, ctx), context),
		send: (
			args: { session: SessionId; message: string; deliverAs: "followUp" | "steer"; requestId: string },
			context: Context,
		) => call((roots, ctx) => roots.send(args, ctx), context),
		list: (context: Context) => call((roots, ctx) => roots.list({}, ctx), context),
		/** A visible session's main conversation, oldest first: every page, each checked again on the server. */
		history: (target: SessionId, context: Context) =>
			call(async (roots, ctx) => {
				const items: HistoryEntry[] = [];
				let conversation: ConversationKey | undefined;
				for (let after: number | undefined; ; ) {
					const page = await roots.entries(
						{
							session: target,
							...(conversation === undefined ? {} : { conversation }),
							...(after === undefined ? {} : { after }),
						},
						ctx,
					);
					conversation = page.conversation;
					items.push(...(page.items as HistoryEntry[]));
					if (!page.more || page.items.length === 0) return items;
					after = items.at(-1)!.id;
				}
			}, context),
	};
}
