// Imported first by every test file: a test process runs only behind `run.mjs`'s gates (`npm test`), which give it
// PI_TEST_ISOLATED and load `net-gate.mjs` before it; run bare, as `node --test`, it refuses before any test runs.
import { userInfo } from "node:os";

const home = userInfo().homedir;
const inHome = (path) => !path || path === home || path.startsWith(`${home}/`);
if (!process.env.PI_TEST_ISOLATED || !globalThis[Symbol.for("pi-tests.net-gate")] || inHome(process.env.HOME)) {
	throw new Error("Tests run only isolated, from the user's credentials, network, and directories: run them with `npm test` (tests/run.mjs).");
}
