// Imported first by every test file: a test process runs only behind `run.mjs`'s gates (`npm test`), which give it
// PI_TEST_ISOLATED and load `net-gate.mjs` before it; run bare, as `node --test`, it refuses before any test runs.
import { userInfo } from "node:os";
import { after } from "node:test";

const home = userInfo().homedir;
const inHome = (path) => !path || path === home || path.startsWith(`${home}/`);
if (!process.env.PI_TEST_ISOLATED || !globalThis[Symbol.for("pi-tests.net-gate")] || inHome(process.env.HOME)) {
	throw new Error("Tests run only isolated, from the user's credentials, network, and directories: run them with `npm test` (tests/run.mjs).");
}

// Closing a root arms a kill of its own process that bounds its exit (src/index.ts); a test process goes on after
// closing roots, so while its tests run that kill is recorded and asked again 30 s later. Once they have ended, it is
// sent: a file whose leaked work keeps it running still ends.
const selfKills = (globalThis[Symbol.for("pi-tests.self-kills")] ??= []);
const kill = process.kill.bind(process);
const recordSelfKill = (pid, signal) => {
	if (pid !== process.pid || signal !== "SIGKILL") return kill(pid, signal);
	selfKills.push(signal);
	globalThis.setTimeout(() => process.kill(pid, signal), 30_000).unref();
	return true;
};
process.kill = recordSelfKill;
globalThis[Symbol.for("pi-tests.record-self-kill")] = recordSelfKill;
after(() => { process.kill = kill; });
