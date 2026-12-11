import { rmSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteSync, readJsonSync, statePaths } from "./paths.mjs";
import type { RootMessage } from "./runtime.ts";

export interface Mailbox {
	inbox: RootMessage[];
	outbox: Array<{ id: string; agentId: string; name: string }>;
}

const mailboxFile = (id: string) => join(statePaths().state, "mailboxes", `${id}.json`);
export const readMailbox = (id: string): Mailbox => ({ inbox: [], outbox: [], ...readJsonSync(mailboxFile(id), {}) });

export function updateMailbox(id: string, update: (mailbox: Mailbox) => boolean | void): void {
	const file = mailboxFile(id), mailbox = readMailbox(id);
	if (update(mailbox) === false) return;
	if (!mailbox.inbox.length && !mailbox.outbox.length) return rmSync(file, { force: true });
	atomicWriteSync(file, JSON.stringify(mailbox));
}
