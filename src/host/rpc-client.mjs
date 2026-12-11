import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { piPackage } from '../pi.mjs';
import { fault, PROGRAM_MESSAGE, runOutput } from '../roots/paths.mjs';
import { readSessionHeader, readSessionId } from '../roots/guard.mjs';
import { isLocked, lockKeys, SessionOccupiedError } from '../roots/locks.mjs';
import { openStream, request } from '../roots/transport.mjs';
import { alive, holdsFile, hostStatus, settledHosts, startHost } from './client.mjs';

const TIMEOUT_MS = 30000;
const READS = new Set(['get_state', 'get_entries', 'get_messages', 'get_tree', 'get_commands', 'get_available_models',
  'get_available_thinking_levels', 'get_session_stats', 'get_fork_messages', 'get_last_assistant_text']);
const SESSION_OPTIONS = new Set(['--session', '--session-id', '--fork', '--name', '-n', '-c', '--continue', '-r', '--resume']);
const stopped = paths => fault('HOST_STOPPED', `Pi stopped before the Session was ready. See ${paths.hostLog}`);
const write = v => process.stdout.write(`${JSON.stringify(v)}\n`);

async function connect(paths, id, handlers, live, role = 'rpc') {
  const socket = paths.session(id), deadline = performance.now() + TIMEOUT_MS;
  for (;;) {
    try {
      const status = await request(socket, { action: 'status' });
      if (status.ready) {
        if (status.availabilityError) throw new Error(`The Session cannot run unattended: ${status.availabilityError}. Open it in Pi first.`);
        return { status, stream: await openStream(socket, { action: 'stream', role }, handlers) };
      }
    } catch (e) { if (!['ENOENT', 'ECONNREFUSED', 'NOT_READY'].includes(e.code)) throw e; }
    if (!live()) throw stopped(paths);
    if (performance.now() > deadline) throw new Error(`The Session did not become ready. See ${paths.hostLog}`);
    await delay(50);
  }
}

export function argGroups(parseArgs, args) {
  const groups = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--') { groups.push(args.slice(i)); break; }
    let takes = false;
    if (i + 1 < args.length) {
      const next = args[i + 1], probe = next.startsWith('---') ? '---\0' : next.startsWith('-') ? '-\0' : next.startsWith('@') ? '@\0' : '\0';
      const p = parseArgs([args[i], probe]);
      takes = probe === '\0' ? !p.messages.includes(probe)
        : probe === '@\0' ? !p.fileArgs.includes('\0')
        : probe === '-\0' ? !p.diagnostics.some(({ message }) => message === `Unknown option: ${probe}`)
        : !p.unknownFlags.has('-\0');
    }
    groups.push(takes ? [args[i], args[++i]] : [args[i]]);
  }
  return groups;
}

const withoutPrompts = (parseArgs, args) => argGroups(parseArgs, args).filter(g => {
  const p = parseArgs(g);
  return !p.messages.length && !p.fileArgs.length && !['-p', '--print', '--mode'].includes(g[0]);
}).flat();

async function startupPrompts(dist, parsed, stdinContent) {
  const { buildInitialMessage } = await dist('cli/initial-message.js');
  let files = {};
  if (parsed.fileArgs.length) {
    const { text, images } = await (await dist('cli/file-processor.js')).processFileArguments(parsed.fileArgs, { autoResizeImages: false });
    files = { fileText: text, fileImages: images };
  }
  const { initialMessage, initialImages } = buildInitialMessage({ parsed, stdinContent, ...files });
  return [...(initialMessage ? [{ message: initialMessage, images: initialImages }] : []), ...parsed.messages.map(message => ({ message }))];
}

