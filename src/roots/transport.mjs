import net from 'node:net';
import { chmodSync, linkSync, lstatSync, mkdirSync, rmSync, unlinkSync } from 'node:fs';
import { lstat, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fault } from './paths.mjs';

const MAX_BYTES = 1024 * 1024, RPC_MAX_BYTES = 256 * 1024 * 1024, TIMEOUT_MS = 10000;
const utf8 = new TextDecoder('utf-8', { fatal: true });
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isText = v => typeof v === 'string' && v.trim().length > 0;
const streamLimit = role => role === 'rpc' || role === 'print' ? RPC_MAX_BYTES : MAX_BYTES;

function checkPath(p) {
  if (Buffer.byteLength(p, 'utf8') > 103) throw fault('SOCKET_PATH_TOO_LONG', `Unix socket paths must fit within 103 UTF-8 bytes; use a shorter PI_AGENTS_STATE_DIR: ${p}`);
}
function safeDir(p, create = false) {
  if (create) try { mkdirSync(p, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  const info = lstatSync(p);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o022)) throw fault('UNSAFE_PATH', 'Socket parent must be owned by the current user and not group/world writable');
  return info;
}
function privateSocket(p) {
  safeDir(dirname(p));
  const info = lstatSync(p);
  if (!info.isSocket() || info.uid !== process.getuid()) throw fault('UNSAFE_PATH', 'Socket must be owned by the current user');
  if ((info.mode & 0o777) !== 0o600) throw fault('SOCKET_MODE', 'Socket must have mode 0600');
}

function validate(v) {
  if (!isObj(v)) throw fault('INVALID_REQUEST', 'Expected a request object');
  if (v.action === 'status') return { action: 'status' };
  if (v.action === 'stream') {
    if (!['session', 'workbench', 'rpc', 'print'].includes(v.role)) throw fault('INVALID_REQUEST', 'stream role must be session, workbench, rpc or print');
    return { action: 'stream', role: v.role, ...(v.resend === true && { resend: true }) };
  }
  const m = v.message, l = v.launch;
  if (v.action !== 'deliver' || !isObj(m) || !isText(m.id)
    || (m.user !== true && (!isObj(m.sender) || !isText(m.sender.id) || (m.sender.name !== undefined && !isText(m.sender.name))))
    || !isText(m.recipient) || !isText(m.body)) {
    throw fault('INVALID_REQUEST', 'Expected status or deliver with nonempty message id, sender or user, recipient and body');
  }
  if (m.deliverAs !== undefined && !['followUp', 'steer', 'write'].includes(m.deliverAs)) throw fault('INVALID_REQUEST', 'deliverAs must be followUp, steer or write');
  if (l !== undefined && (!isObj(l) || !isText(l.command) || !Array.isArray(l.args) || !l.args.every(a => typeof a === 'string') || !isObj(l.env) || !Object.values(l.env).every(e => typeof e === 'string'))) {
    throw fault('INVALID_REQUEST', 'launch must have a command, string args and a string env');
  }
  return {
    action: 'deliver',
    message: {
      id: m.id, ...(m.user === true ? { user: true } : { sender: { id: m.sender.id, ...(m.sender.name !== undefined && { name: m.sender.name }) } }),
      recipient: m.recipient, body: m.body, ...(m.deliverAs !== undefined && { deliverAs: m.deliverAs }),
    },
    ...(l !== undefined && { launch: { command: l.command, args: [...l.args], env: { ...l.env } } }),
  };
}

function encode(v, limit = MAX_BYTES) {
  const bytes = Buffer.from(`${JSON.stringify(v)}\n`);
  if (bytes.length > limit) throw fault('FRAME_TOO_LARGE', `JSONL frame exceeds ${limit / 1024 / 1024} MiB`);
  return bytes;
}

