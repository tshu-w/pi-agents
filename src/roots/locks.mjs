import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

export class SessionOccupiedError extends Error {
  /** `hosted`: a pd host holds it, which `pd attach` reaches. */
  constructor(sessionId, owner, hosted = false) {
    const label = sessionId.startsWith('id:') ? sessionId.slice(3) : basename(sessionId.slice(5), '.jsonl').split('_').pop();
    const pid = owner ? ` (PID ${owner.pid})` : '';
    super(hosted ? `Session ${label} is open in another Pi${pid}. Run \`pd attach ${label}\` to use it.` : `Session ${label} is open in a Pi started without pd${pid}. Quit it there, then open it here.`);
    this.name = 'SessionOccupiedError';
    this.code = 'SESSION_OCCUPIED';
    this.sessionId = sessionId;
    this.owner = owner;
    this.label = label;
  }
}

const pidAlive = pid => { try { process.kill(pid, 0); return true; } catch (e) { if (e.code === 'ESRCH') return false; if (e.code === 'EPERM') return true; throw e; } };
const startOf = pid => {
  const ps = spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
  return ps.status === 0 ? Date.parse(ps.stdout.trim()) : NaN;
};
let selfStart;
const ownStart = () => selfStart ??= startOf(process.pid) || 0;
const alive = (owner, isAlive = pidAlive, startedAt = startOf) => {
  if (owner.pid === process.pid) return owner.start === ownStart();
  if (!isAlive(owner.pid)) return false;
  if (owner.start === 0) return true;
  const started = startedAt(owner.pid);
  return Number.isNaN(started) || Math.abs(owner.start - started) < 3000;
};
const keyHash = id => createHash('sha256').update(id).digest('hex');
const rm = p => { try { unlinkSync(p); } catch (e) { if (e.code !== 'ENOENT') throw e; } };
const pause = new Int32Array(new SharedArrayBuffer(4));
const locks = globalThis[Symbol.for('pi-agents.locks')] ??= new Map();
const cleared = globalThis[Symbol.for('pi-agents.cleared-lock-dirs')] ??= new Set();

function lockFiles(dir, hash) {
  let names;
  try { names = readdirSync(dir); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  const out = [];
  for (const name of names) {
    const m = /^([0-9a-f]{64})\.(\d+)-(\d+)\.lock$/.exec(name);
    if (m && (!hash || m[1] === hash)) out.push({ hash: m[1], path: join(dir, name), owner: { pid: +m[2], start: +m[3] } });
  }
  return out;
}

function createLock(dir, sessionId) {
  const hash = keyHash(sessionId), owner = { pid: process.pid, start: ownStart() };
  const canon = canonicalPath(dir);
  if (!cleared.has(canon)) {
    cleared.add(canon);
    const held = new Set();
    for (const k of locks.keys()) { const i = k.indexOf('\n'); if (k.slice(0, i) === canon) held.add(keyHash(k.slice(i + 1))); }
    for (const l of lockFiles(dir)) if (l.owner.pid === owner.pid && l.owner.start === owner.start && !held.has(l.hash)) rm(l.path);
  }
  const path = join(dir, `${hash}.${owner.pid}-${owner.start}.lock`);
  for (let attempt = 0; ; attempt++) {
    closeSync(openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600));
    let other;
    for (const l of lockFiles(dir, hash)) {
      if (l.path === path) continue;
      if (alive(l.owner)) other ??= l; else rm(l.path);
    }
    if (!other) return { owner, release() { rm(path); } };
    rm(path);
    if (attempt === 3) throw new SessionOccupiedError(sessionId, other.owner);
    Atomics.wait(pause, 0, 0, 5 + Math.random() * 20);
  }
}

export const pruneLocks = dir => { for (const l of lockFiles(dir)) if (!alive(l.owner)) rm(l.path); };

export function acquireLock({ stateDir, sessionId }) {
  const target = resolve(stateDir);
  mkdirSync(target, { recursive: true, mode: 0o700 });
  const info = lstatSync(target);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) {
    throw new Error(`Lock directory must be a private directory owned by the current user: ${stateDir}`);
  }
  const dir = realpathSync(target), key = `${dir}\n${sessionId}`;
  let entry = locks.get(key);
  if (!entry) locks.set(key, entry = { lock: createLock(dir, sessionId), refs: 0 });
  entry.refs++;
  let released = false;
  return {
    owner: entry.lock.owner,
    release() {
      if (released) return;
      released = true;
      if (--entry.refs === 0) { locks.delete(key); entry.lock.release(); }
    },
  };
}

/** @typedef {string & { readonly __brand: 'CanonicalPath' }} CanonicalPath */
/** @param {string} p @returns {CanonicalPath} */
export function canonicalPath(p) {
  try { return /** @type {CanonicalPath} */ (realpathSync(p)); }
  catch (e) { if (e.code !== 'ENOENT') throw e; return /** @type {CanonicalPath} */ (join(canonicalPath(dirname(p)), basename(p))); }
}

export const lockKeys = (file, id) => [`path:${canonicalPath(file)}`, ...(id ? [`id:${id}`] : [])];

export const isLocked = (dir, file, id) => {
  const canon = canonicalPath(dir);
  return lockKeys(file, id).some(k => !locks.has(`${canon}\n${k}`) && lockFiles(dir, keyHash(k)).some(l => alive(l.owner)));
};

export function lockSnapshot(dir) {
  const canon = canonicalPath(dir);
  let index;
  const procs = new Map(), starts = new Map();
  const isAlive = pid => { if (!procs.has(pid)) procs.set(pid, pidAlive(pid)); return procs.get(pid); };
  const startedAt = pid => { if (!starts.has(pid)) starts.set(pid, startOf(pid)); return starts.get(pid); };
  return (file, id) => lockKeys(file, id).some(k => {
    if (locks.has(`${canon}\n${k}`)) return false;
    if (!index) {
      index = new Map();
      for (const { hash, owner } of lockFiles(dir)) (index.get(hash) ?? index.set(hash, []).get(hash)).push(owner);
    }
    return index.get(keyHash(k))?.some(o => alive(o, isAlive, startedAt)) ?? false;
  });
}

export function reserve(stateDir, file, id) {
  const held = [];
  try { for (const sessionId of lockKeys(file, id)) held.push(acquireLock({ stateDir, sessionId })); }
  catch (e) { for (const l of held) l.release(); throw e; }
  return { release() { for (const l of held) l.release(); } };
}
