import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

function sessionLabel(key) {
  if (key.startsWith('id:')) return key.slice(3);
  return basename(key.slice(5), '.jsonl').split('_').pop();
}

export class SessionOccupiedError extends Error {
  constructor(sessionId, owner) {
    const label = sessionLabel(sessionId);
    super(`[pi-agents] Session ${label} is in use${owner ? ` (PID ${owner.pid})` : ''}. Quit the other Pi instance.`);
    this.name = 'SessionOccupiedError';
    this.code = 'SESSION_OCCUPIED';
    this.sessionId = sessionId;
    this.owner = owner;
  }
}

const RETRIES = 3;

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; if (error.code === 'EPERM') return true; throw error; }
}

function startOf(pid) {
  const ps = spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
  return ps.status === 0 ? Date.parse(ps.stdout.trim()) : NaN;
}

// The process's own start comes from ps too, since a wrapper may have exec'd Node long after the PID began.
// Without ps it is unknown (0), and others then trust the PID alone.
let selfStart;
const ownStart = () => selfStart ??= startOf(process.pid) || 0;

function alive(owner, isAlive = pidAlive, startedAt = startOf) {
  if (owner.pid === process.pid) return owner.start === ownStart();
  if (!isAlive(owner.pid)) return false;
  if (owner.start === 0) return true;
  const started = startedAt(owner.pid);
  return Number.isNaN(started) || Math.abs(owner.start - started) < 3000;
}

const keyHash = sessionId => createHash('sha256').update(sessionId).digest('hex');

function lockFiles(stateDir, hash) {
  let names;
  try { names = readdirSync(stateDir); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return names.flatMap(name => {
    const match = /^([0-9a-f]{64})\.(\d+)-(\d+)\.lock$/.exec(name);
    if (!match || (hash && match[1] !== hash)) return [];
    const [, key, pid, start] = match;
    return [{ hash: key, path: join(stateDir, name), owner: { pid: Number(pid), start: Number(start) } }];
  });
}

function removeFile(path) {
  try { unlinkSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

const pause = new Int32Array(new SharedArrayBuffer(4));

// A process that replaced itself with execve keeps its PID and start but not the lock table below,
// so the files its previous image left are stale. Each image removes them before its first lock,
// except those of locks in the table, which an earlier copy of this module may have created.
const cleared = globalThis[Symbol.for('pi-agents.cleared-lock-dirs')] ??= new Set();

function clearPreviousImage(stateDir, owner) {
  const directory = canonicalPath(stateDir);
  if (cleared.has(directory)) return;
  cleared.add(directory);
  const held = new Set([...locks.keys()].flatMap(key => {
    const separator = key.indexOf('\n');
    return key.slice(0, separator) === directory ? [keyHash(key.slice(separator + 1))] : [];
  }));
  for (const lock of lockFiles(stateDir)) {
    if (lock.owner.pid === owner.pid && lock.owner.start === owner.start && !held.has(lock.hash)) removeFile(lock.path);
  }
}

function ensureLockDir(stateDir) {
  const target = resolve(stateDir);
  mkdirSync(target, { recursive: true, mode: 0o700 });
  const directory = lstatSync(target);
  if (!directory.isDirectory() || directory.uid !== process.getuid() || (directory.mode & 0o077) !== 0) {
    throw new Error(`Lock directory must be a private directory owned by the current user: ${stateDir}`);
  }
  return realpathSync(target);
}

function createLock(stateDir, sessionId) {
  const hash = keyHash(sessionId);
  const owner = { pid: process.pid, start: ownStart() };
  clearPreviousImage(stateDir, owner);
  const path = join(stateDir, `${hash}.${owner.pid}-${owner.start}.lock`);
  for (let attempt = 0; ; attempt++) {
    closeSync(openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600));
    let other;
    for (const lock of lockFiles(stateDir, hash)) {
      if (lock.path === path) continue;
      if (alive(lock.owner)) other ??= lock;
      else removeFile(lock.path);
    }
    if (!other) return { owner, release() { removeFile(path); } };
    removeFile(path);
    if (attempt === RETRIES) throw new SessionOccupiedError(sessionId, other.owner);
    Atomics.wait(pause, 0, 0, 5 + Math.random() * 20);
  }
}

export function pruneLocks(stateDir) {
  for (const lock of lockFiles(stateDir)) if (!alive(lock.owner)) removeFile(lock.path);
}

const locks = globalThis[Symbol.for('pi-agents.locks')] ??= new Map();

const tableKey = (stateDir, sessionId) => `${canonicalPath(stateDir)}\n${sessionId}`;

export function acquireLock(options) {
  const stateDir = ensureLockDir(options.stateDir);
  const key = `${stateDir}\n${options.sessionId}`;
  let entry = locks.get(key);
  if (!entry) {
    entry = { lock: createLock(stateDir, options.sessionId), refs: 0 };
    locks.set(key, entry);
  }
  entry.refs++;
  let released = false;
  return {
    owner: entry.lock.owner,
    release() {
      if (released) return;
      released = true;
      if (--entry.refs > 0) return;
      locks.delete(key);
      entry.lock.release();
    },
  };
}

/** @typedef {string & { readonly __brand: 'CanonicalPath' }} CanonicalPath */

/**
 * @param {string} path
 * @returns {CanonicalPath}
 */
export function canonicalPath(path) {
  try { return /** @type {CanonicalPath} */ (realpathSync(path)); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return /** @type {CanonicalPath} */ (join(canonicalPath(dirname(path)), basename(path)));
  }
}

export function lockKeys(sessionFile, id) {
  return [`path:${canonicalPath(sessionFile)}`, ...(id ? [`id:${id}`] : [])];
}

function reserveKeys(stateDir, keys) {
  const held = [];
  try {
    for (const sessionId of keys) held.push(acquireLock({ stateDir, sessionId }));
  } catch (error) {
    for (const lock of held) lock.release();
    throw error;
  }
  return { release() { for (const lock of held) lock.release(); } };
}

function heldElsewhere(stateDir, sessionId) {
  if (locks.has(tableKey(stateDir, sessionId))) return false;
  return lockFiles(stateDir, keyHash(sessionId)).some(lock => alive(lock.owner));
}

export function isLocked(stateDir, sessionFile, id) {
  return lockKeys(sessionFile, id).some(key => heldElsewhere(stateDir, key));
}

// For a single listing only. Reservations and direct checks must read the live directory.
export function lockSnapshot(stateDir) {
  let index;
  const processes = new Map();
  const starts = new Map();
  const isAlive = pid => {
    if (!processes.has(pid)) processes.set(pid, pidAlive(pid));
    return processes.get(pid);
  };
  const startedAt = pid => {
    if (!starts.has(pid)) starts.set(pid, startOf(pid));
    return starts.get(pid);
  };
  return (sessionFile, id) => lockKeys(sessionFile, id).some(key => {
    if (locks.has(tableKey(stateDir, key))) return false;
    if (!index) {
      index = new Map();
      for (const { hash, owner } of lockFiles(stateDir)) {
        if (!index.has(hash)) index.set(hash, []);
        index.get(hash).push(owner);
      }
    }
    return index.get(keyHash(key))?.some(owner => alive(owner, isAlive, startedAt)) ?? false;
  });
}

export function reserve(stateDir, sessionFile, id) {
  return reserveKeys(stateDir, lockKeys(sessionFile, id));
}
