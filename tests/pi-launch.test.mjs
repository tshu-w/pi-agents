import "./isolated.mjs";
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { executableOnPath, findExecutableOnPath, nodeForLaunch, notePiPackage, piLaunch, piPackage } from '../src/pi.mjs';
import { PI_PACKAGE } from './pi.mjs';

const PACKAGE = '@earendil-works/pi-coding-agent';

test('launches keep matching PATH entries and recover after their old targets disappear', t => {
  const dir = mkdtempSync('/tmp/pa-launch-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const env = { PATH: bin };
  const install = version => {
    const root = join(dir, version);
    mkdirSync(root);
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent' }));
    for (const name of ['node', 'wrapper', 'cli.js']) writeFileSync(join(root, name), '', { mode: 0o755 });
    return root;
  };
  const old = install('old'), next = install('next');
  symlinkSync(join(old, 'node'), join(bin, 'node'));
  symlinkSync(join(old, 'wrapper'), join(bin, 'pi'));
  const cli = join(old, 'cli.js');
  assert.equal(executableOnPath('node', join(old, 'node'), env), join(bin, 'node'));
  assert.deepEqual(piLaunch(cli, ['-e', 'extension'], env), { command: join(bin, 'pi'), args: ['-e', 'extension'] });
  assert.equal(executableOnPath('pi', join(next, 'cli.js'), env), join(next, 'cli.js'), 'do not switch an existing installation');
  rmSync(join(bin, 'pi'));
  symlinkSync(cli, join(bin, 'pi'));
  assert.deepEqual(piLaunch(cli, [], env), { command: process.execPath, args: [cli] }, 'an npm link keeps the current Node when PATH names another one');
  for (const [name, target] of [['node', 'node'], ['pi', 'wrapper']]) {
    rmSync(join(bin, name));
    symlinkSync(join(next, target), join(bin, name));
  }
  rmSync(old, { recursive: true });
  assert.equal(executableOnPath('node', join(old, 'node'), env), join(bin, 'node'));
  assert.deepEqual(piLaunch(cli, [], env), { command: join(bin, 'pi'), args: [] });
  assert.equal(executableOnPath('pi', cli, { PATH: '' }), cli);
});

test('a directory on PATH named like the program is skipped', t => {
  const dir = mkdtempSync('/tmp/pa-launch-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [first, second] = [join(dir, 'first'), join(dir, 'second')];
  mkdirSync(join(first, 'node'), { recursive: true });
  mkdirSync(second);
  writeFileSync(join(second, 'node'), '', { mode: 0o755 });
  assert.equal(findExecutableOnPath('node', { PATH: [first, second].join(':') }), join(second, 'node'));
  assert.equal(findExecutableOnPath('node', { PATH: '' }), undefined);
  assert.equal(executableOnPath('node', join(dir, 'gone'), { PATH: [first, second].join(':') }), join(second, 'node'));
});

// Each install as it lands on disk, with the Pi under test as its package: the official installer's launcher
// (tests/fixtures/managed-launcher.sh, from https://pi.dev/install.sh), Nix's makeWrapper script
// (nix/package.nix), and a user's own script that runs a copy of Node.
test('pi is found whichever way it is installed', { timeout: 120_000 }, t => {
  const dir = realpathSync(mkdtempSync('/tmp/pa-installs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = JSON.parse(readFileSync(join(PI_PACKAGE, 'package.json'), 'utf8')).bin.pi;
  const node = JSON.stringify(process.execPath);
  const place = (root) => { mkdirSync(dirname(root), { recursive: true }); symlinkSync(PI_PACKAGE, root); return join(root, bin); };
  const script = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text, { mode: 0o755 }); return file; };

  const agent = join(dir, 'home/.pi/agent'), release = join(agent, 'install/releases/9.9.9/node_modules');
  const managedCli = place(join(release, PACKAGE));
  mkdirSync(join(release, '.bin'));
  symlinkSync(managedCli, join(release, '.bin/pi'));
  writeFileSync(join(agent, 'install/current-version'), '9.9.9\n');
  script(join(agent, 'bin/pi'), readFileSync(new URL('./fixtures/managed-launcher.sh', import.meta.url), 'utf8'));
  mkdirSync(join(dir, 'home/.local/bin'), { recursive: true });
  symlinkSync(join(agent, 'bin/pi'), join(dir, 'home/.local/bin/pi'));

  const out = join(dir, 'nix/store/0000-pi-9.9.9');
  const nixCli = place(join(out, 'lib/pi/node_modules', PACKAGE));
  script(join(out, 'bin/pi'), `#!/bin/sh -e\nexec ${node} ${JSON.stringify(nixCli)} "$@"\n`);

  const own = script(join(dir, 'dotfiles/bin/pi'), `#!/bin/sh\nexec ${node} ${JSON.stringify(join(PI_PACKAGE, bin))} "$@"\n`);

  const env = { ...process.env, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` };
  for (const pi of [join(dir, 'home/.local/bin/pi'), join(out, 'bin/pi'), own]) {
    assert.equal(realpathSync(piPackage(pi, env)), realpathSync(PI_PACKAGE), pi);
  }
});

test('PI_PACKAGE_DIR names Pi without running pi', t => {
  const dir = realpathSync(mkdtempSync('/tmp/pa-pkgdir-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Running it would fail: the package comes from the variable alone.
  const pi = join(dir, 'pi');
  writeFileSync(pi, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  assert.equal(piPackage(pi, { ...process.env, PI_PACKAGE_DIR: PI_PACKAGE }), realpathSync(PI_PACKAGE));
  assert.throws(() => piPackage(pi, { ...process.env, PI_PACKAGE_DIR: dir }), /Cannot find/, 'a directory without the package is not taken');
});

test('launches compare the Pi each pi runs, whatever PI_PACKAGE_DIR says', t => {
  const dir = realpathSync(mkdtempSync('/tmp/pa-pkgdir-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pi = join(dir, 'pi');
  writeFileSync(pi, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const cli = join(PI_PACKAGE, JSON.parse(readFileSync(join(PI_PACKAGE, 'package.json'), 'utf8')).bin.pi);
  assert.equal(executableOnPath('pi', cli, { ...process.env, PATH: dir, PI_PACKAGE_DIR: PI_PACKAGE }), cli);
});

test('pd says which pi it could not find Pi from', t => {
  const dir = realpathSync(mkdtempSync('/tmp/pa-nopi-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pi = join(dir, 'pi');
  writeFileSync(pi, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/pd.mjs', import.meta.url)), '--version'], { encoding: 'utf8', env: { ...process.env, PATH: dir, PI_PACKAGE_DIR: '', NO_COLOR: '1' } });
  assert.equal(r.status, 1);
  assert.equal(r.stderr, `Cannot find Pi from ${pi}. Check that "${pi} --version" works.\n`);
});

// A script that starts Pi and counts its runs, as a wrapper that pd must ask.
function countingWrapper(dir) {
  const count = join(dir, 'count');
  const cli = join(PI_PACKAGE, JSON.parse(readFileSync(join(PI_PACKAGE, 'package.json'), 'utf8')).bin.pi);
  const pi = join(dir, 'pi');
  writeFileSync(pi, `#!/bin/sh\necho run >> ${JSON.stringify(count)}\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(cli)} "$@"\n`, { mode: 0o755 });
  return { pi, runs: () => { try { return readFileSync(count, 'utf8').split('\n').filter(Boolean).length; } catch { return 0; } } };
}

test('pd asks a wrapper once, and again when its answer is gone or a newer Pi has run', { timeout: 120_000 }, t => {
  const dir = realpathSync(mkdtempSync('/tmp/pa-remember-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { pi, runs } = countingWrapper(dir), file = join(dir, 'remember'), env = { ...process.env, PI_PACKAGE_DIR: '' };
  const pkg = realpathSync(PI_PACKAGE);
  assert.equal(piPackage(pi, env, { remember: file }), pkg);
  assert.equal(piPackage(pi, env, { remember: file }), pkg);
  assert.equal(runs(), 1, 'the second start takes the remembered answer');
  // A session of another Pi since: the wrapper may now start that one.
  const other = join(dir, 'other');
  mkdirSync(other);
  notePiPackage(file, other);
  assert.equal(piPackage(pi, env, { remember: file }), pkg);
  assert.equal(runs(), 2);
  assert.equal(piPackage(pi, env, { remember: file }), pkg);
  assert.equal(runs(), 2, 'asked again, the answer is newer than the session');
  // The remembered package removed, or the answer a day old.
  const found = join(file, 'found.json'), entry = JSON.parse(readFileSync(found, 'utf8'))[pi];
  writeFileSync(found, JSON.stringify({ [pi]: { ...entry, dir: join(dir, 'gone') } }));
  assert.equal(piPackage(pi, env, { remember: file }), pkg);
  assert.equal(runs(), 3);
  writeFileSync(found, JSON.stringify({ [pi]: { ...entry, at: Date.now() - 86_400_000 } }));
  assert.equal(piPackage(pi, env, { remember: file }), pkg);
  assert.equal(runs(), 4);
});

test('a session of another Pi that starts while pd asks pi is not lost', { timeout: 120_000 }, t => {
  const dir = realpathSync(mkdtempSync('/tmp/pa-remember-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'remember'), other = join(dir, 'other'), env = { ...process.env, PI_PACKAGE_DIR: '' };
  mkdirSync(other);
  const cli = join(PI_PACKAGE, JSON.parse(readFileSync(join(PI_PACKAGE, 'package.json'), 'utf8')).bin.pi);
  const note = `import(${JSON.stringify(new URL('../src/pi.mjs', import.meta.url).href)}).then(m => m.notePiPackage(${JSON.stringify(file)}, ${JSON.stringify(other)}))`;
  const pi = join(dir, 'pi');
  writeFileSync(pi, `#!/bin/sh\n${JSON.stringify(process.execPath)} -e ${JSON.stringify(note).replace(/\$/g, '\\$')}\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(cli)} "$@"\n`, { mode: 0o755 });
  piPackage(pi, env, { remember: file });
  const seen = JSON.parse(readFileSync(join(file, 'seen.json'), 'utf8')), found = JSON.parse(readFileSync(join(file, 'found.json'), 'utf8'));
  assert.equal(seen.dir, other, 'the note made during the probe stays');
  assert.notEqual(found[pi].seen, seen.id, 'the answer predates that session');
});

test('a probe given a directory runs Pi there, leaving the caller\'s project as it was', { timeout: 60_000 }, t => {
  const dir = realpathSync(mkdtempSync('/tmp/pa-probe-cwd-'));
  const before = process.cwd();
  t.after(() => { process.chdir(before); rmSync(dir, { recursive: true, force: true }); });
  const bin = JSON.parse(readFileSync(join(PI_PACKAGE, 'package.json'), 'utf8')).bin.pi;
  const own = join(dir, 'bin/pi');
  mkdirSync(dirname(own), { recursive: true });
  writeFileSync(own, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(PI_PACKAGE, bin))} "$@"\n`, { mode: 0o755 });
  // A project in Pi's legacy layout, which Pi migrates where it starts.
  const project = join(dir, 'project'), elsewhere = join(dir, 'other/elsewhere');
  mkdirSync(join(project, '.pi/commands'), { recursive: true }); mkdirSync(elsewhere, { recursive: true });
  writeFileSync(join(project, '.pi/commands/a.md'), 'a');
  process.chdir(project);
  // Named relative to the caller, as its own check reads it.
  assert.equal(realpathSync(piPackage('../bin/pi', process.env, { cwd: elsewhere })), realpathSync(PI_PACKAGE));
  assert.equal(readFileSync(join(project, '.pi/commands/a.md'), 'utf8'), 'a');
});

test('another process starts with this process\'s Node while it still runs, else with the Node on PATH', async t => {
  const dir = mkdtempSync('/tmp/pa-launch-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin'), own = join(dir, 'own');
  mkdirSync(bin); mkdirSync(own);
  const script = (path, code) => writeFileSync(path, `#!/bin/sh\nexit ${code}\n`, { mode: 0o755 });
  script(join(bin, 'node'), 0);
  // A copy of Node named after its program, as a launcher makes one, that still starts.
  script(join(own, 'pi-agents'), 0);
  assert.equal(await nodeForLaunch({ PATH: bin }, join(own, 'pi-agents')), join(own, 'pi-agents'));
  // Once it no longer starts, as when a library it links was removed, the Node on PATH.
  script(join(own, 'pi-agents'), 134);
  assert.equal(await nodeForLaunch({ PATH: bin }, join(own, 'pi-agents')), join(bin, 'node'));
  // With no Node on PATH, this process's.
  assert.equal(await nodeForLaunch({ PATH: '' }, join(own, 'pi-agents')), join(own, 'pi-agents'));
  // A PATH entry for the same broken file is passed over.
  symlinkSync(join(own, 'pi-agents'), join(own, 'node'));
  const other = join(dir, 'other'); mkdirSync(other); script(join(other, 'node'), 0);
  assert.equal(await nodeForLaunch({ PATH: [own, other].join(':') }, join(own, 'pi-agents')), join(other, 'node'));
  rmSync(join(own, 'node'));
  // Gone, the Node on PATH.
  rmSync(join(own, 'pi-agents'));
  assert.equal(await nodeForLaunch({ PATH: bin }, join(own, 'pi-agents')), join(bin, 'node'));
});
