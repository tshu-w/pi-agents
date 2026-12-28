// Refusing a call that lacks parameters or gives ones its action does not take: shared by the Pi extension (src/) and
// the Roam plugin (roam/).

const listed = (items: string[]): string =>
	items.length < 3 ? items.join(" and ") : `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`;

/** The error for a call of `action` that lacks the fields of `given` whose values are empty. */
export function missingFields(action: string, given: Record<string, unknown>): Error {
	const missing = Object.keys(given).filter((field) => !given[field]);
	const names = listed(missing.map((field) => `\`${field}\``));
	return new Error(`${names} ${missing.length > 1 ? "are" : "is"} required for \`${action}\`.`);
}

/** Refuses the fields of `params` that `action` does not take; `rejected` lists, per action, the fields it does not take. */
export function rejectFields(
	params: Record<string, unknown>,
	action: string,
	rejected: Record<string, readonly string[]>,
): void {
	const present = rejected[action]!.filter((field) => params[field] !== undefined);
	if (present.length === 0) return;
	const validFor = (field: string) =>
		listed(
			Object.keys(rejected)
				.filter((other) => !rejected[other]!.includes(field))
				.map((other) => `\`${other}\``),
		);
	throw new Error(present.map((field) => `\`${field}\` is only valid for ${validFor(field)}.`).join(" "));
}
