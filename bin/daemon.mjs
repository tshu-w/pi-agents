import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createRouter } from '../src/daemon/router.mjs';
import { createSessions } from '../src/daemon/sessions.mjs';
import { hostStatus, settledHosts, startHost } from '../src/host/client.mjs';
import { executableOnPath, nodeForLaunch, piLaunch } from '../src/pi.mjs';
import { findRoot } from '../src/roots/discovery.mjs';
import { acquireLock, isLocked, pruneLocks, reserve } from '../src/roots/locks.mjs';
import { fault, parseJsonlBranch, prepareDirectory, statePaths } from '../src/roots/paths.mjs';
import { listen, recoverSocket, request } from '../src/roots/transport.mjs';

const [sessionDir] = process.argv.slice(2);
if (!sessionDir) throw new Error('Daemon requires the session directory');
process.title = `pi-agents-daemon ${sessionDir}`;
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const execFileAsync = promisify(execFile);
const codeVersion = async () => existsSync(join(ROOT, '.git'))
  ? (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: ROOT })).stdout.trim()
  : JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8')).version;

const paths = statePaths();
await prepareDirectory(paths.runtime);
let lock;
try { lock = acquireLock({ stateDir: paths.locks, sessionId: 'daemon' }); }
catch (e) { if (e.code === 'SESSION_OCCUPIED') process.exit(0); throw e; }
pruneLocks(paths.locks);

const version = await codeVersion(), stop = new AbortController();
const sessions = await createSessions(paths, sessionDir), workbenches = new Set(), channels = new Map();
let waking = 0, delivering = 0, lastActivity = Date.now(), retiring = false, closing = false, publishing;

async function savedModel(file, signal) {
  const { branch } = parseJsonlBranch(await readFile(file, { encoding: 'utf8', signal }));
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i];
    if (e.type === 'model_change') return { provider: e.provider, modelId: e.modelId };
    if (e.type === 'message' && e.message?.role === 'assistant') return { provider: e.message.provider, modelId: e.message.model };
  }
}

async function accepting(root, signal) {
  try {
    const s = await request(paths.session(root.id), { action: 'status' }, { signal, timeoutMs: 1000 });
    if (s.id !== root.id || s.cwd !== root.cwd) throw new Error('The Agent could not be started.');
    if (s.availabilityError) throw fault('UNAVAILABLE', s.availabilityError);
    if (s.ready) return s;
  } catch (e) {
    signal.throwIfAborted();
    if (!['ENOENT', 'ECONNREFUSED', 'ETIMEDOUT'].includes(e.code)) throw e;
  }
}

const router = createRouter({
  deliverToSession: (message, options) => request(paths.session(message.recipient), { action: 'deliver', message }, options),
  async wake(id, { signal, launch }) {
    if (!launch) throw fault('OFFLINE', 'The recipient is offline.');
    waking++;
    try {
      const combined = AbortSignal.any([signal, stop.signal]);
      const root = await findRoot(sessionDir, id, { extraFiles: sessions.files(), signal: combined });
      if (!root) throw fault('UNKNOWN_AGENT', 'The recipient has no saved Session.');
      if (!isAbsolute(root.cwd)) throw fault('INVALID_CWD', `Its saved working directory "${root.cwd}" is not an absolute path.`);
      await settledHosts(paths, h => h.session?.id === id, { starting: h => !h.session && h.cwd === root.cwd, timeoutMs: 3000 });
      for (const deadline = performance.now() + 5000; ;) {
        try { reserve(paths.locks, root.sessionFile, id).release(); break; }
        catch (e) { if (e.code !== 'SESSION_OCCUPIED' || performance.now() > deadline) throw e; }
        if (await accepting(root, combined)) return;
        await delay(100, undefined, { signal: combined });
      }
      const model = await savedModel(root.sessionFile, combined);
      if (isAbsolute(launch.args[0] ?? '')) {
        if (!existsSync(launch.command) || !existsSync(launch.args[0])) launch = { ...launch, ...piLaunch(launch.args[0], launch.args.slice(1), launch.env) };
        // The sender's Node, when it is Node, may no longer start, as after an upgrade removed a library it links.
        if (isAbsolute(launch.args[0] ?? '')) { launch = { ...launch, command: await nodeForLaunch(launch.env, launch.command) }; combined.throwIfAborted(); }
      } else if (!existsSync(launch.command)) launch = { ...launch, command: executableOnPath('pi', launch.command, launch.env) };
      const args = [...launch.args, '--session', root.sessionFile, ...(model ? ['--model', `${model.provider}/${model.modelId}`] : [])];
      const socket = await startHost(paths, { pi: launch.command, args, cwd: root.cwd, env: launch.env });
      try {
        for (;;) {
          const s = await accepting(root, combined);
          if (s) {
            if (model && (s.model?.provider !== model.provider || s.model?.modelId !== model.modelId)) {
              throw fault('UNAVAILABLE', `its saved model ${model.provider}/${model.modelId} is unavailable`);
            }
            return;
          }
          try { await hostStatus(socket); }
          catch (e) {
            // Another host may have opened the Session meanwhile, as `pd --mode rpc` does once it switched to updated code.
            if (['ENOENT', 'ECONNREFUSED', 'ECONNRESET'].includes(e.code)) {
              if (!isLocked(paths.locks, root.sessionFile, id)) throw fault('HOST_START_FAILED', `Pi stopped before accepting messages. See ${paths.hostLog}`);
            } else if (e.code !== 'ETIMEDOUT') throw e;
          }
          await delay(50, undefined, { signal: combined });
        }
      } catch (e) {
        try { process.kill(Number(/h-(\d+)\.sock$/.exec(socket)[1]), 'SIGTERM'); } catch {}
        throw e;
      }
    } finally { waking--; lastActivity = Date.now(); }
  },
});

