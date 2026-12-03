import { spawn } from 'node:child_process';
import { executableOnPath } from '../pi.mjs';
import { constants } from 'node:fs';
import { open, readdir, stat, unlink } from 'node:fs/promises';
import net from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { FRAME, frame, json, readFrames } from './frames.mjs';
import { prepareDirectory } from '../roots/paths.mjs';
import { canonicalPath } from '../roots/locks.mjs';

const HOST = fileURLToPath(new URL('../../bin/host.mjs', import.meta.url));
const START_TIMEOUT_MS = 10000;
const RESET = '\x1b[<u\x1b[>4;0m\x1b[?2004l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1004l\x1b[?2031l\x1b[?25h\x1b[0m\x1b]7501;state=clear\x1b\\\x1b]9;4;0\x07';
const ALT_SCREEN = /\x1b\[\?1049([hl])/g;
const KEYS = /\x1b\[[0-?]*[ -/]*[@-~]|\x1bO[\s\S]|\x1b?[\s\S]/g;
const INCOMPLETE_KEY = /(?:\x1b\[[0-?]*[ -/]*|\x1bO)$/;
const KEY_FLUSH_MS = 20;
// The terminal's reply to the device status query (`\x1b[5n`), which pi-tui does not send, unlike `\x1b[c`.
const STATUS_QUERY = '\x1b[5n';
const STATUS_OK = /\x1b\[0n/;
const DRAIN_TIMEOUT_MS = 1000;

/**
 * Reads and drops the input the terminal sent before it took the output written so far, such as the release of the
 * detach key in Pi's keyboard mode, so the shell does not get it. Over a slow link, such as SSH, it arrives late; the
 * terminal answers a query after it, or the wait ends after `DRAIN_TIMEOUT_MS`.
 */
export function drain(stdin, stdout) {
  return new Promise(resolve => {
    let input = '';
    const done = () => {
      clearTimeout(timer);
      stdin.off('data', onData);
      resolve();
    };
    const onData = data => {
      input += data.toString('latin1');
      if (STATUS_OK.test(input)) done();
      else input = input.slice(-64);
    };
    const timer = setTimeout(done, DRAIN_TIMEOUT_MS);
    stdin.on('data', onData);
    stdout.write(STATUS_QUERY);
  });
}

export function hostStatus(path) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(path);
    socket.setTimeout(1000, () => socket.destroy(Object.assign(new Error('Host status timed out'), { code: 'ETIMEDOUT' })));
    socket.on('error', reject);
    socket.on('close', () => reject(Object.assign(new Error('Host closed without a status'), { code: 'ECONNRESET' })));
    socket.on('connect', () => socket.write(frame(FRAME.status)));
    readFrames(socket, (type, body) => { if (type === FRAME.status) { resolve(json(body)); socket.destroy(); } });
  });
}

/** The file of the Session a host runs; Pi keeps a relative session directory relative, so it resolves against the host's cwd. */
export function hostSessionFile(host) {
  return host.session?.file && resolve(host.cwd, host.session.file);
}

export function holdsFile(host, file) {
  const held = hostSessionFile(host);
  return Boolean(held) && canonicalPath(held) === canonicalPath(file);
}

export function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

export async function listHosts(paths) {
  let names;
  try { names = await readdir(paths.runtime); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const hosts = [];
  await Promise.all(names.map(async name => {
    const match = /^h-(\d+)\.sock$/.exec(name);
    if (!match) return;
    const path = join(paths.runtime, name);
    try { hosts.push({ ...await hostStatus(path), socket: path }); }
    catch (error) {
      if (['ECONNREFUSED', 'ENOENT'].includes(error.code) && !alive(Number(match[1]))) await unlink(path).catch(() => {});
    }
  }));
  return hosts;
}

export async function settledHosts(paths, found, { starting = host => !host.session, timeoutMs = START_TIMEOUT_MS } = {}) {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const hosts = await listHosts(paths);
    if (hosts.some(found) || !hosts.some(starting) || performance.now() > deadline) return hosts;
    await delay(100);
  }
}

export async function startHost(paths, { pi, args, cwd, cols = 120, rows = 40, env = process.env, waitForTerminal = false }) {
  if (!(await stat(cwd).catch(() => undefined))?.isDirectory()) {
    throw Object.assign(new Error(`Working directory ${cwd} does not exist`), { code: 'INVALID_CWD' });
  }
  await prepareDirectory(paths.runtime);
  await prepareDirectory(paths.state);
  const logPath = paths.hostLog;
  const log = await open(logPath, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  let child, failure;
  try {
    child = spawn(executableOnPath('node', process.execPath), [HOST], {
      cwd, detached: true, stdio: ['ignore', log.fd, log.fd],
      env: { ...env, PI_AGENTS_HOST_CONFIG: JSON.stringify({ pi, args, cwd, cols, rows, waitForTerminal }) },
    });
    child.on('error', error => {
      failure = Object.assign(new Error(`Host launch failed: ${error.message}`, { cause: error }), { code: 'HOST_START_FAILED' });
    });
    child.once('exit', code => {
      failure ??= Object.assign(new Error(`Host exited (${code}). See ${logPath}`), { code: 'HOST_START_FAILED' });
    });
  } finally { await log.close(); }
  child.unref();
  const socket = paths.host(child.pid);
  const deadline = performance.now() + START_TIMEOUT_MS;
  for (;;) {
    if (failure) throw failure;
    try { await hostStatus(socket); return socket; }
    catch (error) { if (!['ENOENT', 'ECONNREFUSED', 'ECONNRESET'].includes(error.code)) throw error; }
    if (performance.now() > deadline) throw Object.assign(new Error(`Host did not start. See ${logPath}`), { code: 'HOST_START_FAILED' });
    await delay(25);
  }
}

export function attach(socketPath, { isDetach, onAttach, drainInput = true, stdin = process.stdin, stdout = process.stdout }) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    const size = () => ({ cols: stdout.columns, rows: stdout.rows });
    const onResize = () => socket.write(frame(FRAME.resize, size()));
    let inputPending = '', inputTimer;
    const flushKeys = text => {
      if (!text) return false;
      const keys = text.match(KEYS) ?? [];
      const at = keys.findIndex(isDetach);
      if (at < 0) {
        socket.write(frame(FRAME.data, Buffer.from(text, 'latin1')));
        return false;
      }
      if (at > 0) socket.write(frame(FRAME.data, Buffer.from(keys.slice(0, at).join(''), 'latin1')));
      socket.write(frame(FRAME.detached));
      return true;
    };
    const onInput = data => {
      clearTimeout(inputTimer);
      inputTimer = undefined;
      const text = inputPending + (typeof data === 'string' ? Buffer.from(data, 'utf8') : data).toString('latin1');
      inputPending = '';
      const tail = INCOMPLETE_KEY.exec(text);
      const split = tail && tail[0].length <= 64 ? tail.index : text.length;
      if (flushKeys(text.slice(0, split))) return;
      if (split < text.length) {
        inputPending = text.slice(split);
        inputTimer = setTimeout(() => {
          const pending = inputPending;
          inputPending = '';
          inputTimer = undefined;
          flushKeys(pending);
        }, KEY_FLUSH_MS);
      }
    };
    let result, connected = false, altScreen = false, altTail = '', attached = false;
    async function finish() {
      clearTimeout(inputTimer);
      inputPending = '';
      stdout.off('resize', onResize);
      stdin.off('data', onInput);
      if (connected) {
        // An exiting Pi restores the terminal itself.
        // Leaving the alternate screen returns the cursor to the line below the command; otherwise it ends a line.
        // Terminals keep a keyboard mode stack per screen, so the reset comes before leaving it.
        // The drain comes before leaving, so the screen changes once, when it ends.
        if (result?.reason !== 'exited') stdout.write(RESET);
        if (drainInput) await drain(stdin, stdout);
        if (result?.reason !== 'exited') stdout.write(altScreen ? '\x1b[?1049l' : '\r\n');
        stdin.setRawMode(false);
        stdin.pause();
      }
      resolve(result ?? { reason: 'closed' });
    }
    socket.on('connect', () => {
      connected = true;
      stdin.setRawMode(true);
      stdin.resume();
      stdin.on('data', onInput);
      stdout.on('resize', onResize);
      socket.write(frame(FRAME.attach, size()));
    });
    readFrames(socket, (type, body) => {
      if (type === FRAME.data) {
        const text = altTail + body.toString('latin1');
        for (const [, mode] of text.matchAll(ALT_SCREEN)) altScreen = mode === 'h';
        altTail = text.slice(-7);
        stdout.write(body);
        if (!attached) {
          attached = true;
          onAttach?.();
        }
      }
      else if (type === FRAME.detached) result = { ...json(body) };
      else if (type === FRAME.exited) result = { reason: 'exited', ...json(body) };
    });
    socket.on('error', error => { if (!connected) reject(error); });
    socket.on('close', finish);
  });
}
