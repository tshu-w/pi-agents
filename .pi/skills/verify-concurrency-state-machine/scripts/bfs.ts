export interface Transition<S> {
	action: string;
	next: S;
}

export interface Invariant<S> {
	name: string;
	description: string;
	check: (state: S) => boolean;
}

export interface CheckResult<S> {
	name: string;
	statesExplored: number;
	transitionsExplored: number;
	deadlocks: Array<{ trace: string[]; state: S }>;
	violations: Array<{ invariant: string; description: string; trace: string[]; state: S }>;
}

export interface MutantResult<S = unknown> {
	expected: string;
	result: CheckResult<S>;
}

export interface Model<S> {
	name: string;
	initial: () => S[];
	key: (state: S) => string;
	transitions: (state: S) => Transition<S>[];
	invariants: Invariant<S>[];
	isTerminal?: (state: S) => boolean;
	maxStates?: number;
}

export function checkModel<S>(model: Model<S>): CheckResult<S> {
	const maxStates = model.maxStates ?? 200_000;
	const visited = new Set<string>();
	const queue: Array<{ state: S; trace: string[] }> = [];
	const violations = new Map<string, { invariant: string; description: string; trace: string[]; state: S }>();
	const deadlocks: Array<{ trace: string[]; state: S }> = [];
	let transitionsExplored = 0;

	for (const init of model.initial()) {
		const k = model.key(init);
		if (!visited.has(k)) {
			visited.add(k);
			queue.push({ state: init, trace: [] });
		}
	}

	let head = 0;
	while (head < queue.length) {
		if (visited.size > maxStates) {
			throw new Error(`Model ${model.name} exceeded maxStates=${maxStates}`);
		}
		const { state, trace } = queue[head++]!;

		for (const inv of model.invariants) {
			if (!violations.has(inv.name) && !inv.check(state)) {
				violations.set(inv.name, {
					invariant: inv.name,
					description: inv.description,
					trace,
					state,
				});
			}
		}

		const nexts = model.transitions(state);
		if (nexts.length === 0 && model.isTerminal && !model.isTerminal(state)) {
			if (deadlocks.length === 0) {
				deadlocks.push({ trace, state });
			}
		}

		for (const { action, next } of nexts) {
			transitionsExplored++;
			const k = model.key(next);
			if (!visited.has(k)) {
				visited.add(k);
				queue.push({ state: next, trace: [...trace, action] });
			}
		}
	}

	return {
		name: model.name,
		statesExplored: visited.size,
		transitionsExplored,
		deadlocks,
		violations: [...violations.values()],
	};
}

export function formatFailure<S>(res: CheckResult<S>): string {
	const lines: string[] = [];
	for (const v of res.violations) {
		lines.push(`  FAIL [${v.invariant}]: ${v.description}`);
		lines.push(`    Shortest trace (${v.trace.length} steps):`);
		for (let i = 0; i < v.trace.length; i++) {
			lines.push(`      ${i + 1}. ${v.trace[i]}`);
		}
	}
	for (const d of res.deadlocks) {
		lines.push(`  DEADLOCK (trace length ${d.trace.length}):`);
		for (let i = 0; i < d.trace.length; i++) {
			lines.push(`      ${i + 1}. ${d.trace[i]}`);
		}
	}
	return lines.join("\n");
}
