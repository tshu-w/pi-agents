import { accessSync, constants, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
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

export function piLaunch(cli, args, env = process.env) {
  const command = executableOnPath('pi', cli, env);
  if (command !== cli && (!existsSync(cli) || realpathSync(command) !== realpathSync(cli))) return { command, args };
  return { command: executableOnPath('node', process.execPath, env), args: [cli, ...args] };
}

const PROBE = fileURLToPath(new URL('./pi-probe.mjs', import.meta.url));

/**
 * Pi's package directory: the package the executable is part of, as npm links it, or else the one Pi reports when run.
 * With `remember`, a file keeps Pi's answer for the executable until that package is gone or a session of another Pi
 * has started since the answer (`notePiPackage`).
 */
export function piPackage(executable, env = process.env, { override = true, remember } = {}) {
  const real = realpathSync(executable);
  let found = packageOf(real);
  // Pi's own override of its package directory (`pi --help`), when it names a built package.
  if (!found && override && env.PI_PACKAGE_DIR && isBuilt(env.PI_PACKAGE_DIR)) found = realpathSync(env.PI_PACKAGE_DIR);
  const known = remember && !found ? readJson(remember) : undefined, entry = known?.found?.[real];
  if (entry && isBuilt(entry.dir) && (known.seen?.id === entry.seen || known.seen.dir === entry.dir)) return entry.dir;
  if (!found) {
    // A script that starts Pi (Homebrew, the official installer, Nix, or the user's own) says nothing of where Pi is.
    // It runs where pd runs, for launchers that pick Pi by directory, with an agent directory of its own; Pi still
    // migrates a legacy project layout there, as its next run there would.
    const agentDir = mkdtempSync(join(tmpdir(), 'pi-agents-probe-'));
    let out = '';
    try { out = execFileSync(executable, ['--no-extensions', '-e', PROBE, '--help'], { env: { ...env, PI_OFFLINE: '1', PI_CODING_AGENT_DIR: agentDir }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000 }); }
    catch {} finally { rmSync(agentDir, { recursive: true, force: true }); }
    const script = /^pi-agents-probe:(.+)$/m.exec(out)?.[1];
    if (script && existsSync(script)) found = packageOf(realpathSync(script));
  }
  if (!found) throw new Error(`Cannot find Pi from ${executable}. Check that "${executable} --version" works.`);
  // Read again: sessions may have noted themselves while pi ran. The answer keeps the note it was asked under.
  if (known) try { const now = readJson(remember); atomicWriteSync(remember, JSON.stringify({ ...now, found: { ...now.found, [real]: { dir: found, seen: known.seen?.id } } })); } catch {}
  return found;
}

/** Records that a session of the Pi in `dir` started, so that answers remembered for another Pi are asked again. */
export function notePiPackage(file, dir) {
  const known = readJson(file);
  if (known.seen?.dir !== dir) try { atomicWriteSync(file, JSON.stringify({ ...known, seen: { dir, id: randomUUID() } })); } catch {}
}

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
