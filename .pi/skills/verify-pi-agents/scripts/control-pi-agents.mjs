#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '../../../..');
const PD_BIN = join(REPO_ROOT, 'bin/pd.mjs');
const EXTENSION_PATH = join(REPO_ROOT, 'src/index.ts');
const MODEL_FIXTURE_PATH = join(REPO_ROOT, 'tests/fixtures/model.ts');

const require = createRequire(join(REPO_ROOT, 'package.json'));
const pty = require('@lydell/node-pty');
const { Terminal } = require('@xterm/headless');

const { sessionDir: resolveSessionDir, statePaths } = await import(join(REPO_ROOT, 'src/roots/paths.mjs'));
const { listHosts } = await import(join(REPO_ROOT, 'src/host/client.mjs'));
const { request } = await import(join(REPO_ROOT, 'src/roots/transport.mjs'));
const { findExecutableOnPath, piPackage } = await import(join(REPO_ROOT, 'src/pi.mjs'));

function fail(message, code = 1) {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

function parseFlags(argv) {
  const flags = {};
  const steps = [];
  const rest = [];
  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];
    if (arg === '--') {
      rest.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '--step') {
      steps.push(argv[++i]);
      i++;
      continue;
    }
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i += 2;
      } else {
        flags[key] = true;
        i += 1;
      }
      continue;
    }
    rest.push(arg);
    i++;
  }
  return { flags, steps, rest };
}

function loadRun(runDir) {
  if (!runDir) fail('Missing --run <run-dir>');
  const metaPath = join(resolve(runDir), 'run.json');
  if (!existsSync(metaPath)) fail(`Run metadata not found: ${metaPath}`);
  return JSON.parse(readFileSync(metaPath, 'utf8'));
}

function buildEnv(run) {
  return {
    ...process.env,
    HOME: run.homeDir,
    XDG_CONFIG_HOME: join(run.runDir, 'xdg-config'),
    XDG_CACHE_HOME: join(run.runDir, 'xdg-cache'),
    XDG_STATE_HOME: join(run.runDir, 'xdg-state'),
    XDG_RUNTIME_DIR: join(run.runDir, 'xdg-runtime'),
    PI_CODING_AGENT_DIR: run.agentDir,
    PI_CODING_AGENT_SESSION_DIR: run.sessionDir ?? join(run.agentDir, 'sessions'),
    PI_AGENTS_STATE_DIR: run.stateDir,
    PI_OFFLINE: '1',
    PI_SKIP_VERSION_CHECK: '1',
    PI_TELEMETRY: '0',
    TERM: 'xterm-256color',
    AGENTS_TEST_RELEASE: join(run.runDir, 'release'),
  };
}

function writeEvidence(run, relPath, content) {
  if (!relPath) return null;
  const fullPath = join(run.evidenceDir, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, 'utf8');
  return fullPath;
}

