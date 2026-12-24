// Pure helpers shared by the Pi extension (src/) and the Roam plugin (roam/): no state, no host imports, so two copies
// loaded side by side (Pi from the repository root, Roam from roam/) cannot disagree.

/** The shortest prefix of `id`, at least 8 characters, that none of the other `ids` starts with. */
export function shortId(id: string, ids: Iterable<string>): string {
	let len = Math.min(8, id.length), prefix = id.slice(0, len);
	for (const other of ids) while (other !== id && len < id.length && other.startsWith(prefix)) prefix = id.slice(0, ++len);
	return prefix;
}