function readJsonLines(socket, { limit = MAX_BYTES, single = false, onLine, onError }) {
  let pending = [], size = 0, done = false;
  const fail = err => { if (!done) { done = true; pending = []; onError(err); } };
  socket.on('data', chunk => {
    if (done) return;
    if (single) {
      if ((size += chunk.length) > limit) return fail(fault('FRAME_TOO_LARGE', 'JSONL frame exceeds 1 MiB'));
      pending.push(chunk);
      const nl = chunk.indexOf(10);
      if (nl < 0) return;
      if (nl !== chunk.length - 1) return fail(fault('INVALID_FRAME', 'Expected one JSONL frame'));
      done = true;
      const buf = pending.length === 1 ? pending[0] : Buffer.concat(pending); pending = [];
      try { onLine(JSON.parse(utf8.decode(buf))); } catch { onError(fault('INVALID_FRAME', 'Invalid JSONL frame')); }
      return;
    }
    let start = 0;
    for (let nl; !done && (nl = chunk.indexOf(10, start)) >= 0; start = nl + 1) {
      if (size + (nl - start) + 1 > limit) return fail(fault('FRAME_TOO_LARGE', 'Line exceeds limit'));
      const line = pending.length ? Buffer.concat([...pending, chunk.subarray(start, nl)]).toString('utf8') : chunk.toString('utf8', start, nl);
      pending = []; size = 0;
      let val; try { val = JSON.parse(line); } catch { return fail(fault('INVALID_FRAME', 'Invalid JSONL frame')); }
      onLine(val);
    }
    if (start < chunk.length) { pending.push(chunk.subarray(start)); size += chunk.length - start; }
    if (size > limit) fail(fault('FRAME_TOO_LARGE', 'Line exceeds limit'));
  });
  // A peer that ends before a whole answer, as one killed while it exits, closed the connection; a bad frame is reported as one.
  if (single) socket.on('end', () => fail(fault('CONNECTION_CLOSED', 'Connection ended before a complete JSONL frame')));
}

const errorFrame = e => encode({ ok: false, error: { code: typeof e?.code === 'string' ? e.code : 'HANDLER_ERROR', message: typeof e?.message === 'string' ? e.message.slice(0, 4096) : 'Handler failed', ...(typeof e?.uncertainDelivery === 'boolean' && { uncertainDelivery: e.uncertainDelivery }) } });

let binds = 0;
export async function listenPrivate(server, socketPath) {
  const bound = join(dirname(socketPath), `.${process.pid.toString(36)}-${++binds}`);
  checkPath(bound); rmSync(bound, { force: true });
  let linked = false;
  try {
    await new Promise((res, rej) => { server.once('error', rej); server.listen(bound, () => { server.removeListener('error', rej); res(); }); });
    chmodSync(bound, 0o600); linkSync(bound, socketPath); linked = true; unlinkSync(bound);
  } catch (e) { if (linked) rmSync(socketPath, { force: true }); await new Promise(res => server.close(res)); throw e; }
}

