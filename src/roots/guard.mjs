import { AsyncLocalStorage } from 'node:async_hooks';
import { closeSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs';
import { acquireLock, canonicalPath, SessionOccupiedError } from './locks.mjs';
import { resolvePath } from './paths.mjs';

export const readSessionId = path => { const h = readSessionHeader(path); return typeof h?.id === 'string' ? h.id : undefined; };

export function readSessionHeader(path) {
  let fd;
  try { fd = openSync(path, 'r'); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
  try {
    let rest = Buffer.alloc(0);
    for (;;) {
      const chunk = Buffer.alloc(Math.max(65536, rest.length));
      const bytes = readSync(fd, chunk);
      const data = rest.length ? Buffer.concat([rest, chunk.subarray(0, bytes)]) : chunk.subarray(0, bytes);
      const end = bytes ? data.lastIndexOf(10) + 1 : data.length;
      for (const line of data.subarray(0, end).toString('utf8').split('\n')) {
        try { const entry = JSON.parse(line); if (entry) return entry.type === 'session' ? entry : undefined; } catch {}
      }
      if (!bytes) return;
      rest = data.subarray(end);
    }
  } finally { closeSync(fd); }
}

const installed = Symbol.for('pi-agents.guard');
export const releaseSession = sm => Object.getPrototypeOf(sm)[installed]?.release(sm);

export function installGuard({ SessionManager, AgentSession, AgentSessionRuntime, parseSessionEntries, stateDir }) {
  const p = SessionManager.prototype;
  if (Object.hasOwn(p, installed)) return p[installed];
  const states = new WeakMap(), ops = new AsyncLocalStorage();
  const drop = r => { if (--r.refs === 0) r.lock.release(); };
  const keys = sm => [`path:${canonicalPath(sm.getSessionFile())}`, `id:${sm.getSessionId()}`];

  function state(sm) {
    let s = states.get(sm);
    if (!s) {
      states.set(sm, s = { held: new Map(), depth: 0, disposed: false });
      const scope = ops.getStore();
      if (scope?.collect) scope.managers.add(sm);
    }
    if (s.disposed) throw new Error('Session lock has been released');
    return s;
  }
  function reserve(held, key) {
    if (held.has(key)) return;
    const scope = ops.getStore();
    const res = scope?.borrow?.get(key) ?? scope?.reserved?.get(key) ?? { lock: acquireLock({ stateDir, sessionId: key }), refs: 0 };
    res.refs++;
    held.set(key, res);
  }
  function reserveFile(held, file) {
    reserve(held, `path:${canonicalPath(file)}`);
    const id = readSessionId(file);
    if (id !== undefined) reserve(held, `id:${id}`);
  }
  const ensure = sm => { if (sm.isPersisted()) { const s = state(sm); for (const k of keys(sm)) reserve(s.held, k); } };
  function release(sm) {
    const s = sm.isPersisted() && states.get(sm);
    if (!s || s.disposed) return;
    s.disposed = true;
    for (const r of s.held.values()) drop(r);
    s.held.clear();
  }
  const cleanupScope = (scope, keep, clear = false) => {
    scope.borrow = undefined;
    for (const r of scope.reserved.values()) drop(r);
    if (clear) scope.reserved.clear();
    if (keep !== null) for (const sm of scope.managers) if (sm !== keep) release(sm);
  };

  for (const name of ['_setSessionFile', 'newSession', '_loadEntries', 'createBranchedSession']) {
    const orig = p[name];
    p[name] = function (...args) {
      if (!this.isPersisted()) return orig.apply(this, args);
      const s = state(this);
      if (s.depth) return orig.apply(this, args);
      const snap = Object.fromEntries(Object.entries(this).map(([k, v]) => [k, v instanceof Map ? new Map(v) : v]));
      const oldKeys = new Set(s.held.keys());
      s.depth++;
      try {
        if (name === '_setSessionFile') reserveFile(s.held, resolvePath(args[0]));
        const result = orig.apply(this, args);
        ensure(this);
        const keep = new Set(keys(this));
        for (const [k, r] of s.held) if (!keep.has(k)) { drop(r); s.held.delete(k); }
        return result;
      } catch (e) {
        Object.assign(this, snap);
        for (const [k, r] of s.held) if (!oldKeys.has(k)) { drop(r); s.held.delete(k); }
        throw e;
      } finally {
        s.depth--;
        if (name === '_setSessionFile' && ops.getStore()) ops.getStore().borrow = undefined;
      }
    };
  }
  for (const name of ['_persist', '_rewriteFile']) {
    const orig = p[name];
    p[name] = function (...args) { ensure(this); return orig.apply(this, args); };
  }

  const open = SessionManager.open;
  SessionManager.open = function (file, ...args) {
    const parent = ops.getStore();
    const scope = { managers: parent?.managers ?? new Set(), reserved: new Map(parent?.reserved), borrow: parent?.borrow, collect: parent?.collect ?? true };
    for (const r of scope.reserved.values()) r.refs++;
    return ops.run(scope, () => {
      let result;
      try { reserveFile(scope.reserved, resolvePath(file)); return result = open.call(this, file, ...args); }
      finally {
        if (parent) cleanupScope(parent, null, true);
        cleanupScope(scope, parent ? null : result);
      }
    });
  };

  SessionManager.forkFrom = function (source, cwd, dir, options) {
    const scope = { managers: new Set(), reserved: new Map(), collect: true };
    return ops.run(scope, () => {
      let result;
      try {
        const src = resolvePath(source);
        const entries = parseSessionEntries(readFileSync(src, 'utf8')).filter(Boolean);
        if (entries[0]?.type !== 'session' || typeof entries[0].id !== 'string') throw new Error(`Cannot fork: invalid session: ${src}`);
        const manager = SessionManager.create(cwd, dir, options);
        const content = [{ ...manager.getHeader(), parentSession: src }, ...entries.filter(e => e.type !== 'session')];
        mkdirSync(manager.getSessionDir(), { recursive: true });
        writeFileSync(manager.getSessionFile(), `${content.map(e => JSON.stringify(e)).join('\n')}\n`, { flag: 'wx' });
        manager.setSessionFile(manager.getSessionFile());
        return result = manager;
      } finally { cleanupScope(scope, result); }
    });
  };

  const dispose = AgentSession.prototype.dispose;
  AgentSession.prototype.dispose = function (...args) { const r = dispose.apply(this, args); release(this.sessionManager); return r; };

  const rp = AgentSessionRuntime.prototype;
  const teardown = rp.teardownCurrent, beforeFork = rp.emitBeforeFork, beforeSwitch = rp.emitBeforeSwitch;
  rp.teardownCurrent = function (...args) { const s = ops.getStore(); if (s) s.collect = false; return teardown.apply(this, args); };
  rp.emitBeforeFork = async function (...args) {
    const r = await beforeFork.apply(this, args), s = ops.getStore();
    if (!r.cancelled && s?.kind === 'fork') { s.collect = true; s.borrow = state(this.session.sessionManager).held; }
    return r;
  };
  rp.emitBeforeSwitch = async function (...args) {
    const r = await beforeSwitch.apply(this, args), s = ops.getStore();
    if (!r.cancelled && s) s.collect = true;
    if (!r.cancelled && s?.kind === 'importFromJsonl') {
      reserveFile(s.reserved, resolvePath(s.input));
      reserve(s.reserved, `path:${canonicalPath(resolvePath(args[1]))}`);
    }
    return r;
  };
  for (const kind of ['switchSession', 'newSession', 'fork', 'importFromJsonl']) {
    const orig = rp[kind];
    rp[kind] = async function (...args) {
      const prev = this.session, scope = { kind, input: args[0], managers: new Set(), reserved: new Map(), collect: false };
      return ops.run(scope, async () => {
        try { return await orig.apply(this, args); }
        catch (e) {
          if (e instanceof SessionOccupiedError && this.session === prev && !states.get(prev.sessionManager)?.disposed) {
            prev.extensionRunner.createContext().ui.notify(e.message, 'warning');
            return { cancelled: true };
          }
          throw e;
        } finally { cleanupScope(scope, this.session.sessionManager, true); }
      });
    };
  }
  const guard = { release };
  Object.defineProperty(p, installed, { value: guard });
  return guard;
}