async function cmdInit(flags) {
  const runId = typeof flags['run-id'] === 'string'
    ? flags['run-id']
    : `${Date.now().toString(36)}-${process.pid}`;
  const runDir = realpathSync(mkdtempSync(`/tmp/pi-agents-verify-${runId}-`));
  const evidenceDir = typeof flags['evidence-dir'] === 'string'
    ? resolve(flags['evidence-dir'])
    : `/tmp/pi-agents-verify-evidence-${runId}`;

  const homeDir = join(runDir, 'home');
  const agentDir = join(runDir, 'agent');
  const sessionDir = join(agentDir, 'sessions');
  const stateDir = join(runDir, 'state');
  const workDir = join(runDir, 'work');
  for (const dir of [homeDir, agentDir, sessionDir, stateDir, workDir, evidenceDir,
    join(runDir, 'xdg-config'), join(runDir, 'xdg-cache'),
    join(runDir, 'xdg-state'), join(runDir, 'xdg-runtime')]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  writeFileSync(
    join(agentDir, 'settings.json'),
    JSON.stringify({
      extensions: [MODEL_FIXTURE_PATH, EXTENSION_PATH],
      defaultProvider: 'agents-test',
      defaultModel: 'fake',
      defaultTools: ['+program'],
      quietStartup: true,
      radiusIntroShown: true,
    }, null, 2) + '\n',
    'utf8',
  );

  const meta = {
    runId,
    repoRoot: REPO_ROOT,
    runDir,
    evidenceDir,
    homeDir,
    agentDir,
    sessionDir,
    stateDir,
    workDir,
    createdAt: new Date().toISOString(),
  };
  writeFileSync(join(runDir, 'run.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8');
  process.stdout.write(JSON.stringify(meta, null, 2) + '\n');
}

async function inspectRuntime(run) {
  const env = buildEnv(run);
  const paths = statePaths(env);
  const hosts = await listHosts(paths).catch(() => []);
  let daemon = null;
  try {
    daemon = await request(paths.daemon, { action: 'status' }, { timeoutMs: 800 });
  } catch {
    daemon = null;
  }
  return { paths, hosts, daemon };
}

async function cmdDoctor(flags) {
  const run = loadRun(flags.run);
  const env = buildEnv(run);
  const defaultPaths = statePaths(process.env);
  const defaultSessionDir = resolveSessionDir(process.env);
  const runSessionDir = resolveSessionDir(env);
  const piBin = findExecutableOnPath('pi');
  let piPkgDir = null;
  let piVersion = null;
  if (piBin) {
    try {
      piPkgDir = piPackage(piBin);
      piVersion = JSON.parse(readFileSync(join(piPkgDir, 'package.json'), 'utf8')).version;
    } catch {}
  }
  const { paths, hosts, daemon } = await inspectRuntime(run);
  const isolated =
    paths.state !== defaultPaths.state &&
    paths.runtime !== defaultPaths.runtime &&
    runSessionDir !== defaultSessionDir;
  const ok = Boolean(
    piBin &&
    piVersion &&
    existsSync(PD_BIN) &&
    existsSync(join(run.agentDir, 'settings.json')) &&
    existsSync(run.evidenceDir) &&
    isolated
  );
  const report = {
    ok,
    runId: run.runId,
    runDir: run.runDir,
    evidenceDir: run.evidenceDir,
    isolated,
    piBin,
    piVersion,
    pdBin: PD_BIN,
    stateDir: paths.state,
    runtimeDir: paths.runtime,
    sessionDir: runSessionDir,
    hosts: hosts.map(h => ({ pid: h.pid, session: h.session?.id ?? null, file: h.session?.file ?? null, cwd: h.cwd })),
    daemon: daemon ? { pid: daemon.pid, version: daemon.version } : null,
  };
  const evidencePath = writeEvidence(run, typeof flags.evidence === 'string' ? flags.evidence : null, JSON.stringify(report, null, 2) + '\n');
  if (evidencePath) report.evidencePath = evidencePath;
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  if (!ok) process.exit(1);
}

async function cmdHosts(flags) {
  const run = loadRun(flags.run);
  const { hosts, daemon } = await inspectRuntime(run);
  const record = { hosts, daemon };
  const evidencePath = writeEvidence(run, typeof flags.evidence === 'string' ? flags.evidence : null, JSON.stringify(record, null, 2) + '\n');
  if (evidencePath) record.evidencePath = evidencePath;
  process.stdout.write(JSON.stringify(record, null, 2) + '\n');
}

async function cmdCli(flags, pdArgs) {
  const run = loadRun(flags.run);
  const env = buildEnv(run);
  const cwd = typeof flags.cwd === 'string' ? resolve(flags.cwd) : run.workDir;
  const timeoutMs = Number(flags.timeout ?? 20_000);

  const child = spawn(process.execPath, [PD_BIN, ...pdArgs], {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill('SIGTERM');
  }, timeoutMs);
  const { code, signal } = await new Promise((resolveExit, rejectExit) => {
    child.on('error', rejectExit);
    child.on('close', (exitCode, exitSignal) => resolveExit({ code: exitCode, signal: exitSignal }));
  });
  clearTimeout(timer);

  const exitCode = timedOut || signal ? 1 : (code ?? 1);
  const record = {
    command: ['pd', ...pdArgs],
    cwd,
    exitCode,
    signal,
    timedOut,
    stdout,
    stderr,
  };
  const evidencePath = writeEvidence(run, typeof flags.evidence === 'string' ? flags.evidence : null, JSON.stringify(record, null, 2) + '\n');
  if (evidencePath) record.evidencePath = evidencePath;
  process.stdout.write(JSON.stringify(record, null, 2) + '\n');
  process.exit(exitCode);
}

const KEYS = {
  enter: '\r',
  esc: '\x1b',
  space: ' ',
  tab: '\t',
  'ctrl-c': '\x03',
  'ctrl-d': '\x04',
  'ctrl-z': '\x1a',
  up: '\x1b[A',
  down: '\x1b[B',
};

async function waitForText(getText, needle, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (getText().includes(needle)) return true;
    await delay(50);
  }
  return false;
}

async function cmdPty(flags, steps, pdArgs) {
  const run = loadRun(flags.run);
  const env = buildEnv(run);
  const cwd = typeof flags.cwd === 'string' ? resolve(flags.cwd) : run.workDir;
  const cols = Number(flags.cols ?? 100);
  const rows = Number(flags.rows ?? 30);
  const timeoutMs = Number(flags.timeout ?? 15_000);

  const screen = new Terminal({ cols, rows, allowProposedApi: true });
  const child = pty.spawn(process.execPath, [PD_BIN, ...pdArgs], { cols, rows, cwd, env });
  let raw = '';
  child.onData(data => { raw += data; screen.write(data); });
  screen.onData(data => child.write(data));

  let exited = false;
  let exitResult = null;
  const exitPromise = new Promise(resolveExit => {
    child.onExit(res => {
      exited = true;
      exitResult = res;
      resolveExit(res);
    });
  });

  const screenText = () => {
    const buffer = screen.buffer.active;
    return Array.from({ length: buffer.length }, (_, i) => buffer.getLine(i)?.translateToString(true) ?? '')
      .join('\n')
      .trimEnd();
  };

  const transcript = [];
  let failed = null;
  let killedByHelper = false;
  try {
    for (const rawStep of steps) {
      const colon = rawStep.indexOf(':');
      const op = colon === -1 ? rawStep : rawStep.slice(0, colon);
      const val = colon === -1 ? '' : rawStep.slice(colon + 1);
      if (op === 'wait') {
        const matched = await waitForText(screenText, val, timeoutMs);
        transcript.push({ step: rawStep, matched, screen: screenText() });
        if (!matched) { failed = `Timed out waiting for ${JSON.stringify(val)}`; break; }
      } else if (op === 'send') {
        child.write(val);
        transcript.push({ step: rawStep });
      } else if (op === 'key') {
        const seq = KEYS[val.toLowerCase()];
        if (!seq) { failed = `Unknown key: ${val}`; break; }
        child.write(seq);
        transcript.push({ step: rawStep });
      } else if (op === 'sleep') {
        await delay(Number(val) || 200);
        transcript.push({ step: rawStep });
      } else if (op === 'wait-exit') {
        const res = await Promise.race([exitPromise, delay(timeoutMs).then(() => null)]);
        transcript.push({ step: rawStep, exit: res, screen: screenText() });
        if (!res) { failed = 'Timed out waiting for PTY exit'; break; }
      } else {
        failed = `Unknown step: ${rawStep}`;
        break;
      }
    }
  } finally {
    if (!exited) {
      killedByHelper = true;
      try { child.kill(); } catch {}
      await Promise.race([exitPromise, delay(2000)]);
    }
  }

  const record = {
    command: ['pd', ...pdArgs],
    cwd,
    exitCode: exitResult?.exitCode ?? null,
    signal: exitResult?.signal ?? null,
    killedByHelper,
    failed,
    steps: transcript,
    finalScreen: screenText(),
    rawLength: raw.length,
  };
  const evidencePath = writeEvidence(run, typeof flags.evidence === 'string' ? flags.evidence : null, JSON.stringify(record, null, 2) + '\n');
  if (evidencePath) record.evidencePath = evidencePath;
  process.stdout.write(JSON.stringify(record, null, 2) + '\n');
  if (failed || killedByHelper || !exitResult || exitResult.signal) process.exit(1);
  process.exit(exitResult.exitCode ?? 1);
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch { return false; }
}

async function stopPid(pid) {
  if (!pid || !pidAlive(pid)) return false;
  try { process.kill(pid, 'SIGTERM'); } catch { return false; }
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && pidAlive(pid)) await delay(50);
  if (pidAlive(pid)) {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
  return true;
}

async function cmdCleanup(flags) {
  const run = loadRun(flags.run);
  const { hosts, daemon } = await inspectRuntime(run);
  const stoppedHosts = [];
  for (const host of hosts) {
    if (await stopPid(host.pid)) stoppedHosts.push(host.pid);
  }
  let stoppedDaemon = null;
  if (daemon?.pid && await stopPid(daemon.pid)) stoppedDaemon = daemon.pid;

  rmSync(run.runDir, { recursive: true, force: true });
  const result = {
    cleanedRunDir: run.runDir,
    stoppedHosts,
    stoppedDaemon,
    evidenceDir: run.evidenceDir,
    evidencePreserved: existsSync(run.evidenceDir),
  };
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

const [command, ...argv] = process.argv.slice(2);
const { flags, steps, rest } = parseFlags(argv);

switch (command) {
  case 'init': await cmdInit(flags); break;
  case 'doctor': await cmdDoctor(flags); break;
  case 'hosts': await cmdHosts(flags); break;
  case 'cli': await cmdCli(flags, rest); break;
  case 'pty': await cmdPty(flags, steps, rest); break;
  case 'cleanup': await cmdCleanup(flags); break;
  default:
    fail('Usage: control-pi-agents.mjs <init|doctor|hosts|cli|pty|cleanup> [options] [-- pd-args...]');
}