export async function recoverSocket(path) {
  let before;
  try { before = await lstat(path); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
  if (!before.isSocket() || before.uid !== process.getuid()) throw new Error(`Refusing to replace a non-owned socket: ${path}`);
  try { await request(path, { action: 'status' }, { timeoutMs: 1000 }); throw new Error(`Another runtime is responding at ${path}`); }
  catch (e) { if (e.code !== 'ECONNREFUSED') throw e; }
  const after = await lstat(path);
  if (after.dev !== before.dev || after.ino !== before.ino) throw new Error(`Socket changed during recovery: ${path}`);
  await unlink(path);
}

/** @param {string} socketPath @param {{ status: Function, accept: Function, stream?: Function, serialize?: boolean }} handlers */
export async function listen(socketPath, { status, accept, stream, serialize = true }) {
  socketPath = resolve(socketPath); checkPath(socketPath);
  if (safeDir(dirname(socketPath), true).mode & 0o077) throw fault('UNSAFE_PATH', 'Socket parent must be private to the current user');
  try { lstatSync(socketPath); throw fault('EADDRINUSE', 'Socket path already exists'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const clients = new Map(), streams = new Set(), queued = new Map(), asked = new WeakSet();
  const closedError = fault('SERVER_CLOSED', 'Server is closing; request was not invoked', { uncertainDelivery: false });
  let queue = Promise.resolve(), pending = 0, closing, lastActivity = Date.now();

  const server = net.createServer({ allowHalfOpen: true }, socket => {
    const controller = new AbortController(), { signal } = controller;
    clients.set(socket, controller); lastActivity = Date.now();
    const disconnect = () => { controller.abort(); queued.get(socket)?.(signal.reason); queued.delete(socket); };
    const timer = setTimeout(() => { disconnect(); socket.destroy(); }, TIMEOUT_MS);
    const respond = (err, result) => {
      if (socket.destroyed || socket.writableEnded) return;
      let bytes; try { bytes = err ? errorFrame(err) : encode({ ok: true, result }); } catch (f) { bytes = errorFrame(f); }
      socket.end(bytes);
    };
    socket.on('error', () => { disconnect(); socket.destroy(); });
    socket.on('close', () => { disconnect(); clearTimeout(timer); clients.delete(socket); streams.delete(socket); lastActivity = Date.now(); });
    readJsonLines(socket, {
      single: true,
      onError: err => { clearTimeout(timer); respond(err); },
      onLine: value => {
        clearTimeout(timer);
        if (closing) return;
        asked.add(socket);
        let input; try { input = validate(value); } catch (f) { return respond(f); }
        if (input.action === 'stream') {
          if (!stream) return respond(fault('INVALID_REQUEST', 'Streams are not supported here'));
          const limit = streamLimit(input.role), listeners = [], early = [];
          readJsonLines(socket, { limit, onLine: v => { for (const fn of listeners) fn(v); }, onError: () => socket.destroy() });
          const send = v => { if (!socket.destroyed && !socket.writableEnded) socket.write(encode(v, limit)); };
          const opened = { signal, send: v => early.push(v), onMessage: fn => listeners.push(fn), close: () => socket.destroy() };
          let result; try { result = stream(input, opened); } catch (f) { return respond(f); }
          streams.add(socket); socket.write(encode({ ok: true, result: { pid: process.pid, ...result } }));
          opened.send = send; for (const v of early) send(v); return;
        }
        if (pending >= 64) return respond(fault('SERVER_BUSY', 'Request queue is full'));
        pending++;
        const serialized = serialize && input.action !== 'status';
        new Promise((res, rej) => {
          queued.set(socket, rej);
          const inv = (serialized ? queue : Promise.resolve()).then(async () => {
            queued.delete(socket); if (closing) throw closedError; signal.throwIfAborted();
            return input.action === 'status' ? status({ signal }) : accept(input.message, { signal, ...(input.launch && { launch: input.launch }) });
          });
          if (serialized) queue = inv.catch(() => {});
          inv.then(res, rej).finally(() => { pending--; lastActivity = Date.now(); });
        }).then(r => respond(null, r), respond);
      },
    });
    socket.on('end', () => { disconnect(); socket.destroySoon(); });
  });
  server.maxConnections = 1024;
  await listenPrivate(server, socketPath);
  return {
    closeIfDrained() { if (!pending && ![...clients.keys()].some(s => !streams.has(s))) return this.close(); },
    closeIfIdle(idleMs) { if (!clients.size && !pending && Date.now() - lastActivity >= idleMs) return this.close(); },
    close() {
      return closing ??= Promise.resolve().then(() => new Promise((res, rej) => {
        for (const [s, reject] of queued) { reject(closedError); if (!s.destroyed && !s.writableEnded) s.end(errorFrame(closedError)); s.destroySoon(); }
        // A request not read yet was not invoked either.
        for (const [s, c] of clients) {
          c.abort();
          if (queued.has(s)) continue;
          // A stream gets what was sent to it first, for a while.
          if (streams.has(s)) { s.destroySoon(); setTimeout(() => s.destroy(), 1000).unref(); }
          else if (asked.has(s)) s.destroy(); else { s.end(errorFrame(closedError)); s.destroySoon(); }
        }
        queued.clear(); rmSync(socketPath, { force: true }); server.close(e => e ? rej(e) : res());
      }));
    },
  };
}

/** @param {string} socketPath @param {object} input @param {{ signal?: AbortSignal, timeoutMs?: number }} [options] @returns {Promise<any>} */
export async function request(socketPath, input, { signal, timeoutMs = TIMEOUT_MS } = {}) {
  const bytes = encode(input), isDeliver = input.action === 'deliver';
  const interrupted = (code, msg) => fault(code, msg + (isDeliver ? '; delivery is uncertain: the recipient may have received it' : ''), { uncertainDelivery: isDeliver });
  if (signal?.aborted) throw interrupted('ABORT_ERR', 'Request cancelled');
  socketPath = resolve(socketPath); checkPath(socketPath); privateSocket(socketPath);
  return new Promise((res, rej) => {
    const socket = net.connect(socketPath);
    let settled = false, sent = false;
    const finish = (err, val, remote = false) => {
      if (settled) return;
      settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort); socket.destroy();
      if (err) { if (!remote && sent && isDeliver) err.uncertainDelivery = true; rej(err); } else res(val);
    };
    const abort = () => finish(interrupted('ABORT_ERR', 'Request cancelled'));
    const timer = setTimeout(() => finish(interrupted('ETIMEDOUT', 'Acknowledgement timed out')), timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    socket.on('error', finish);
    socket.on('close', () => finish(fault('CONNECTION_CLOSED', 'Connection closed before acknowledgement')));
    socket.on('connect', () => { sent = true; socket.write(bytes); });
    readJsonLines(socket, {
      single: true, onError: finish,
      onLine: r => {
        if (isObj(r) && r.ok === true && Object.hasOwn(r, 'result')) return finish(null, r.result);
        if (isObj(r) && r.ok === false && isObj(r.error) && isText(r.error.code) && typeof r.error.message === 'string') {
          return finish(fault(r.error.code, r.error.message, { remote: true, ...(typeof r.error.uncertainDelivery === 'boolean' && { uncertainDelivery: r.error.uncertainDelivery }) }), undefined, true);
        }
        finish(fault('INVALID_RESPONSE', 'Invalid response'));
      },
    });
  });
}

export function openStream(socketPath, input, { onMessage, onClose }) {
  socketPath = resolve(socketPath); checkPath(socketPath); privateSocket(socketPath);
  return new Promise((res, rej) => {
    const socket = net.connect(socketPath), limit = streamLimit(input.role);
    let opened = false;
    const timer = setTimeout(() => socket.destroy(fault('ETIMEDOUT', 'Stream was not accepted')), TIMEOUT_MS);
    socket.on('error', e => { if (!opened) rej(e); });
    socket.on('close', () => { clearTimeout(timer); opened ? onClose?.() : rej(fault('CONNECTION_CLOSED', 'Connection closed before the stream opened')); });
    socket.on('connect', () => socket.write(encode(input)));
    readJsonLines(socket, {
      limit, onError: () => socket.destroy(),
      onLine: r => {
        if (opened) return onMessage(r);
        clearTimeout(timer);
        if (!isObj(r) || r.ok !== true) { socket.destroy(); return rej(fault(r?.error?.code ?? 'INVALID_RESPONSE', r?.error?.message ?? 'Stream was refused')); }
        opened = true;
        res({
          result: r.result, close: () => socket.destroy(), unref: () => socket.unref(),
          send: m => { if (!socket.destroyed && !socket.writableEnded) socket.write(encode(m, limit)); },
          end: ms => new Promise(done => { if (socket.closed) return done(); const t = setTimeout(() => socket.destroy(), ms); socket.once('close', () => { clearTimeout(t); done(); }); socket.end(); }),
        });
      },
    });
  });
}
