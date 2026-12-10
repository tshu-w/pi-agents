import "./isolated.mjs";
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { chmod, mkdtemp, rm, mkdir, symlink, writeFile } from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { listen, request } from '../src/roots/transport.mjs';
import { sendViaDaemon } from '../src/daemon/client.mjs';
import { createRouter } from '../src/daemon/router.mjs';

const message = { id: 'idle-message', sender: { id: 'sender' }, recipient: 'recipient', body: 'hello' };

test('a caller that stops waiting does not cancel a wake shared with a longer caller', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let wakes = 0, wakeSignal, ready = false;
  const router = createRouter({
    deliverToSession: async input => {
      if (!ready) throw Object.assign(new Error('Offline'), { code: 'ENOENT' });
      return { accepted: true, messageId: input.id };
    },
    wake: async (_id, { signal }) => {
      wakes++;
      wakeSignal = signal;
      await new Promise(resolve => setTimeout(resolve, 50));
      signal.throwIfAborted();
      ready = true;
    },
  });
  const short = assert.rejects(router.accept(message, { timeoutMs: 20 }), { code: 'ETIMEDOUT', uncertainDelivery: false });
  const long = router.accept(message, { timeoutMs: 100 });
  while (!wakes) await new Promise(resolve => setImmediate(resolve));
  assert.equal(wakes, 1);
  t.mock.timers.tick(20);
  await short;
  assert.equal(wakeSignal.aborted, false);
  t.mock.timers.tick(30);
  assert.deepEqual(await long, { accepted: true, messageId: message.id });
  assert.equal(wakes, 1);
});

test('a wake may take longer than an acknowledgement, which is bounded on its own', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let woken = false, wakes = 0;
  const timeouts = [];
  const router = createRouter({
    deliverToSession: async (input, { timeoutMs }) => {
      timeouts.push(timeoutMs);
      if (!woken) throw Object.assign(new Error('Offline'), { code: 'ENOENT' });
      return { accepted: true, messageId: input.id };
    },
    wake: async () => {
      wakes++;
      await new Promise(resolve => setTimeout(resolve, 30000));
      woken = true;
    },
  });
  const receipt = router.accept(message);
  while (!wakes) await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(30000);
  assert.deepEqual(await receipt, { accepted: true, messageId: message.id });
  assert.deepEqual(timeouts, [10000, 10000]);
});

test('a request whose handler outlasts the read timeout keeps its connection', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const directory = await mkdtemp('/tmp/pa-idle-');
  const entered = Promise.withResolvers();
  const server = await listen(join(directory, 's'), {
    status: () => ({ ready: true }),
    accept: async input => {
      entered.resolve();
      await new Promise(resolve => setTimeout(resolve, 30000));
      return { accepted: true, messageId: input.id };
    },
  });
  t.after(async () => { await server.close(); await rm(directory, { recursive: true, force: true }); });
  const receipt = request(join(directory, 's'), { action: 'deliver', message }, { timeoutMs: 60000 });
  await entered.promise;
  t.mock.timers.tick(30000);
  assert.deepEqual(await receipt, { accepted: true, messageId: message.id });
});

test('idle close waits for connections, handlers and acknowledgements', async t => {
  const directory = await mkdtemp('/tmp/pa-idle-');
  const path = join(directory, 's');
  let finish;
  const entered = Promise.withResolvers();
  const server = await listen(path, {
    status: () => ({ ready: true }),
    accept: async () => {
      entered.resolve();
      await new Promise(resolve => { finish = resolve; });
      return { accepted: true, messageId: message.id };
    },
  });
  t.after(async () => { await server.close(); await rm(directory, { recursive: true, force: true }); });
  const socket = net.connect(path);
  await once(socket, 'connect');
  t.after(() => socket.destroy());
  await delay(25);
  assert.equal(server.closeIfIdle(10), undefined);
  socket.destroy();
  await once(socket, 'close');

  const receipt = request(path, { action: 'deliver', message });
  await entered.promise;
  await delay(25);
  assert.equal(server.closeIfIdle(10), undefined);
  finish();
  assert.deepEqual(await receipt, { accepted: true, messageId: message.id });
  assert.equal(server.closeIfIdle(10), undefined);
  await delay(25);
  await server.closeIfIdle(10);
  await assert.rejects(request(path, { action: 'status' }), { code: 'ENOENT' });
});

