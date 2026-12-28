import { accessSync, constants, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteSync } from './roots/paths.mjs';

const PACKAGE = '@earendil-works/pi-coding-agent';

export function findExecutableOnPath(name, env = process.env, match) {
  if (!env.PATH) return;
  for (const dir of env.PATH.split(delimiter)) {
    const candidate = resolve(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile() && (!match || match(candidate))) return candidate;
    } catch {}
  }
}

export function executableOnPath(name, current, env = process.env) {
  // Launches compare what each pi runs, which PI_PACKAGE_DIR does not say.
  const id = name === 'pi' ? c => piPackage(c, env, { override: false }) : realpathSync;
  return findExecutableOnPath(name, env, existsSync(current) ? c => id(c) === id(current) : undefined) ?? current;
}

/**
 * The Node to start another process with: this process's, while it still starts, so that a copy of Node named after its
 * program keeps its name; else, as when a library it links was removed by an upgrade, the Node on PATH.
 */
export async function nodeForLaunch(env = process.env, current = process.execPath) {
  const command = executableOnPath('node', current, env);
  // Taken before the check, so that an upgrade that relinks it meanwhile does not hide the new Node.
  const broken = existsSync(command) ? realpathSync(command) : undefined;
  if (await starts(command, env)) return command;
  // A PATH entry for the same file does not start either.
  return findExecutableOnPath('node', env, c => realpathSync(c) !== broken) ?? command;
}

const starts = (node, env) => new Promise(done => execFile(node, ['--version'], { env, timeout: 10_000, killSignal: 'SIGKILL' }, e => done(!e)));

export function piLaunch(cli, args, env = process.env) {
  const command = executableOnPath('pi', cli, env);
  if (command !== cli && (!existsSync(cli) || realpathSync(command) !== realpathSync(cli))) return { command, args };
  return { command: executableOnPath('node', process.execPath, env), args: [cli, ...args] };
}

const PROBE = fileURLToPath(new URL('./pi-probe.mjs', import.meta.url));

/**
 * Pi's package directory: the package the executable is part of, as npm links it, or else the one Pi reports when run.
 * With `remember`, a directory keeps Pi's answer for the executable for a day, until that package is gone, or until a
 * session of another Pi has started since the answer (`notePiPackage`). Answers are not kept per directory: a launcher
 * that picks Pi by directory needs PI_PACKAGE_DIR set per project to be found right in each.
 */
export function piPackage(executable, env = process.env, { override = true, remember, cwd } = {}) {
  const real = realpathSync(executable);
  let found = packageOf(real);
  // Pi's own override of its package directory (`pi --help`), when it names a built package.
  if (!found && override && env.PI_PACKAGE_DIR && isBuilt(env.PI_PACKAGE_DIR)) found = realpathSync(env.PI_PACKAGE_DIR);
  const seen = remember && !found ? readJson(join(remember, 'seen.json')) : undefined;
  const entry = seen && readJson(join(remember, 'found.json'))[real];
  if (entry && Date.now() - entry.at < DAY && isBuilt(entry.dir) && (seen.id === entry.seen || seen.dir === entry.dir)) return entry.dir;
  if (!found) {
    // A script that starts Pi (Homebrew, the official installer, Nix, or the user's own) says nothing of where Pi is.
    // It runs where pd runs, for launchers that pick Pi by directory, with an agent directory of its own; Pi still
    // migrates a legacy project layout there, as its next run there would; `cwd` runs it elsewhere.
    const agentDir = mkdtempSync(join(tmpdir(), 'pi-agents-probe-'));
    let out = '';
    try { out = execFileSync(resolve(executable), ['--no-extensions', '-e', PROBE, '--help'], { env: { ...env, PI_OFFLINE: '1', PI_CODING_AGENT_DIR: agentDir }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000, ...(cwd && { cwd }) }); }
    catch {} finally { rmSync(agentDir, { recursive: true, force: true }); }
    const script = /^pi-agents-probe:(.+)$/m.exec(out)?.[1];
    if (script && existsSync(script)) found = packageOf(realpathSync(script));
  }
  if (!found) throw new Error(`Cannot find Pi from ${executable}. Check that "${executable} --version" works.`);
  // The answer keeps the note it was asked under, so a session that started while pi ran asks again.
  if (seen) try { const file = join(remember, 'found.json'); atomicWriteSync(file, JSON.stringify({ ...readJson(file), [real]: { dir: found, seen: seen.id, at: Date.now() } })); } catch {}
  return found;
}

/** Records that a session of the Pi in `dir` started, so that answers remembered for another Pi are asked again. */
export function notePiPackage(remember, dir) {
  const file = join(remember, 'seen.json');
  if (readJson(file).dir !== dir) try { atomicWriteSync(file, JSON.stringify({ dir, id: randomUUID() })); } catch {}
}

/**
 * The Pi that Pi `version`, from `dir`, should give way to, as `{ dir, version }`, either unknown when undefined: `dir`
 * itself once it holds another version or none, or else the directory of the latest session (`notePiPackage`) when that
 * holds another version. Undefined while this Pi is current; with `dir` undefined, only a later session tells.
 */
export function nextPi(remember, dir, version) {
  const own = dir === undefined ? version : piVersion(dir);
  if (own !== undefined && own !== version) return { dir, version: own };
  const noted = readJson(join(remember, 'seen.json')).dir;
  const other = typeof noted === 'string' && noted !== dir ? piVersion(noted) : undefined;
  if (other !== undefined && other !== version) return { dir: noted, version: other };
  if (own === undefined) return {};
}

/** The version of the Pi package in `dir`, if it holds one. */
export function piVersion(dir) {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    return pkg.name === PACKAGE && typeof pkg.version === 'string' ? pkg.version : undefined;
  } catch {}
}

const DAY = 86_400_000;
const isBuilt = dir => isPackage(dir) && existsSync(join(dir, 'dist/cli/args.js'));

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) ?? {}; } catch { return {}; }
}

/** The Pi CLI script this process runs, if it runs one. */
export function runningCli() {
  const script = process.argv[1] && existsSync(process.argv[1]) ? realpathSync(process.argv[1]) : undefined;
  return script && packageOf(script) ? script : undefined;
}

export function packageOf(file) {
  for (let dir = dirname(file); dirname(dir) !== dir; dir = dirname(dir)) if (isPackage(dir)) return dir;
}

function isPackage(dir) {
  try { return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).name === PACKAGE; }
  catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e; return false; }
}
