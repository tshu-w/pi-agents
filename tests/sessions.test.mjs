import "./isolated.mjs";
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { statePaths } from '../src/roots/paths.mjs';
import { createSessions } from '../src/daemon/sessions.mjs';
import { ensureDaemon } from '../src/daemon/client.mjs';
import { alive } from '../src/host/client.mjs';
import { openStream } from '../src/roots/transport.mjs';

test('a turn that ends while no terminal is attached needs attention until one attaches, across daemon restarts', async t => {
  const base = await mkdtemp('/tmp/pa-seen-');
  t.after(() => rm(base, { recursive: true, force: true }));
  const paths = statePaths({ PI_AGENTS_STATE_DIR: base });
  const sessionDir = join(base, 'sessions');
  await mkdir(join(sessionDir, 'project'), { recursive: true });
  const session = id => JSON.stringify({ type: 'session', version: 3, id, cwd: base, timestamp: new Date().toISOString() }) + '\n';
  for (const id of ['a', 'b', 'c']) await writeFile(join(sessionDir, 'project', `${id}.jsonl`), session(id));
  // A Session opened from outside the session directory, as with `pi --session <path>`.
  const outside = join(base, 'd.jsonl');
  await writeFile(outside, session('d'));
  let sessions = await createSessions(paths, sessionDir);
  const attention = async () => Object.fromEntries((await sessions.list()).map(row => [row.id, row.attention]));
  // Sessions from before the daemon are not listed.
  assert.deepEqual(await attention(), {});

  sessions.update({ id: 'a', attached: true, turn: { at: 1, failed: false } });
  sessions.update({ id: 'b', attached: false, turn: { at: 1, failed: true } });
  sessions.update({ id: 'c', attached: false, turn: { at: 1, failed: false } });
  sessions.end('c');
  sessions.update({ id: 'd', sessionFile: outside, attached: false, turn: { at: 1, failed: false } });
  sessions.end('d');
  assert.deepEqual(await attention(), { a: undefined, b: 'failed', c: 'done', d: 'done' });

  await sessions.saved();
  sessions = await createSessions(paths, sessionDir);
  sessions.update({ id: 'b', attached: true });
  // A Session that stops without saying so has failed.
  sessions.update({ id: 'a', attached: false });
  sessions.end('a', { abnormal: true });
  assert.deepEqual(await attention(), { a: 'failed', b: undefined, c: 'done', d: 'done' });
  // Removing a Session from the list also clears its unseen turn.
  sessions.hide('c');
  assert.deepEqual(await attention(), { a: 'failed', b: undefined, d: 'done' });
  // A previewed Session's turn is seen, but not a later one the preview has not shown.
  sessions.update({ id: 'd', sessionFile: outside, attached: false, turn: { at: 2, failed: false } });
  sessions.end('d');
  sessions.see('d', 1);
  sessions.see('d', null);
  assert.deepEqual(await attention(), { a: 'failed', b: undefined, d: 'done' });
  sessions.see('d', 2);
  assert.deepEqual(await attention(), { a: 'failed', b: undefined, d: undefined });
  // A turn the daemon does not know yet is not seen ahead of time.
  sessions.see('d', 4);
  sessions.update({ id: 'd', sessionFile: outside, attached: false, turn: { at: 3, failed: false } });
  sessions.end('d');
  assert.deepEqual(await attention(), { a: 'failed', b: undefined, d: 'done' });
  // A workbench from before `at` sees the latest turn.
  sessions.see('d');
  assert.deepEqual(await attention(), { a: 'failed', b: undefined, d: undefined });
  await sessions.saved();
});

test('main Agents are always listed and named; another Agent\'s turn needs attention only if it failed or did not reply', async t => {
  const base = await mkdtemp('/tmp/pa-main-');
  t.after(() => rm(base, { recursive: true, force: true }));
  const paths = statePaths({ PI_AGENTS_STATE_DIR: base });
  const sessionDir = join(base, 'sessions');
  await mkdir(join(sessionDir, 'project'), { recursive: true });
  const file = id => join(sessionDir, 'project', `${id}.jsonl`);
  for (const id of ['a', 'b', 'c', 'd', 'e']) await writeFile(file(id), JSON.stringify({ type: 'session', version: 3, id, cwd: base, timestamp: new Date().toISOString() }) + '\n');
  const sessions = await createSessions(paths, sessionDir);
  const rows = async () => Object.fromEntries((await sessions.list()).map(row => [row.id, [row.main, row.attention]]));

  await writeFile(paths.mainSession, JSON.stringify({ main: file('a') }));
  assert.deepEqual(await rows(), { a: ['main', undefined] });
  // After `/new`, the entry names the new Session, and the previous one is an ordinary Session.
  await writeFile(paths.mainSession, JSON.stringify({ main: file('b') }));
  assert.deepEqual(await rows(), { b: ['main', undefined] });

  sessions.update({ id: 'c', attached: false, turn: { at: 1, failed: false, by: 'agent', replied: true } });
  sessions.update({ id: 'd', attached: false, turn: { at: 1, failed: false, by: 'agent', replied: false } });
  sessions.update({ id: 'e', attached: false, turn: { at: 1, failed: true, by: 'agent', replied: true } });
  assert.deepEqual(await rows(), { b: ['main', undefined], c: [undefined, undefined], d: [undefined, 'done'], e: [undefined, 'failed'] });
  await sessions.saved();
});

test('the daemon keeps another Agent\'s answered turn out of Needs attention', async t => {
  const base = await mkdtemp('/tmp/pa-quiet-');
  const previous = process.env.PI_AGENTS_STATE_DIR;
  process.env.PI_AGENTS_STATE_DIR = base;
  const paths = statePaths();
  const { pid } = await ensureDaemon(paths, { sessionDir: join(base, 'sessions') });
  const streams = [];
  t.after(async () => {
    for (const stream of streams) stream.close();
    process.kill(pid, 'SIGTERM');
    while (alive(pid)) await delay(20);
    if (previous === undefined) delete process.env.PI_AGENTS_STATE_DIR;
    else process.env.PI_AGENTS_STATE_DIR = previous;
    await rm(base, { recursive: true, force: true });
  });
  const listed = Promise.withResolvers();
  streams.push(await openStream(paths.daemon, { action: 'stream', role: 'workbench' }, {
    onMessage: message => { if (message.sessions?.length === 2) listed.resolve(message.sessions); },
  }));
  const session = await openStream(paths.daemon, { action: 'stream', role: 'session' }, {});
  streams.push(session);
  const turn = replied => ({ at: 1, failed: false, by: 'agent', replied });
  session.send({ type: 'state', state: { id: 'answered', cwd: base, attached: false, turn: turn(true) } });
  session.send({ type: 'state', state: { id: 'unanswered', cwd: base, attached: false, turn: turn(false) } });
  const rows = Object.fromEntries((await listed.promise).map(row => [row.id, row.attention]));
  assert.deepEqual(rows, { answered: undefined, unanswered: 'done' });
});
