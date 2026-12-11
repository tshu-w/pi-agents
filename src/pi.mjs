import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';

const PACKAGE = '@earendil-works/pi-coding-agent';

export function findExecutableOnPath(name, env = process.env, match) {
  if (!env.PATH) return;
  for (const dir of env.PATH.split(delimiter)) {
    const candidate = resolve(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile() && (!match || match(candidate))) return candidate;
    } catch {}
  }
}

export function executableOnPath(name, current, env = process.env) {
  const id = name === 'pi' ? piPackage : realpathSync;
  return findExecutableOnPath(name, env, existsSync(current) ? c => id(c) === id(current) : undefined) ?? current;
}

export function piLaunch(cli, args, env = process.env) {
  const command = executableOnPath('pi', cli, env);
  if (command !== cli && (!existsSync(cli) || realpathSync(command) !== realpathSync(cli))) return { command, args };
  return { command: executableOnPath('node', process.execPath, env), args: [cli, ...args] };
}

export function piPackage(executable) {
  for (let dir = dirname(realpathSync(executable)); ; dir = dirname(dir)) {
    for (const c of [dir, join(dir, 'lib/node_modules', PACKAGE), join(dir, 'libexec/lib/node_modules', PACKAGE)]) {
      try { if (JSON.parse(readFileSync(join(c, 'package.json'), 'utf8')).name === PACKAGE) return c; }
      catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e; }
    }
    if (dirname(dir) === dir) throw new Error(`Cannot find ${PACKAGE} from ${executable}`);
  }
}
