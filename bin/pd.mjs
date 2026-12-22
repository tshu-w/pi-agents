#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { styleText } from 'node:util';
import { markedFiles } from '../src/daemon/sessions.mjs';
import { attach, detachMatcher, holdsFile, hostSessionFile, settledHosts, startHost } from '../src/host/client.mjs';
import { argGroups } from '../src/host/rpc-client.mjs';
import { findExecutableOnPath, piPackage } from '../src/pi.mjs';
import { discoverRoots, findRoot } from '../src/roots/discovery.mjs';
import { readSessionId } from '../src/roots/guard.mjs';
import { canonicalPath } from '../src/roots/locks.mjs';
import { defaultSessionDir, readMains, resolvePath, sessionDir, statePaths } from '../src/roots/paths.mjs';

process.title = 'pi-agents';
const error = text => styleText('red', text, { stream: process.stderr });
const real = findExecutableOnPath('pi');
if (!real) { process.stderr.write(`${error('pd needs Pi: install it so that pi is on PATH.')}\n`); process.exit(1); }

let args = process.argv.slice(2);
let root;
try { root = piPackage(real, process.env, { remember: join(statePaths().state, 'pi.json') }); } catch (e) { process.stderr.write(`${error(e.message)}\n`); process.exit(1); }
const paths = statePaths(), dist = f => import(pathToFileURL(join(root, 'dist', f)).href);
const { parseArgs } = await dist('cli/args.js');
const { ENV_SESSION_DIR, getAgentDir } = await dist('config.js');
let parsed = parseArgs(args);
const COMMANDS = new Set(['install', 'remove', 'uninstall', 'update', 'list', 'config', 'auth', 'mcp']);

async function sessionDirOption() {
  const c = parsed.sessionDir || process.env[ENV_SESSION_DIR] || (await dist('core/settings-manager.js')).SettingsManager.create(process.cwd(), getAgentDir()).getSessionDir();
  return c ? resolvePath(c) : undefined;
}

async function runningTarget() {
  let match;
  const { session, sessionId } = parsed;
  if (session) {
    const file = resolve(session), id = readSessionId(file);
    match = h => h.session && (h.session.id.startsWith(session) || h.session.id === id || holdsFile(h, file));
  } else if (sessionId && parsed.fork === undefined) {
    const dir = await sessionDirOption(), file = (await dist('core/session-manager.js')).SessionManager.findById(process.cwd(), sessionId, dir);
    const expected = dir ?? defaultSessionDir(process.cwd(), getAgentDir());
    match = h => h.session && (file ? holdsFile(h, file)
      : h.session.id === sessionId && canonicalPath(dirname(hostSessionFile(h))) === canonicalPath(expected) && h.session.cwd === process.cwd());
  } else if (parsed.continue) {
    const configured = await sessionDirOption(), fallback = defaultSessionDir(process.cwd(), getAgentDir()), dir = configured ?? fallback;
    const file = (await dist('core/session-manager.js')).findMostRecentSession(dir, dir === fallback ? undefined : process.cwd()) ?? undefined;
    if (file) match = h => holdsFile(h, file);
  }
  return match && (await settledHosts(paths, match)).find(match);
}

async function attachAndReport(socket, send) {
  const tui = await import(pathToFileURL(createRequire(join(root, 'package.json')).resolve('@earendil-works/pi-tui')).href);
  const { KeybindingsManager } = await dist('core/keybindings.js');
  let sent;
  const result = await attach(socket, { isDetach: detachMatcher(tui, KeybindingsManager.create(getAgentDir())), onAttach: () => { sent = send?.(); } });
  const failure = await sent;
  if (failure) process.stderr.write(`${error(failure)}\n`);
  if (result.reason === 'exited') process.exit(failure ? 1 : result.exitCode ?? 0);
  if (result.reason === 'closed') { process.stderr.write(`${error(`The host stopped unexpectedly. See ${paths.hostLog}`)}\n`); process.exit(1); }
  if (result.reason === 'takeover') process.stdout.write('Attached in another terminal.\n');
  process.stdout.write(`${styleText('dim', 'Pi keeps running. To reattach:')} pd attach ${result.session?.id ?? '<session>'}\n`);
  process.exit(failure ? 1 : 0);
}

const warnIgnored = opts => {
  const ignored = argGroups(parseArgs, opts).filter(([o]) => !['--session', '--session-id', '--session-dir', '-c', '--continue'].includes(o)).flat();
  if (ignored.length) process.stderr.write(`${styleText('yellow', `The Session is already running; using it without applying: ${ignored.join(' ')}`, { stream: process.stderr })}\n`);
};

