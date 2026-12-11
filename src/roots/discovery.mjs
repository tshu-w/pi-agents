import { createReadStream } from 'node:fs';
import { readdir, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { markedFiles } from '../daemon/sessions.mjs';
import { lockSnapshot } from './locks.mjs';
import { firstLine } from './paths.mjs';
import { request } from './transport.mjs';

const cache = new Map(), realPaths = new Map();

export async function realPath(file) {
  let real = realPaths.get(file);
  if (real === undefined) {
    try { real = await realpath(file); } catch (e) { if (e.code === 'ENOENT') return file; throw e; }
    realPaths.set(file, real);
  }
  return real;
}

export const isOwnedSession = entries => entries.some(e => e.type === 'custom' && e.customType === 'pi-agents-tree' && typeof e.data?.rootId === 'string');

// Read-only discovery must never open a SessionManager: opening can migrate or repair a live session.
export async function readRootFile(sessionFile, { signal } = {}) {
  signal?.throwIfAborted();
  let meta;
  try { meta = await stat(sessionFile); } catch (e) { if (e.code === 'ENOENT') { cache.delete(sessionFile); return; } throw e; }
  const stamp = `${meta.dev}:${meta.ino}:${meta.size}:${meta.mtimeMs}:${meta.ctimeMs}`;
  const prev = cache.get(sessionFile);
  if (prev?.stamp === stamp) return prev.root ? { ...prev.root } : undefined;
  const remember = root => (cache.set(sessionFile, { stamp, root }), root ? { ...root } : undefined);
  const input = createReadStream(sessionFile, { encoding: 'utf8', signal });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let header, name, summary, title, reply;
  try {
    for await (const line of lines) {
      signal?.throwIfAborted();
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (!e || typeof e !== 'object') continue;
      if (!header) {
        if (e.type !== 'session' || typeof e.id !== 'string' || !e.id || typeof e.cwd !== 'string') return remember();
        header = e;
      }
      if (isOwnedSession([e])) return remember();
      if (e.type === 'session_info') name = typeof e.name === 'string' ? e.name : undefined;
      else if (e.type === 'compaction' && typeof e.summary === 'string') summary = e.summary;
      else if (e.type === 'message' && e.message?.role === 'user') title ??= firstLine(e.message.content);
      else if (e.type === 'message' && e.message?.role === 'assistant') reply = firstLine(e.message.content) || firstLine(e.message.errorMessage) || reply;
    }
  } catch (e) {
    if (e.code === 'ENOENT') { cache.delete(sessionFile); return; }
    throw e;
  } finally {
    lines.close();
    input.destroy();
  }
  if (!header) return remember();
  return remember({ id: header.id, name, title: title || undefined, reply, cwd: header.cwd, summary, sessionFile, updatedAt: meta.mtime.toISOString(), state: 'unknown' });
}

async function sessionFiles(sessionDir, extraFiles, signal) {
  signal?.throwIfAborted();
  let dirs;
  try { dirs = await readdir(sessionDir, { withFileTypes: true }); }
  catch (e) { if (e.code === 'ENOENT') dirs = []; else throw e; }
  const files = new Map();
  const add = async file => { const real = await realPath(file); if (!files.has(real)) files.set(real, file); };
  for (const file of extraFiles) await add(file);
  for (const d of dirs) {
    signal?.throwIfAborted();
    if (d.isFile() && d.name.endsWith('.jsonl')) await add(join(sessionDir, d.name));
    if ((!d.isDirectory() && !d.isSymbolicLink()) || d.name === 'subagents') continue;
    const p = join(sessionDir, d.name);
    let entries;
    try { entries = await readdir(p, { withFileTypes: true }); }
    catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') continue; throw e; }
    for (const e of entries) if ((e.isFile() || e.isSymbolicLink()) && e.name.endsWith('.jsonl')) await add(join(p, e.name));
  }
  return files.values();
}

export async function discoverRoots(sessionDir, { extraFiles = [], ids, skip, signal } = {}) {
  const roots = [];
  for (const file of await sessionFiles(sessionDir, extraFiles, signal)) {
    const named = /_([0-9a-f-]{36})\.jsonl$/.exec(file)?.[1];
    if ((ids && named && !ids.has(named)) || (skip?.size && skip.has(await realPath(file)))) continue;
    const root = await readRootFile(file, { signal });
    if (root && (!ids || ids.has(root.id))) roots.push(root);
  }
  return roots;
}

export async function findRoot(sessionDir, id, { extraFiles = [], signal } = {}) {
  for (const file of await sessionFiles(sessionDir, extraFiles, signal)) {
    if (!file.endsWith(`_${id}.jsonl`)) continue;
    const root = await readRootFile(file, { signal });
    if (root?.id === id) return root;
  }
  return (await discoverRoots(sessionDir, { extraFiles, signal })).find(e => e.id === id);
}

export async function rootSnapshot(paths, sessionDir, { signal, current } = {}) {
  let sockets;
  try { sockets = (await readdir(paths.runtime)).filter(n => /^s-[a-f0-9]{24}\.sock$/.test(n)); }
  catch (e) { if (e.code === 'ENOENT') sockets = []; else throw e; }
  const online = new Map();
  for (const s of sockets) {
    signal?.throwIfAborted();
    try {
      const root = await request(join(paths.runtime, s), { action: 'status' }, { signal, timeoutMs: 1000 });
      if (root?.ready === true && typeof root.id === 'string' && typeof root.cwd === 'string' && typeof root.sessionFile === 'string'
        && ['idle', 'running'].includes(root.state) && paths.session(root.id) === join(paths.runtime, s)) online.set(root.id, root);
    } catch (e) {
      signal?.throwIfAborted();
      if (!['ENOENT', 'ECONNREFUSED', 'ETIMEDOUT', 'CONNECTION_CLOSED', 'INVALID_FRAME'].includes(e.code)) throw e;
    }
  }
  if (current) online.set(current.id, current);
  const skip = new Set(await Promise.all([...online.values()].map(r => realPath(r.sessionFile))));
  const records = await discoverRoots(sessionDir, { extraFiles: await markedFiles(paths), skip, signal });
  const roots = [], locked = lockSnapshot(paths.locks);
  for (const r of records) {
    signal?.throwIfAborted();
    if (online.has(r.id)) continue;
    try { r.state = locked(await realpath(r.sessionFile), r.id) ? 'running' : 'idle'; }
    catch (e) { if (e.code === 'ENOENT') continue; throw e; }
    roots.push(r);
  }
  roots.push(...online.values());
  return roots;
}