function changed() {
  if (publishing || !workbenches.size) return;
  publishing = delay(250).then(async () => {
    publishing = undefined;
    const list = await sessions.list();
    for (const wb of workbenches) wb.send({ type: 'sessions', sessions: list });
    if (list.some(r => r.status === 'unknown')) setTimeout(changed, 1000).unref();
  }).catch(e => console.error(`[pi-agents] Listing Sessions failed: ${e.message}`));
}

const str = v => typeof v === 'string' ? v : undefined;
function sessionState(v) {
  if (!v || typeof v !== 'object' || typeof v.id !== 'string' || !v.id) return;
  const t = v.turn && Number.isFinite(v.turn.at) ? {
    at: v.turn.at, failed: v.turn.failed === true,
    ...(['user', 'agent'].includes(v.turn.by) && { by: v.turn.by }),
    ...(typeof v.turn.replied === 'boolean' && { replied: v.turn.replied }),
  } : undefined;
  return {
    id: v.id, sessionFile: str(v.sessionFile), cwd: str(v.cwd), name: str(v.name), title: str(v.title),
    host: str(v.host), attached: v.attached === true, working: v.working === true, blocked: v.blocked === true,
    tool: str(v.tool), reply: str(v.reply), agents: Number.isSafeInteger(v.agents) ? v.agents : 0, ...(t && { turn: t }),
  };
}

await recoverSocket(paths.daemon);
const server = await listen(paths.daemon, {
  serialize: false,
  status: () => ({ ready: true, pid: process.pid, version }),
  async accept(message, options) {
    if (!existsSync(process.execPath)) retiring = true;
    if (retiring) throw fault('SERVER_CLOSED', 'Server is retiring; request was not invoked', { uncertainDelivery: false });
    delivering++;
    try { return await router.accept(message, options); } finally { delivering--; }
  },
  stream(input, channel) {
    lastActivity = Date.now();
    void codeVersion().then(c => { if (c !== version) retiring = true; }, () => {});
    if (input.role === 'workbench') {
      workbenches.add(channel);
      channel.onMessage(m => {
        if (typeof m?.id !== 'string') return;
        if (m.type === 'interrupt') channels.get(m.id)?.send({ type: 'interrupt', id: m.id });
        else if (['show', 'hide', 'see'].includes(m.type)) { sessions[m.type](m.id, m.at); changed(); }
      });
      channel.signal.addEventListener('abort', () => { workbenches.delete(channel); lastActivity = Date.now(); }, { once: true });
      void sessions.list().then(s => channel.send({ type: 'sessions', sessions: s }), e => console.error(`[pi-agents] Listing Sessions failed: ${e.message}`));
      return;
    }
    const reported = new Set();
    channel.onMessage(m => {
      if (m?.type === 'state') {
        const s = sessionState(m.state); if (!s) return;
        reported.add(s.id); channels.set(s.id, channel); sessions.update(s);
      } else if (m?.type === 'end' && typeof m.id === 'string' && reported.delete(m.id)) {
        if (channels.get(m.id) === channel) channels.delete(m.id);
        sessions.end(m.id);
      } else return;
      changed();
    });
    channel.signal.addEventListener('abort', () => {
      lastActivity = Date.now();
      if (closing) return;
      for (const id of reported) { if (channels.get(id) === channel) channels.delete(id); sessions.end(id, { abnormal: true }); }
      changed();
    }, { once: true });
  },
});

const idleTimer = setInterval(() => {
  if (!existsSync(process.execPath)) retiring = true;
  if (closing || waking || delivering) return;
  const closed = retiring ? server.closeIfDrained() : Date.now() - lastActivity >= 30000 ? server.closeIfIdle(30000) : undefined;
  if (closed) shutdown(closed);
}, 1000);

function shutdown(closed = server.close()) {
  if (closing) return;
  closing = true; clearInterval(idleTimer); stop.abort();
  void closed.finally(async () => { await sessions.saved(); lock.release(); process.exit(0); });
}
process.once('SIGTERM', () => shutdown());
process.once('SIGINT', () => shutdown());
