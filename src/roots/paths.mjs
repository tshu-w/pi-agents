import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { lstat, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROGRAM_MESSAGE = 'pi-agents-program-run';
const SCRIPT_HDR = /^Script (completed|failed)\nWall time [\d.]+ seconds\nOutput:\n$/;

export const fault = (code, message, extra) => Object.assign(new Error(message), { code, ...extra });

export function readJsonSync(file, fallback, ignoreSyntax = false) {
  try { return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch (e) { if (e.code === 'ENOENT' || (ignoreSyntax && e instanceof SyntaxError)) return fallback; throw e; }
}

/** @param {string} path @returns {Record<string, string>} */
export const readMains = path => readJsonSync(path, {});

export function atomicWriteSync(file, data) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, data, { mode: 0o600 });
  renameSync(tmp, file);
}

export const textOf = content => typeof content === 'string'
  ? content
  : Array.isArray(content) ? content.filter(b => b?.type === 'text').map(b => b.text).join('\n') : '';

export function firstLine(content, limit = 200) {
  const line = textOf(content).trim().split('\n')[0] ?? '';
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}

export function runOutput(content) {
  const [first, ...rest] = content;
  return (first?.type === 'text' && SCRIPT_HDR.test(first.text) ? rest : content).flatMap(i => i.type === 'text' ? [i.text] : []).join('\n');
}

export function parseJsonlBranch(raw) {
  const entries = [], byId = new Map();
  for (const line of raw.split('\n')) {
    if (!line) continue;
    try { const e = JSON.parse(line); if (typeof e?.id === 'string' && e.type !== 'session') { entries.push(e); byId.set(e.id, e); } } catch {}
  }
  const branch = [];
  for (let e = entries.at(-1); e; e = byId.get(e.parentId)) { byId.delete(e.id); branch.push(e); }
  return { entries, branch: branch.reverse() };
}

export function resolvePath(input) {
  const p = input.startsWith('file://') ? fileURLToPath(input) : input;
  return resolve(p === '~' ? homedir() : p.startsWith('~/') ? join(homedir(), p.slice(2)) : p);
}

export function statePaths(env = process.env) {
  const state = env.PI_AGENTS_STATE_DIR ? resolve(env.PI_AGENTS_STATE_DIR) : join(env.XDG_STATE_HOME ?? join(homedir(), '.local/state'), 'pi/agents');
  const runtime = !env.PI_AGENTS_STATE_DIR && env.XDG_RUNTIME_DIR ? join(env.XDG_RUNTIME_DIR, 'pi-agents') : join(state, 'runtime');
  return {
    state, runtime, workbench: join(state, 'workbench.json'), hostLog: join(state, 'host.log'), daemonLog: join(state, 'daemon.log'),
    mainSession: join(state, 'main.json'), locks: join(runtime, 'locks'), daemon: join(runtime, 'daemon.sock'),
    host: pid => join(runtime, `h-${pid}.sock`),
    session: id => join(runtime, `s-${createHash('sha256').update(id).digest('hex').slice(0, 24)}.sock`),
  };
}

export const agentDir = (env = process.env) => env.PI_CODING_AGENT_DIR ? resolvePath(env.PI_CODING_AGENT_DIR) : join(homedir(), '.pi/agent');
export function sessionDir(env = process.env) {
  const c = env.PI_CODING_AGENT_SESSION_DIR || readJsonSync(join(agentDir(env), 'settings.json'), {}, true)?.sessionDir;
  return typeof c === 'string' && c ? resolvePath(c) : join(agentDir(env), 'sessions');
}
export const defaultSessionDir = (cwd, dir) => join(resolve(dir), 'sessions', `--${resolve(cwd).replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`);

export async function prepareDirectory(dir) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) {
    throw new Error(`Agent runtime directory must be private and owned by the current user: ${dir}`);
  }
}
