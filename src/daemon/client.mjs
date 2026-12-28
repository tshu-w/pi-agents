import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { nodeForLaunch } from '../pi.mjs';
import { fault, prepareDirectory } from '../roots/paths.mjs';
import { request } from '../roots/transport.mjs';
import { SEND_TIMEOUT_MS } from './router.mjs';

const RETRY = ['SERVER_CLOSED', 'CONNECTION_CLOSED', 'ECONNRESET', 'INVALID_FRAME'];
const OFFLINE = ['ENOENT', 'ECONNREFUSED'];

export async function ensureDaemon(paths, { sessionDir, signal = undefined }) {
  await prepareDirectory(paths.runtime);
  for (;;) {
    try { return await request(paths.daemon, { action: 'status' }, { signal, timeoutMs: 1000 }); }
    catch (e) {
      if (RETRY.includes(e.code)) { await delay(50, undefined, { signal }); continue; }
      if (!OFFLINE.includes(e.code)) throw e;
    }
    await prepareDirectory(paths.state);
    const log = await open(paths.daemonLog, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    let child, launchError;
    try {
      const info = await log.stat();
      if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077)) throw new Error('Daemon log must be a private regular file');
      const node = await nodeForLaunch();
      signal?.throwIfAborted();
      child = spawn(node, [fileURLToPath(new URL('../../bin/daemon.mjs', import.meta.url)), sessionDir], {
        cwd: paths.runtime, detached: true, stdio: ['ignore', log.fd, log.fd],
      });
      child.on('error', e => { launchError = e; });
      child.once('exit', code => { if (code !== 0) launchError = new Error(`Daemon exited (${code}). See ${paths.daemonLog}`); });
    } finally { await log.close(); }
    child.unref();
    for (;;) {
      signal?.throwIfAborted();
      if (launchError) throw launchError;
      try { return await request(paths.daemon, { action: 'status' }, { signal, timeoutMs: 1000 }); }
      catch (e) {
        if (!OFFLINE.includes(e.code) && !RETRY.includes(e.code)) throw e;
        if (child.exitCode === 0) break;
      }
      await delay(50, undefined, { signal });
    }
  }
}

export async function sendViaDaemon(paths, message, { sessionDir, launch, signal, timeoutMs = SEND_TIMEOUT_MS + 5000 }) {
  const deadline = AbortSignal.timeout(timeoutMs), stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    for (;;) {
      await ensureDaemon(paths, { sessionDir, signal: stop });
      try { return await request(paths.daemon, { action: 'deliver', message, launch }, { signal: stop, timeoutMs }); }
      catch (e) {
        if (e.uncertainDelivery || !((!e.remote && OFFLINE.includes(e.code)) || (e.code === 'SERVER_CLOSED' && e.uncertainDelivery === false))) throw e;
        await delay(50, undefined, { signal: stop });
      }
    }
  } catch (e) {
    if (deadline.aborted && stop.reason === deadline.reason) {
      throw Object.assign(fault('ETIMEDOUT', 'Acknowledgement timed out', typeof e.uncertainDelivery === 'boolean' ? { uncertainDelivery: e.uncertainDelivery } : undefined), { cause: e });
    }
    throw e;
  }
}
