import { formatFailure, type CheckResult, type MutantResult } from "./bfs.ts";
import { runSchedulerChecks } from "./scheduler.ts";
import { runDeliveryShutdownChecks } from "./delivery-shutdown.ts";
import { runWaitSendChecks } from "./wait-send.ts";

const verbose = process.argv.includes("--verbose");

const suites = [
	runSchedulerChecks(),
	runDeliveryShutdownChecks(),
	runWaitSendChecks(),
];

let failed = false;

console.log("=== Real Models (expected: PASS) ===");
for (const suite of suites) {
	for (const res of suite.real as CheckResult<unknown>[]) {
		const ok = res.violations.length === 0 && res.deadlocks.length === 0;
		console.log(`[${ok ? "PASS" : "FAIL"}] ${res.name} (${res.statesExplored} states, ${res.transitionsExplored} transitions)`);
		if (!ok) {
			failed = true;
			console.log(formatFailure(res));
		}
	}
}

console.log("\n=== Mutant Checks (expected: specific invariant failure) ===");
for (const suite of suites) {
	for (const { expected, result: res } of suite.mutants as MutantResult[]) {
		const matched =
			expected === "DEADLOCK"
				? res.deadlocks.length > 0
				: res.violations.some((v) => v.invariant === expected);
		const actual = [
			...res.violations.map((v) => `${v.invariant} (${v.trace.length} steps)`),
			...res.deadlocks.map((d) => `DEADLOCK (${d.trace.length} steps)`),
		].join(", ");
		console.log(
			`[${matched ? "CAUGHT" : "MISSED"}] ${res.name} (${res.statesExplored} states) expected=${expected}${actual ? ` actual=${actual}` : " actual=NONE"}`,
		);
		if (!matched) {
			failed = true;
		} else if (verbose) {
			console.log(formatFailure(res));
		}
	}
}

if (failed) {
	console.error("\nVerification FAILED.");
	process.exit(1);
}
console.log("\nAll real models PASSED and all mutants triggered their expected invariant.");
