import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { open, readdir, stat, unlink } from 'node:fs/promises';
import net from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { nodeForLaunch } from '../pi.mjs';
import { canonicalPath, SessionOccupiedError } from '../roots/locks.mjs';
import { fault, prepareDirectory } from '../roots/paths.mjs';
import { FRAME, frame, json, readFrames } from './frames.mjs';

const HOST = fileURLToPath(new URL('../../bin/host.mjs', import.meta.url));
const RESET = '\x1b[<u\x1b[>4;0m\x1b[?2004l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1004l\x1b[?2031l\x1b[?25h\x1b[0m\x1b]7501;state=clear\x1b\\\x1b]9;4;0\x07';
const ALT_SCREEN = /\x1b\[\?1049([hl])/g;
const KEYS = /\x1b\[[0-?]*[ -/]*[@-~]|\x1bO[\s\S]|\x1b?[\s\S]/g;
const INCOMPLETE_KEY = /(?:\x1b\[[0-?]*[ -/]*|\x1bO)$/;

export const detachMatcher = (tui, keybindings) => seq => !tui.isKeyRelease(seq) && keybindings.matches(seq, 'app.suspend');
export const hostSessionFile = host => host.session?.file && resolve(host.cwd, host.session.file);
export const holdsFile = (host, file) => { const h = hostSessionFile(host); return Boolean(h) && canonicalPath(h) === canonicalPath(file); };
export const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; } };

export function drain(stdin, stdout) {
  return new Promise(res => {
    let input = '';
    const done = () => { clearTimeout(timer); stdin.off('data', onData); res(); };
    const onData = data => { input += data.toString('latin1'); if (/\x1b\[0n/.test(input)) done(); else input = input.slice(-64); };
    const timer = setTimeout(done, 1000);
    stdin.on('data', onData);
    stdout.write('\x1b[5n');
  });
}

export function hostStatus(path) {
  return new Promise((res, rej) => {
    const socket = net.connect(path);
    socket.setTimeout(1000, () => socket.destroy(fault('ETIMEDOUT', 'Host status timed out')));
    socket.on('error', rej);
    socket.on('close', () => rej(fault('ECONNRESET', 'Host closed without a status')));
    socket.on('connect', () => socket.write(frame(FRAME.status)));
    readFrames(socket, (type, body) => { if (type === FRAME.status) { res(json(body)); socket.destroy(); } });
  });
}

/** `e` as it says who holds the Session: a pd host, other than the one this Pi runs in, or a Pi started without pd. */
export async function occupiedBy(paths, e) {
  if (!(e instanceof SessionOccupiedError)) return e;
  const own = Number(process.env.PI_AGENTS_HOST_PID);
  const hosted = await listHosts(paths).then(hosts => hosts.some(h => h.pid !== own && h.session?.id === e.label), () => false);
  return hosted ? new SessionOccupiedError(e.sessionId, e.owner, true) : e;
}

export async function listHosts(paths) {
  let names;
  try { names = await readdir(paths.runtime); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  const hosts = [];
  await Promise.all(names.map(async name => {
    const m = /^h-(\d+)\.sock$/.exec(name);
    if (!m) return;
    const p = join(paths.runtime, name);
    try { hosts.push({ ...await hostStatus(p), socket: p }); }
    catch (e) { if (['ECONNREFUSED', 'ENOENT'].includes(e.code) && !alive(+m[1])) await unlink(p).catch(() => {}); }
  }));
  return hosts;
}

export async function settledHosts(paths, found, { starting = h => !h.session, timeoutMs = 10000 } = {}) {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const hosts = await listHosts(paths);
    if (hosts.some(found) || !hosts.some(starting) || performance.now() > deadline) return hosts;
    await delay(100);
  }
}

export async function startHost(paths, { pi, args, cwd, cols = 120, rows = 40, env = process.env, waitForTerminal = false }) {
  if (!(await stat(cwd).catch(() => undefined))?.isDirectory()) throw fault('INVALID_CWD', `Working directory ${cwd} does not exist`);
  await prepareDirectory(paths.runtime);
  await prepareDirectory(paths.state);
  const log = await open(paths.hostLog, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  let child, failure;
  try {
    child = spawn(await nodeForLaunch(env), [HOST], {
      cwd, detached: true, stdio: ['ignore', log.fd, log.fd],
      env: { ...env, PI_AGENTS_HOST_CONFIG: JSON.stringify({ pi, args, cwd, cols, rows, waitForTerminal }) },
    });
    child.on('error', e => { failure = Object.assign(fault('HOST_START_FAILED', `Host launch failed: ${e.message}`), { cause: e }); });
    child.once('exit', code => { failure ??= fault('HOST_START_FAILED', `Host exited (${code}). See ${paths.hostLog}`); });
  } finally { await log.close(); }
  child.unref();
  const socket = paths.host(child.pid), deadline = performance.now() + 10000;
  for (;;) {
    if (failure) throw failure;
    try { await hostStatus(socket); return socket; }
    catch (e) { if (!['ENOENT', 'ECONNREFUSED', 'ECONNRESET'].includes(e.code)) throw e; }
    if (performance.now() > deadline) throw fault('HOST_START_FAILED', `Host did not start. See ${paths.hostLog}`);
    await delay(25);
  }
}

export function attach(socketPath, { isDetach, onAttach, drainInput = true, stdin = process.stdin, stdout = process.stdout }) {
  return new Promise((res, rej) => {
    const socket = net.connect(socketPath), size = () => ({ cols: stdout.columns, rows: stdout.rows });
    const onResize = () => socket.write(frame(FRAME.resize, size()));
    let pending = '', timer, result, connected = false, altScreen = false, altTail = '', attached = false;
    const flushKeys = text => {
      if (!text) return false;
      const keys = text.match(KEYS) ?? [], at = keys.findIndex(isDetach);
      if (at < 0) return socket.write(frame(FRAME.data, Buffer.from(text, 'latin1'))), false;
      if (at > 0) socket.write(frame(FRAME.data, Buffer.from(keys.slice(0, at).join(''), 'latin1')));
      socket.write(frame(FRAME.detached));
      return true;
    };
    const onInput = data => {
      clearTimeout(timer); timer = undefined;
      const text = pending + (typeof data === 'string' ? Buffer.from(data, 'utf8') : data).toString('latin1');
      pending = '';
      const tail = INCOMPLETE_KEY.exec(text), split = tail && tail[0].length <= 64 ? tail.index : text.length;
      if (flushKeys(text.slice(0, split))) return;
      if (split < text.length) {
        pending = text.slice(split);
        timer = setTimeout(() => { const p = pending; pending = ''; timer = undefined; flushKeys(p); }, 20);
      }
    };
    socket.on('connect', () => {
      connected = true; stdin.setRawMode(true); stdin.resume();
      stdin.on('data', onInput); stdout.on('resize', onResize);
      socket.write(frame(FRAME.attach, size()));
    });
    readFrames(socket, (type, body) => {
      if (type === FRAME.data) {
        const text = altTail + body.toString('latin1');
        for (const [, m] of text.matchAll(ALT_SCREEN)) altScreen = m === 'h';
        altTail = text.slice(-7);
        stdout.write(body);
        if (!attached) { attached = true; onAttach?.(); }
      } else if (type === FRAME.detached) result = { ...json(body) };
      else if (type === FRAME.exited) result = { reason: 'exited', ...json(body) };
    });
    socket.on('error', e => { if (!connected) rej(e); });
    socket.on('close', async () => {
      clearTimeout(timer); pending = ''; stdout.off('resize', onResize); stdin.off('data', onInput);
      if (connected) {
        if (result?.reason !== 'exited') stdout.write(RESET);
        if (drainInput) await drain(stdin, stdout);
        if (result?.reason !== 'exited') stdout.write(altScreen ? '\x1b[?1049l' : '\r\n');
        stdin.setRawMode(false); stdin.pause();
      }
      res(result ?? { reason: 'closed' });
    });
  });
}