export async function runHeadless({ pi, paths, args, mode, findRunning, warnIgnored }) {
  const dist = file => import(pathToFileURL(`${piPackage(pi)}/dist/${file}`).href);
  const { parseArgs } = await dist('cli/args.js');
  const parsed = parseArgs(args);
  if (mode === 'rpc' && parsed.fileArgs.length) { process.stderr.write('Error: @file arguments are not supported in RPC mode\n'); process.exit(1); }
  const hostArgs = withoutPrompts(parseArgs, args);
  const sessionArgs = argGroups(parseArgs, hostArgs).filter(([o]) => !SESSION_OPTIONS.has(o)).flat();

  async function host(hArgs, cwd) {
    const socket = await startHost(paths, { pi, args: hArgs, cwd, waitForTerminal: false }), deadline = performance.now() + TIMEOUT_MS;
    for (;;) {
      let s;
      try { s = await hostStatus(socket); } catch (e) { throw ['ENOENT', 'ECONNREFUSED', 'ECONNRESET'].includes(e.code) ? stopped(paths) : e; }
      if (s.session?.id) return s;
      if (performance.now() > deadline) throw new Error(`Pi did not start. See ${paths.hostLog}`);
      await delay(50);
    }
  }

  async function open(file, cwd, handlers) {
    file = resolve(cwd, file);
    const deadline = performance.now() + TIMEOUT_MS;
    for (;;) {
      const id = readSessionId(file), holds = h => h.session && (h.session.id === id || holdsFile(h, file));
      try {
        const held = (await settledHosts(paths, holds)).find(holds);
        if (held) return await connect(paths, held.session.id, handlers, () => alive(held.pid));
        if (id && await request(paths.session(id), { action: 'status' }).then(() => true, () => false)) return await connect(paths, id, handlers, () => true);
        const s = await host([...sessionArgs, '--session', file], cwd);
        return await connect(paths, s.session.id, handlers, () => alive(s.pid));
      } catch (e) { if (e.code !== 'HOST_STOPPED' || performance.now() > deadline) throw e; }
      await delay(200);
    }
  }

  async function start(handlers, role) {
    let running = await findRunning(), status;
    const file = !running && parsed.session && resolve(parsed.session), id = file && readSessionId(file);
    if (id) {
      if (await request(paths.session(id), { action: 'status' }).then(() => true, () => false)) return warnIgnored(hostArgs), connect(paths, id, handlers, () => true, role);
      if (isLocked(paths.locks, file, id)) throw new SessionOccupiedError(lockKeys(file, id)[1]);
    }
    if (!running) {
      try { status = await host(hostArgs, process.cwd()); }
      catch (e) { if (e.code !== 'HOST_STOPPED' || !(running = await findRunning())) throw e; }
    }
    if (!running) return connect(paths, status.session.id, handlers, () => alive(status.pid), role);
    warnIgnored(hostArgs);
    return connect(paths, running.session.id, handlers, () => alive(running.pid), role);
  }

  try { await (mode === 'rpc' ? rpc({ start, open, dist }) : print({ start, parsed, mode, dist })); }
  catch (e) { process.stderr.write(`${e.message}\n`); process.exit(1); }
}

export async function startupMessages({ pi, paths, args, running, warnIgnored }) {
  const dist = file => import(pathToFileURL(`${piPackage(pi)}/dist/${file}`).href);
  const { parseArgs } = await dist('cli/args.js');
  warnIgnored(withoutPrompts(parseArgs, args));
  const prompts = await startupPrompts(dist, parseArgs(args));
  return async () => {
    if (!prompts.length) return;
    try {
      let answer;
      const { stream } = await connect(paths, running.session.id, {
        onMessage: v => { if (v.type === 'response') answer?.(v); },
        onClose: () => answer?.({ success: false, error: 'The Session stopped.' }),
      }, () => alive(running.pid));
      for (const { message, images } of prompts) {
        const res = await new Promise(r => { answer = r; stream.send({ type: 'prompt', message, images, streamingBehavior: 'followUp' }); });
        if (!res.success) throw new Error(res.error);
      }
      stream.close();
    } catch (e) { return e.message; }
  };
}

async function print({ start, parsed, mode, dist }) {
  let stdinContent;
  if (!process.stdin.isTTY) {
    let data = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) data += chunk;
    stdinContent = data.trim() || undefined;
  }
  const prompts = await startupPrompts(dist, parsed, stdinContent);
  let header, last, stopping, done = false, finish;
  const finished = new Promise(r => { finish = r; });
  const { stream } = await start({
    onMessage(v) {
      if (v.start && mode === 'json' && header) write(header);
      if (v.event) {
        if (mode === 'json') write(v.event);
        if (v.event.type === 'message_end') {
          last = v.event.message;
          if (mode === 'text' && last.role === 'custom' && last.customType === PROGRAM_MESSAGE) {
            const body = runOutput(last.content.slice(1));
            if (last.details?.isError) { process.stderr.write(`${body}\n`); process.exitCode = 1; }
            else process.stdout.write(`${body}\n`);
          }
        }
      }
      if (v.end) finish(v);
    },
    onClose() { if (!done) { if (stopping !== undefined) process.exit(stopping); process.stderr.write('The Session stopped.\n'); process.exit(1); } },
  }, 'print');
  header = stream.result.header;
  for (const [sig, code] of Object.entries({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129 })) {
    process.on(sig, () => { if (stopping !== undefined) process.exit(stopping); stopping = code; stream.send({ type: 'stop' }); });
  }
  stream.send({ type: 'run', prompts });
  const end = await finished;
  done = true; stream.close();
  if (stopping !== undefined) { process.exitCode = stopping; return; }
  if (end.error) throw new Error(end.error);
  if (mode === 'text' && last?.role === 'assistant') {
    if (last.stopReason === 'error' || last.stopReason === 'aborted') {
      process.stderr.write(`${last.errorMessage || `Request ${last.stopReason}`}\n`); process.exitCode = 1;
    } else {
      for (const c of last.content) if (c.type === 'text') process.stdout.write(`${c.text}\n`);
      if (last.stopReason === 'length') { process.stderr.write('Response was truncated: the model reached its output token limit.\n'); process.exitCode = 1; }
    }
  }
}

