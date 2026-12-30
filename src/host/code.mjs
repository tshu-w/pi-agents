import { execFile } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';

const read = file => { try { return readFileSync(file, 'utf8').trim(); } catch {} };
const field = (dir, key) => { try { const v = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))[key]; return typeof v === 'string' && v.trim() ? v : undefined; } catch {} };
const version = dir => field(dir, 'version');
// A source goes by its package's name, else its directory's: a checkout's directory may be named for its use, as a worktree.
const nameOf = dir => field(dir, 'name') ?? basename(dir);

/**
 * Where the extension in `file` comes from: a git checkout (`root`), a directory of a larger checkout (`subdir` of
 * `root`), or an npm package (`root`); undefined for loose files.
 */
export function codeSource(file) {
  let path; try { path = realpathSync(file); } catch { return; }
  let pkg;
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    if (!pkg && existsSync(join(dir, 'package.json'))) {
      pkg = dir;
      if (dir.split(sep).includes('node_modules')) break;
    }
    if (existsSync(join(dir, '.git'))) {
      const subdir = relative(dir, pkg ?? dirname(path)).split(sep).join('/');
      return subdir ? { kind: 'subdir', root: dir, subdir, name: nameOf(pkg ?? dirname(path)) } : { kind: 'git', root: dir, name: nameOf(dir) };
    }
    if (dirname(dir) === dir) break;
  }
  if (pkg && version(pkg)) return { kind: 'npm', root: pkg, name: nameOf(pkg) };
}

/** The commit checked out in the git checkout `root`, read from its files: a worktree's, loose refs, or packed refs. */
export function gitHead(root) {
  let gitdir = join(root, '.git');
  try { if (statSync(gitdir).isFile()) gitdir = resolve(root, /^gitdir: (.+)$/m.exec(read(gitdir) ?? '')?.[1] ?? ''); } catch { return; }
  const commondir = existsSync(join(gitdir, 'commondir')) ? read(join(gitdir, 'commondir')) : '';
  if (commondir === undefined) return;
  const common = resolve(gitdir, commondir);
  let head = read(join(gitdir, 'HEAD'));
  for (let i = 0; head?.startsWith('ref: ') && i < 5; i++) {
    const ref = head.slice(5).trim();
    head = read(join(gitdir, ref)) ?? read(join(common, ref))
      ?? read(join(common, 'packed-refs'))?.split('\n').find(l => l.endsWith(` ${ref}`))?.split(' ')[0];
  }
  return head && /^[0-9a-f]{40,64}$/.test(head) ? head : undefined;
}

const sourceVersion = s => s.kind === 'npm' ? version(s.root) : gitHead(s.root);
const short = v => /^[0-9a-f]{40,64}$/.test(v) ? v.slice(0, 7) : v;
// Taken when this process first loaded each source, kept across reloads, which load new code beside the old.
const sources = globalThis[Symbol.for('pi-agents:code-sources')] ??= new Map();

/** Starts tracking the sources of `files`, as this process loaded them now, unless it already tracks them. */
export function trackCode(files) {
  for (const file of files) {
    const s = codeSource(file);
    if (!s) continue;
    const key = `${s.kind}:${s.root}:${s.subdir ?? ''}`, base = sources.has(key) ? undefined : sourceVersion(s);
    if (base) sources.set(key, { ...s, base, trees: new Map() });
  }
}

/**
 * The sources whose committed code changed since this process loaded them, as `{ name, from, to }`. A directory of a
 * larger checkout counts only when it changed: one `git diff` per new commit tells, and until it answers, the
 * directory counts as unchanged.
 */
export function codeChanges() {
  const changed = [];
  for (const s of sources.values()) {
    const now = sourceVersion(s);
    if (!now || now === s.base) continue;
    if (s.kind === 'subdir') {
      const tree = s.trees.get(now);
      if (tree === undefined) {
        s.trees.set(now, null);
        // Exit status 1: the directory differs, or is gone. Another failure tells nothing, and is asked again later.
        const retry = () => setTimeout(() => s.trees.delete(now), 60_000).unref();
        try { execFile('git', ['-C', s.root, 'diff', '--quiet', '--no-ext-diff', '--no-textconv', s.base, now, '--', s.subdir], { timeout: 10_000 }, err => { if (!err || err.code === 1) s.trees.set(now, Boolean(err)); else retry(); }); }
        catch { retry(); }
      }
      if (tree !== true) continue;
    }
    changed.push({ name: s.name, from: short(s.base), to: short(now) });
  }
  return changed;
}
