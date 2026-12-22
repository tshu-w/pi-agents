import { rmSync } from 'node:fs';
import net from 'node:net';
import { createRequire } from 'node:module';
import { FRAME, frame, json, readFrames } from '../src/host/frames.mjs';
import { prepareDirectory, statePaths } from '../src/roots/paths.mjs';
import { listenPrivate } from '../src/roots/transport.mjs';

process.title = 'pi-agents-host';
const require = createRequire(import.meta.url);
const pty = require('@lydell/node-pty');
const { Terminal } = require('@xterm/headless');
const { SerializeAddon } = require('@xterm/addon-serialize');

const config = JSON.parse(process.env.PI_AGENTS_HOST_CONFIG), paths = statePaths(), socketPath = paths.host(process.pid);
const MODE = /\x1b\[>\d*u|\x1b\[<\d*u|\x1b\[>4;\d*m|\x1b\[\?(?:2031|2004|1000|1002|1003|1006|1004|25)[hl]|\x1b\](?:0|2|7501);[^\x07\x1b]*(?:\x07|\x1b\\)/g;
const QUERY = /\x1b\[\?u|\x1b\[c|\x1b\]7501;\?[^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\](?:10|11|4;\d+);\?(?:\x07|\x1b\\)/g;
const SEQUENCE = /^(?:\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\))/;
const modes = new Map();
let queries = '', attachedOnce = false, partial = '', colorScheme = '1';
let session, terminal, control, child, exited = false, redrawTimer;

await prepareDirectory(paths.runtime);
rmSync(socketPath, { force: true });
const env = { ...process.env, PI_AGENTS_HOST: socketPath, PI_AGENTS_HOST_PID: String(process.pid) };
delete env.PI_AGENTS_HOST_CONFIG;
const mirror = new Terminal({ cols: config.cols, rows: config.rows, allowProposedApi: true, scrollback: 1000 });
const serializer = new SerializeAddon();
mirror.loadAddon(serializer);

function trackModes(data) {
  for (const [s] of data.matchAll(MODE)) {
    if (s.startsWith('\x1b[<')) modes.delete('keyboard');
    else if (s.startsWith('\x1b[>4;')) modes.set('modifyOtherKeys', s);
    else if (s.startsWith('\x1b[>')) modes.set('keyboard', s);
    else if (s.startsWith('\x1b[?')) modes.set(s.slice(0, -1), s);
    else if (s.startsWith('\x1b]7501;state=clear')) modes.delete('status');
    else if (s.startsWith('\x1b]7501;')) modes.set('status', s);
    else modes.set('title', s);
  }
}

function completed(data) {
  const text = partial + data, start = Math.max(text.lastIndexOf('\x1b['), text.lastIndexOf('\x1b]'));
  const end = start >= 0 && !SEQUENCE.test(text.slice(start)) ? start : text.endsWith('\x1b') ? text.length - 1 : text.length;
  partial = text.length - end > 4096 ? '' : text.slice(end);
  return text.slice(0, end);
}

const resizeChild = (cols, rows) => {
  if (!child || exited) return;
  try { child.resize(cols, rows); } catch (e) { if (!/\bEBADF\b/.test(e?.message ?? '')) throw e; }
};
const resize = ({ cols, rows }) => { clearTimeout(redrawTimer); mirror.resize(cols, rows); resizeChild(cols, rows); };

function start({ cols, rows }) {
  mirror.resize(cols, rows);
  child = pty.spawn(config.pi, config.args, { name: env.TERM || 'xterm-256color', cols, rows, cwd: config.cwd, env: { ...env, PI_AGENTS_HOST_ATTACHED: terminal ? '1' : '0' } });
  child.onData(data => {
    const text = completed(data);
    trackModes(text);
    if (!attachedOnce) for (const [q] of text.matchAll(QUERY)) queries += q;
    mirror.write(data);
    terminal?.socket.write(frame(FRAME.data, data));
  });
  child.onExit(({ exitCode }) => {
    exited = true; clearTimeout(redrawTimer);
    if (!attachedOnce && exitCode !== 0) {
      const b = mirror.buffer.active;
      console.error(`[pi-agents] Pi exited (${exitCode}) in ${config.cwd}:\n${Array.from({ length: b.length }, (_, i) => b.getLine(i).translateToString(true)).join('\n').trim()}`);
    }
    server.close();
    rmSync(socketPath, { force: true });
    setTimeout(() => { terminal?.socket.end(frame(FRAME.exited, { session, exitCode })); setTimeout(() => process.exit(0), 100).unref(); }, 100);
  });
}

function detach(reason) {
  const b = mirror.buffer.active;
  let below = '';
  if (b.type === 'normal') {
    const cur = b.baseY + b.cursorY;
    let last = b.length - 1;
    while (last > cur && !b.getLine(last).translateToString(true).trim()) last--;
    if (last > cur) below = `\x1b[${last - cur}B`;
  }
  terminal.socket.write(frame(FRAME.data, below));
  terminal.socket.end(frame(FRAME.detached, { reason, session }));
}

function setAttached(next) {
  if (terminal && next !== terminal) detach('takeover');
  terminal = next;
  control?.write(frame(FRAME.control, { type: 'attached', attached: Boolean(terminal) }));
}

function attach(socket, size) {
  const next = { socket, colorReply: false }, first = !attachedOnce;
  setAttached(next);
  attachedOnce = true;
  if (!child) return start(size);
  resize(size);
  socket.write(frame(FRAME.data, '\x1b[H\x1b[2J' + serializer.serialize() + [...modes.values()].join('') + (first ? queries : '') + partial));
  queries = '';
  if (modes.get('\x1b[?2031') === '\x1b[?2031h') {
    socket.write(frame(FRAME.data, '\x1b[?996n'));
    setTimeout(() => { if (terminal === next && !next.colorReply && !exited) child.write(`\x1b[?997;${colorScheme}n`); }, 300);
  }
  resizeChild(Math.max(size.cols - 1, 1), size.rows);
  redrawTimer = setTimeout(() => { if (terminal === next) resizeChild(mirror.cols, mirror.rows); }, 100);
}

const server = net.createServer(socket => {
  socket.on('error', () => {});
  readFrames(socket, (type, body) => {
    if (type === FRAME.status) socket.end(frame(FRAME.status, { pid: process.pid, cwd: config.cwd, session, attached: Boolean(terminal) }));
    else if (type === FRAME.attach) attach(socket, json(body));
    else if (type === FRAME.resize && terminal?.socket === socket) resize(json(body));
    else if (type === FRAME.detached && terminal?.socket === socket) { detach('detach'); setAttached(undefined); }
    else if (type === FRAME.data && terminal?.socket === socket) {
      const m = body.toString('latin1').match(/\x1b\[\?997;([12])n/);
      if (m) { terminal.colorReply = true; colorScheme = m[1]; }
      if (child && !exited) child.write(body);
    } else if (type === FRAME.control) {
      control = socket;
      const msg = json(body);
      if (msg.type === 'session') session = msg.session;
      else if (msg.type === 'detach' && terminal) { detach('detach'); setAttached(undefined); }
      socket.write(frame(FRAME.control, { type: 'attached', attached: Boolean(terminal) }));
    }
  });
  socket.on('close', () => {
    if (terminal?.socket === socket) setAttached(undefined);
    if (control === socket) control = undefined;
  });
});
await listenPrivate(server, socketPath);
if (!config.waitForTerminal) start(config);
else setTimeout(() => { if (!child) process.exit(0); }, 10000).unref();
process.on('SIGHUP', () => {});
process.on('SIGTERM', () => child ? child.kill('SIGTERM') : process.exit(0));
