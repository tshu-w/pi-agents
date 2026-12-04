import { readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { discoverRoots, realPath } from './discovery.mjs';
import { lockSnapshot } from './locks.mjs';
import { markedFiles } from '../daemon/sessions.mjs';
import { request } from './transport.mjs';

export async function rootSnapshot(paths, sessionDir, { signal, current } = {}) {
  let sockets;
  try { sockets = (await readdir(paths.runtime)).filter(name => /^s-[a-f0-9]{24}\.sock$/.test(name)); }
  catch (error) { if (error.code === 'ENOENT') sockets = []; else throw error; }
  const online = new Map();
  for (const socket of sockets) {
    signal?.throwIfAborted();
    try {
      const root = await request(join(paths.runtime, socket), { action: 'status' }, { signal, timeoutMs: 1000 });
      if (root?.ready === true && typeof root.id === 'string' && typeof root.cwd === 'string' && typeof root.sessionFile === 'string'
        && ['idle', 'running'].includes(root.state) && paths.session(root.id) === join(paths.runtime, socket)) online.set(root.id, root);
    } catch (error) {
      signal?.throwIfAborted();
      if (!['ENOENT', 'ECONNREFUSED', 'ETIMEDOUT', 'CONNECTION_CLOSED', 'INVALID_FRAME'].includes(error.code)) throw error;
    }
  }
  if (current) online.set(current.id, current);
  const skip = new Set(await Promise.all([...online.values()].map(root => realPath(root.sessionFile))));
  const records = await discoverRoots(sessionDir, { extraFiles: await markedFiles(paths), skip, signal });
  const roots = [];
  const locked = lockSnapshot(paths.locks);
  for (const record of records) {
    signal?.throwIfAborted();
    if (online.has(record.id)) continue;
    try {
      record.state = locked(await realpath(record.sessionFile), record.id) ? 'running' : 'idle';
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    roots.push(record);
  }
  roots.push(...online.values());
  return roots;
}