if (args[0] === 'main') {
  const flags = new Set();
  const groups = argGroups(parseArgs, args.slice(1)).flatMap(([o, ...v]) => {
    if (!['--new', '--id'].includes(o)) return [[o, ...v]];
    flags.add(o); return v.length ? [v] : [];
  });
  const choosing = groups.find(([o]) => ['--session', '--session-id', '--fork', '-c', '--continue', '-r', '--resume', '--no-session'].includes(o));
  if (flags.size && choosing) { process.stderr.write(`${error(`pd main ${[...flags].join(' ')} does not take ${choosing[0]}.`)}\n`); process.exit(2); }
  const named = parseArgs(groups.flat()).name, name = named ?? 'main';
  const options = groups.filter(([o]) => !['--name', '-n'].includes(o)).flat();
  const file = readMains(paths.mainSession)[name], holds = h => holdsFile(h, file);
  const host = file && !existsSync(file) && (await settledHosts(paths, holds)).find(holds);
  const current = file && (existsSync(file) || host);
  if (flags.has('--id')) {
    const id = current && (host ? host.session.id : readSessionId(file));
    if (!id) { process.stderr.write(`${error(`No main Agent for "${name}".`)}\n`); process.exit(1); }
    process.stdout.write(`${id}\n`); process.exit(0);
  }
  if (current && !flags.has('--new')) args = ['--session', file, ...options];
  else { if (named === undefined) process.chdir(homedir()); args = [`--main=${name}`, '--name', name, ...options]; }
  parsed = parseArgs(args);
}

const interactive = process.stdin.isTTY && process.stdout.isTTY;
const headlessMode = parsed.mode === 'json' || parsed.mode === 'rpc' ? parsed.mode : (!interactive || parsed.print) ? 'text' : undefined;

if (args[0] === 'attach' && interactive) {
  const query = args[1];
  if (!query) { process.stderr.write(`${error('Usage: pd attach <session>')}\n`); process.exit(2); }
  const wanted = h => h.session && (h.session.id.startsWith(query) || h.session.name === query);
  const hosted = (await settledHosts(paths, wanted)).filter(wanted);
  if (hosted.length === 1) await attachAndReport(hosted[0].socket);
  const extraFiles = hosted.length ? [] : await markedFiles(paths);
  const exact = hosted.length ? undefined : await findRoot(sessionDir(), query, { extraFiles });
  const roots = hosted.length ? [] : exact ? [exact] : (await discoverRoots(sessionDir(), { extraFiles })).filter(r => r.id.startsWith(query) || r.name === query);
  const matches = hosted.length ? hosted.map(h => h.session) : roots;
  if (matches.length !== 1) {
    process.stderr.write(matches.length
      ? `${error(`"${query}" matches several Sessions:`)}\n${matches.map(m => `  ${m.id}  ${m.name ?? ''}`).join('\n')}\n`
      : `${error(`No Session matches "${query}".`)}\n`);
    process.exit(1);
  }
  const socket = await startHost(paths, { pi: real, args: ['--session', roots[0].sessionFile], cwd: roots[0].cwd, cols: process.stdout.columns, rows: process.stdout.rows, waitForTerminal: true });
  await attachAndReport(socket);
} else if (args[0] === 'agents' && interactive) {
  await (await import('../src/workbench.mjs')).workbench({ pi: real, root, paths, sessionDir: sessionDir() });
  process.exit(0);
} else if (COMMANDS.has(args[0]) || parsed.help || parsed.version || parsed.export !== undefined || parsed.listModels !== undefined || parsed.noSession) {
  const child = spawn(real, args, { stdio: 'inherit' });
  process.on('SIGINT', () => {});
  child.on('exit', (code, signal) => signal ? (process.removeAllListeners(signal), process.kill(process.pid, signal)) : process.exit(code));
} else if (headlessMode) {
  await (await import('../src/host/rpc-client.mjs')).runHeadless({ pi: real, root, paths, args, mode: headlessMode, findRunning: runningTarget, warnIgnored });
} else {
  const running = await runningTarget();
  const send = running ? await (await import('../src/host/rpc-client.mjs')).startupMessages({ pi: real, root, paths, args, running, warnIgnored }) : undefined;
  const socket = running?.socket ?? await startHost(paths, { pi: real, args, cwd: process.cwd(), cols: process.stdout.columns, rows: process.stdout.rows, waitForTerminal: true });
  await attachAndReport(socket, send);
}