test('client retries a disconnected status but never replays uncertain delivery', async t => {
  const directory = await mkdtemp('/tmp/pa-idle-');
  const paths = { runtime: directory, daemon: join(directory, 's') };
  let calls = 0, statuses = 0;
  const server = net.createServer(socket => {
    socket.on('data', bytes => {
      const input = JSON.parse(bytes.toString());
      if (input.action === 'status') {
        if (++statuses === 1) { socket.destroy(); return; }
        socket.end(JSON.stringify({ ok: true, result: { ready: true } }) + '\n');
      } else {
        calls++;
        socket.end(JSON.stringify({ ok: false, error: {
          code: 'SERVER_CLOSED', message: 'Accepted but acknowledgement lost', uncertainDelivery: true,
        } }) + '\n');
      }
    });
  });
  server.listen(paths.daemon);
  await once(server, 'listening');
  await chmod(paths.daemon, 0o600);
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await rm(directory, { recursive: true, force: true }); });
  await assert.rejects(sendViaDaemon(paths, message, {}), { code: 'SERVER_CLOSED', uncertainDelivery: true });
  assert.equal(calls, 1);
});

test('the daemon starts Pi after its npm bin link is retargeted to a wrapper', async t => {
  const directory = await mkdtemp('/tmp/pa-launch-');
  t.after(() => rm(directory, { recursive: true, force: true }));
  const url = relative => new URL(relative, import.meta.url).href;
  const sessions = join(directory, 'sessions');
  const cli = join(directory, 'cli.mjs');
  const link = join(directory, 'pi');
  const wrapper = join(directory, 'wrapper');
  await mkdir(join(sessions, 'root'), { recursive: true });
  await writeFile(join(sessions, 'root', 'recipient.jsonl'), JSON.stringify({
    type: 'session', version: 3, id: 'recipient', cwd: directory, timestamp: new Date().toISOString(),
  }) + '\n');
  await writeFile(join(directory, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent' }));
  await writeFile(cli, `
    import { statePaths } from '${url('../src/roots/paths.mjs')}';
    import { listen } from '${url('../src/roots/transport.mjs')}';
    await listen(statePaths().session('recipient'), {
      status: () => ({ id: 'recipient', cwd: ${JSON.stringify(directory)}, ready: true }),
      accept: message => ({ accepted: true, messageId: message.id }),
    });
  `, { mode: 0o755 });
  await writeFile(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`, { mode: 0o755 });
  await symlink(cli, link);
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { symlink, unlink } from 'node:fs/promises';
    import { statePaths } from '${url('../src/roots/paths.mjs')}';
    import { request } from '${url('../src/roots/transport.mjs')}';
    import { listHosts } from '${url('../src/host/client.mjs')}';
    import { sendViaDaemon } from '${url('../src/daemon/client.mjs')}';
    import { piLaunch } from '${url('../src/pi.mjs')}';
    const paths = statePaths();
    const launch = { ...piLaunch(${JSON.stringify(cli)}, []), env: process.env };
    await unlink(${JSON.stringify(link)});
    await symlink(${JSON.stringify(wrapper)}, ${JSON.stringify(link)});
    try {
      const receipt = await sendViaDaemon(paths, ${JSON.stringify(message)}, { sessionDir: ${JSON.stringify(sessions)}, launch });
      assert.equal(receipt.accepted, true);
    } finally {
      for (const host of await listHosts(paths)) process.kill(host.pid, 'SIGTERM');
      try { process.kill((await request(paths.daemon, { action: 'status' })).pid, 'SIGTERM'); } catch {}
    }
  `], { env: { ...process.env, PATH: `${directory}:${process.env.PATH}`, PI_AGENTS_STATE_DIR: join(directory, 'state') } });
});

test('the daemon starts an offline recipient in a host, exits idle and restarts on demand', async t => {
  const directory = await mkdtemp('/tmp/pa-idle-');
  t.after(() => rm(directory, { recursive: true, force: true }));
  const url = relative => new URL(relative, import.meta.url).href;
  await mkdir(join(directory, 'sessions', 'root'), { recursive: true });
  await writeFile(join(directory, 'sessions', 'root', 'recipient.jsonl'), JSON.stringify({
    type: 'session', version: 3, id: 'recipient', cwd: directory, timestamp: new Date().toISOString(),
  }) + '\n');
  // Accelerate only the isolated subprocess clock, with no production option.
  await writeFile(join(directory, 'clock.mjs'), `
    const now = Date.now;
    Date.now = () => now() * 100;
    const interval = globalThis.setInterval;
    globalThis.setInterval = (fn, ms, ...args) => interval(fn, ms / 100, ...args);
  `);
  await writeFile(join(directory, 'recipient.mjs'), `
    import { statePaths } from '${url('../src/roots/paths.mjs')}';
    import { listen } from '${url('../src/roots/transport.mjs')}';
    const server = await listen(statePaths().session('recipient'), {
      status: () => ({ id: 'recipient', cwd: ${JSON.stringify(directory)}, ready: true }),
      accept: message => ({ accepted: true, messageId: message.id }),
    });
    const exit = async () => { await server.close(); process.exit(0); };
    process.once('SIGTERM', exit);
    setTimeout(exit, 800);
  `);
  await writeFile(join(directory, 'runner.mjs'), `
    import assert from 'node:assert/strict';
    import { existsSync } from 'node:fs';
    import { setTimeout as delay } from 'node:timers/promises';
    import { statePaths } from '${url('../src/roots/paths.mjs')}';
    import { listen, request } from '${url('../src/roots/transport.mjs')}';
    import { prepareDirectory } from '${url('../src/roots/paths.mjs')}';
    import { acquireLock } from '${url('../src/roots/locks.mjs')}';
    import { sendViaDaemon } from '${url('../src/daemon/client.mjs')}';
    const paths = statePaths();
    const options = {
      sessionDir: ${JSON.stringify(join(directory, 'sessions'))},
      launch: { command: process.execPath, args: [${JSON.stringify(join(directory, 'recipient.mjs'))}], env: process.env },
    };
    const message = ${JSON.stringify(message)};
    let pid;
    await prepareDirectory(paths.runtime);
    const lock = acquireLock({ stateDir: paths.locks, sessionId: 'daemon' });
    const retiring = await listen(paths.daemon, {
      status: () => ({ ready: true }),
      accept: () => {
        setTimeout(() => retiring.close(), 0);
        setTimeout(() => lock.release(), 200);
        throw Object.assign(new Error('Closing before invocation'), { code: 'SERVER_CLOSED', uncertainDelivery: false });
      },
    });
    try {
      assert.equal((await sendViaDaemon(paths, message, options)).accepted, true);
      pid = (await request(paths.daemon, { action: 'status' })).pid;
      // A status request would count as activity, so watch the socket file. Date.now runs fast
      // here, so the 5 s cap counts polls.
      for (let i = 0; i < 250 && existsSync(paths.daemon); i++) await delay(20);
      await assert.rejects(request(paths.daemon, { action: 'status' }), { code: 'ENOENT' });
      // The recipient exits on its own; the second message must find it offline and wake it again.
      for (let i = 0; i < 250 && existsSync(paths.session('recipient')); i++) await delay(20);
      assert.equal(existsSync(paths.session('recipient')), false);
      const first = pid;
      assert.equal((await sendViaDaemon(paths, { ...message, id: 'second' }, options)).accepted, true);
      pid = (await request(paths.daemon, { action: 'status' })).pid;
      assert.notEqual(pid, first);
    } finally {
      try { pid = (await request(paths.daemon, { action: 'status' })).pid; } catch {}
      if (pid) { try { process.kill(pid, 'SIGTERM'); } catch {} }
      await retiring.close();
      lock.release();
      await delay(100);
    }
  `);
  const child = spawn(process.execPath, [join(directory, 'runner.mjs')], {
    env: { ...process.env, PI_AGENTS_STATE_DIR: join(directory, 'state'), NODE_OPTIONS: `--import=${process.env.PI_TEST_NET_GATE} --import=${join(directory, 'clock.mjs')}` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, output);
});

test('the daemon waits for another Pi holding an offline recipient\'s Session instead of failing', async t => {
  const directory = await mkdtemp('/tmp/pa-idle-');
  t.after(() => rm(directory, { recursive: true, force: true }));
  const url = relative => new URL(relative, import.meta.url).href;
  const sessionFile = join(directory, 'sessions', 'root', 'recipient.jsonl');
  const started = join(directory, 'started');
  await mkdir(join(directory, 'sessions', 'root'), { recursive: true });
  await writeFile(sessionFile, JSON.stringify({
    type: 'session', version: 3, id: 'recipient', cwd: directory, timestamp: new Date().toISOString(),
  }) + '\n');
  const recipient = (marker = '') => `
    const server = await listen(statePaths().session('recipient'), {
      status: () => ({ id: 'recipient', cwd: ${JSON.stringify(directory)}, ready: true }),
      accept: message => { ${marker} return { accepted: true, messageId: message.id }; },
    });`;
  await writeFile(join(directory, 'recipient.mjs'), `
    import { writeFileSync } from 'node:fs';
    import { statePaths } from '${url('../src/roots/paths.mjs')}';
    import { listen } from '${url('../src/roots/transport.mjs')}';
    writeFileSync(${JSON.stringify(started)}, '');
    ${recipient()}
    process.once('SIGTERM', async () => { await server.close(); process.exit(0); });
  `);
  await writeFile(join(directory, 'runner.mjs'), `
    import assert from 'node:assert/strict';
    import { existsSync } from 'node:fs';
    import { statePaths } from '${url('../src/roots/paths.mjs')}';
    import { listen, request } from '${url('../src/roots/transport.mjs')}';
    import { reserve } from '${url('../src/roots/locks.mjs')}';
    import { sendViaDaemon } from '${url('../src/daemon/client.mjs')}';
    import { listHosts, startHost } from '${url('../src/host/client.mjs')}';
    const paths = statePaths();
    const options = {
      sessionDir: ${JSON.stringify(join(directory, 'sessions'))},
      launch: { command: process.execPath, args: [${JSON.stringify(join(directory, 'recipient.mjs'))}], env: process.env },
    };
    const message = ${JSON.stringify(message)};
    // This process stands in for another Pi that holds the Session.
    const lock = reserve(paths.locks, ${JSON.stringify(sessionFile)}, 'recipient');
    let accepted = 0, other;
    try {
      // A Pi still starting takes the message once ready; no second Pi starts.
      setTimeout(async () => { ${recipient('accepted++;')} other = server; }, 300);
      assert.equal((await sendViaDaemon(paths, message, options)).accepted, true);
      assert.equal(accepted, 1);
      assert.equal(existsSync(${JSON.stringify(started)}), false);
      // A Pi exiting releases the Session; then one starts for the message, despite a host in another cwd
      // that never reports a Session.
      await other.close();
      await startHost(paths, { pi: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], cwd: ${JSON.stringify(join(directory, 'sessions'))} });
      setTimeout(() => lock.release(), 300);
      assert.equal((await sendViaDaemon(paths, { ...message, id: 'second' }, options)).accepted, true);
      assert.equal(existsSync(${JSON.stringify(started)}), true);
    } finally {
      for (const host of await listHosts(paths)) process.kill(host.pid, 'SIGTERM');
      try { process.kill((await request(paths.daemon, { action: 'status' })).pid, 'SIGTERM'); } catch {}
      lock.release();
    }
  `);
  const child = spawn(process.execPath, [join(directory, 'runner.mjs')], {
    env: { ...process.env, PI_AGENTS_STATE_DIR: join(directory, 'state') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, output);
});

test('stream readLines rejects a complete line exceeding 1 MiB', async t => {
  const directory = await mkdtemp('/tmp/pa-limit-');
  const path = join(directory, 's');
  const received = [];
  const server = await listen(path, {
    status: () => ({ ready: true }),
    stream: (_role, stream) => {
      stream.onMessage(value => received.push(value));
      return new Promise(resolve => stream.signal.addEventListener('abort', resolve, { once: true }));
    },
  });
  t.after(async () => { await server.close(); await rm(directory, { recursive: true, force: true }); });
  const socket = net.connect(path);
  await once(socket, 'connect');
  socket.write(`${JSON.stringify({ action: 'stream', role: 'workbench' })}\n`);
  await once(socket, 'data');
  socket.write(`${JSON.stringify({ data: 'x'.repeat(1024 * 1024) })}\n`);
  await once(socket, 'close');
  assert.deepEqual(received, []);
});