async function rpc({ start, open, dist }) {
  const { attachJsonlLineReader } = await dist('modes/rpc/jsonl.js');
  let current, reopening, queue = Promise.resolve();
  const fail = e => { process.stderr.write(`${e.message}\n`); process.exit(1); };
  const enqueue = task => { queue = queue.then(task).catch(fail); };
  const failure = (cmd, error) => ({ id: cmd?.id, type: 'response', command: cmd?.type, success: false, error });

  const retire = (conn, reason) => {
    conn.retired = true;
    for (const { command, resolve } of conn.pending.splice(0)) (resolve ?? write)(failure(command, reason));
  };
  const send = (command, resolve) => {
    if (current.retired) return (resolve ?? write)(failure(command, 'The Session stopped.'));
    if (command?.type !== 'extension_ui_response') current.pending.push({ command, resolve });
    current.stream.send(command);
  };
  const use = conn => {
    const prev = current; current = conn;
    if (prev && !prev.retired) { retire(prev, 'The client moved to another Session.'); prev.stream.close(); }
  };

  async function connection(connecting) {
    const conn = { retired: false, pending: [] };
    return Object.assign(conn, await connecting({
      onMessage(v) {
        if (conn.retired) return;
        if (v.type === 'response') {
          const at = conn.pending.findIndex(e => e.command?.id === v.id && e.command?.type === v.command);
          const [e] = at >= 0 ? conn.pending.splice(at, 1) : [];
          if (e?.resolve) return e.resolve(v);
        }
        write(v);
      },
      onClose() {
        if (conn.retired) return;
        const reads = conn.pending.filter(({ command }) => READS.has(command?.type));
        conn.pending = conn.pending.filter(e => !reads.includes(e));
        retire(conn, 'The Session stopped.');
        reopening = connection(h => open(conn.status.sessionFile, conn.status.cwd, h)).then(next => {
          if (current === conn) { use(next); for (const { command, resolve } of reads) send(command, resolve); return; }
          next.retired = true; next.stream.close();
          for (const { command, resolve } of reads) (resolve ?? write)(failure(command, 'The Session stopped.'));
        }, fail);
      },
    }));
  }

  async function move(cmd, file, cwd, res) {
    try { use(await connection(h => open(file, cwd, h))); write(res); }
    catch (e) { write(failure(cmd, e.message)); }
  }

  async function handle(line) {
    await reopening;
    let cmd;
    try { cmd = JSON.parse(line); } catch (e) { return write({ type: 'response', command: 'parse', success: false, error: `Failed to parse command: ${e.message}` }); }
    if (!cmd || typeof cmd !== 'object' || Array.isArray(cmd)) return write({ type: 'response', command: 'parse', success: false, error: 'Failed to parse command: Expected a JSON object' });
    if (cmd.type === 'switch_session') {
      if (typeof cmd.sessionPath !== 'string' || !cmd.sessionPath) return write(failure(cmd, 'Missing sessionPath'));
      const file = resolve(cmd.sessionPath);
      return move(cmd, file, readSessionHeader(file)?.cwd ?? current.status.cwd, { id: cmd.id, type: 'response', command: cmd.type, success: true, data: { cancelled: false } });
    }
    if (['new_session', 'fork', 'clone'].includes(cmd.type)) {
      const res = await new Promise(r => send(cmd, r));
      if (!res.success || !res.data?.sessionFile) return write(res);
      const { sessionFile, ...data } = res.data;
      return move(cmd, sessionFile, current.status.cwd, { ...res, data });
    }
    send(cmd);
  }

  use(await connection(start));
  attachJsonlLineReader(process.stdin, line => enqueue(() => handle(line)));
  process.stdin.on('end', () => enqueue(async () => { await reopening; current.retired = true; current.stream.close(); }));
}
