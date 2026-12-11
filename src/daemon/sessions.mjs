import { constants } from 'node:fs';
import { open, readFile, realpath, rename, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { relative, resolve } from 'node:path';
import { discoverRoots, readRootFile, realPath } from '../roots/discovery.mjs';
import { canonicalPath, lockSnapshot } from '../roots/locks.mjs';
import { readMains } from '../roots/paths.mjs';

const MARKS_VERSION = 1;

async function readMarks(file) {
  try {
    const v = JSON.parse(await readFile(file, 'utf8'));
    if (v?.version === MARKS_VERSION && v.sessions && typeof v.sessions === 'object') return v.sessions;
  } catch (e) { if (e.code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e; }
  return {};
}

export const markedFiles = async paths => Object.values(await readMarks(paths.workbench)).flatMap(m => m.sessionFile ?? []);

export async function createSessions(paths, sessionDir) {
  const marks = await readMarks(paths.workbench), live = new Map();
  let saving = Promise.resolve();
  const save = () => {
    const data = JSON.stringify({ version: MARKS_VERSION, sessions: marks });
    return saving = saving.then(async () => {
      const tmp = `${paths.workbench}.${randomUUID()}.tmp`;
      const f = await open(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      try { await f.writeFile(data); } finally { await f.close(); }
      await rename(tmp, paths.workbench);
    }).catch(e => console.error(`[pi-agents] Saving seen marks failed: ${e.message}`));
  };
  const files = () => Object.values(marks).flatMap(m => m.sessionFile ?? []);
  const unseen = m => m?.last && !m.last.quiet && (m.seen ?? 0) < m.last.at;
  const finished = (id, turn) => {
    const m = marks[id] ??= {};
    if (m.last && m.last.at >= turn.at) return false;
    const quiet = turn.by === 'agent' && turn.replied === true && turn.failed !== true;
    m.last = { at: turn.at, failed: turn.failed === true, ...(quiet && { quiet }) };
    return true;
  };

  return {
    update(state) {
      live.set(state.id, { ...state, since: live.get(state.id)?.since ?? new Date().toISOString() });
      let changed = state.turn ? finished(state.id, state.turn) : false;
      if (state.sessionFile && relative(sessionDir, state.sessionFile).startsWith('..') && marks[state.id]?.sessionFile !== state.sessionFile) {
        (marks[state.id] ??= {}).sessionFile = state.sessionFile; changed = true;
      }
      if (!state.attached && !marks[state.id]?.listed) { (marks[state.id] ??= {}).listed = true; changed = true; }
      const m = marks[state.id];
      if (state.attached && m?.last && (m.seen ?? 0) < m.last.at) { m.seen = m.last.at; changed = true; }
      if (changed) save();
    },
    end(id, { abnormal = false } = {}) { live.delete(id); if (abnormal && finished(id, { at: Date.now(), failed: true })) save(); },
    show(id) { (marks[id] ??= {}).listed = true; save(); },
    see(id, at) {
      const m = marks[id];
      if (!m?.last) return;
      if (at === undefined) at = m.last.at;
      if (Number.isFinite(at) && at <= m.last.at && (m.seen ?? 0) < at) { m.seen = at; save(); }
    },
    hide(id) {
      const m = marks[id];
      if (!m) return;
      delete m.listed;
      if (m.last) m.seen = m.last.at; else delete marks[id];
      save();
    },
    files,
    async list({ signal } = {}) {
      const ids = new Set(live.keys());
      for (const [id, m] of Object.entries(marks)) if (m.listed || unseen(m)) ids.add(id);
      const running = new Set(await Promise.all([...live.values()].flatMap(s => s.sessionFile ? [realPath(s.sessionFile)] : [])));
      const records = await discoverRoots(sessionDir, { extraFiles: files(), ids, skip: running, signal });
      const mains = new Map(Object.entries(readMains(paths.mainSession)).map(([n, f]) => [canonicalPath(resolve(f)), n]));
      const recorded = new Set(await Promise.all(records.map(r => realPath(r.sessionFile))));
      for (const f of mains.keys()) {
        if (running.has(f) || recorded.has(f)) continue;
        const r = await readRootFile(f, { signal });
        if (r) records.push(r);
      }
      const rows = new Map(), locked = lockSnapshot(paths.locks);
      for (const r of records) {
        let status = 'idle';
        if (!live.has(r.id)) {
          try { if (locked(await realpath(r.sessionFile), r.id)) status = 'unknown'; }
          catch (e) { if (e.code === 'ENOENT') continue; throw e; }
        }
        rows.set(r.id, { id: r.id, name: r.name, title: r.title, reply: r.reply, cwd: r.cwd, sessionFile: r.sessionFile, updatedAt: r.updatedAt, status });
      }
      for (const s of live.values()) {
        const saved = rows.get(s.id);
        let updatedAt = saved?.updatedAt;
        if (!updatedAt && s.sessionFile) try { updatedAt = (await stat(s.sessionFile)).mtime.toISOString(); } catch (e) { if (e.code !== 'ENOENT') throw e; }
        rows.set(s.id, { ...saved, ...s, title: s.title ?? saved?.title, reply: s.reply ?? saved?.reply, status: s.blocked ? 'blocked' : s.working ? 'working' : 'idle', running: true, updatedAt: updatedAt ?? s.since });
      }
      return [...rows.values()].map(row => {
        const m = marks[row.id], attention = unseen(m) ? (m.last.failed ? 'failed' : 'done') : undefined;
        const main = row.sessionFile && mains.get(canonicalPath(resolve(row.sessionFile)));
        return { ...row, ...(attention && { attention }), ...(m?.last && { finishedAt: m.last.at }), ...(main && { main }) };
      });
    },
    saved: () => saving,
  };
}
