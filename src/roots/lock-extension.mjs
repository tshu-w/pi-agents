import { canonicalPath, reserve } from './locks.mjs';
import { occupiedBy } from '../host/client.mjs';
import { resolvePath, statePaths } from './paths.mjs';
import { readSessionId } from './guard.mjs';

const locks = globalThis[Symbol.for('pi-agents.extension-locks')] ??= new WeakMap();
const pending = globalThis[Symbol.for('pi-agents.pending-locks')] ??= new Map();
const switchers = globalThis[Symbol.for('pi-agents.switch-session')] ??= { byManager: new WeakMap(), patched: false };

const STARTING = 'Session lock has not been acquired', SWITCHING = 'Switching to the latest Session';
// What the user reads when input comes while the Session starts or switches, which Pi keeps in the editor, as it does
// during its own startup.
const WAIT = { [STARTING]: 'The Session is still starting. Try again shortly.', [SWITCHING]: 'Wait for the Session switch to finish before sending a message.' };
// What tool calls and `!` commands get meanwhile.
const REFUSED = { [STARTING]: WAIT[STARTING], [SWITCHING]: 'Wait for the Session switch to finish.' };


export default function lockExtension(pi, runtime = {}) {
  if (runtime.runner && !switchers.patched) {
    switchers.patched = true;
    const bind = runtime.runner.prototype.bindCommandContext;
    runtime.runner.prototype.bindCommandContext = function (actions) {
      if (actions?.switchSession) switchers.byManager.set(this.sessionManager, actions.switchSession);
      return bind.call(this, actions);
    };
  }
  const stateDir = statePaths().locks;
  let blocked = STARTING, reopen, replacing = false, alive = true, switchUi, restored = '';
  const pKey = file => `${stateDir}\n${canonicalPath(file)}`;
  const notify = (ctx, msg, level = 'error') => ctx.hasUI ? ctx.ui.notify(msg, level) : console.error(msg);
  const discard = (file, val) => {
    if (pending.get(pKey(file)) !== val) return;
    pending.delete(pKey(file));
    val.lock.release();
  };

  pi.on('session_start', async (event, ctx) => {
    const manager = ctx.sessionManager, file = manager.getSessionFile();
    try {
      if (file && !locks.has(manager)) {
        const key = pKey(file), transfer = pending.get(key);
        if (event.reason === 'resume' && transfer?.id === manager.getSessionId()) {
          pending.delete(key);
          locks.set(manager, transfer.lock);
        } else locks.set(manager, reserve(stateDir, file, manager.getSessionId()));
      }
      if (runtime.start) await runtime.start(ctx);
      blocked = undefined;
    } catch (e) {
      blocked = (await occupiedBy(statePaths(), e, manager.getSessionId())).message;
      notify(ctx, blocked);
      ctx.shutdown();
    }
  });

  pi.on('session_before_switch', (event, ctx) => {
    if (blocked && !replacing) return { cancel: true };
    if (event.reason !== 'resume' || !event.targetSessionFile) return;
    try {
      const file = resolvePath(event.targetSessionFile), current = ctx.sessionManager.getSessionFile();
      if ((current && canonicalPath(file) === canonicalPath(current)) || pending.has(pKey(file))) return;
      const id = readSessionId(file), lock = reserve(stateDir, file, id);
      if (ctx.mode !== 'tui' || !id) return void lock.release();
      if (!alive) { lock.release(); return { cancel: true }; }
      const value = { id, lock };
      pending.set(pKey(file), value);
      reopen = { file, value };
      blocked = SWITCHING;
      // Pi retires this context before it makes the new Session, while input may still come here.
      switchUi = ctx.hasUI ? ctx.ui : undefined;
      setTimeout(async () => {
        if (!alive || !reopen) return;
        const { file: f, value: v } = reopen;
        reopen = undefined;
        replacing = true;
        try {
          const sw = switchers.byManager.get(ctx.sessionManager);
          if (!sw) throw new Error(`Failed to resume the Session. Run /quit, then \`pd attach ${v.id}\` to open it.`);
          if ((await sw(f)).cancelled) { notify(ctx, 'Resume cancelled', 'info'); blocked = undefined; }
        } catch (e) { notify(ctx, e.message); blocked = undefined; }
        finally { replacing = false; discard(f, v); }
      }, 0);
      return { cancel: true };
    } catch (e) {
      let id; try { id = readSessionId(resolvePath(event.targetSessionFile)); } catch {}
      // Pi awaits this, so that the notice uses the context while it is current.
      return occupiedBy(statePaths(), e, id).then(err => { notify(ctx, err.message); return { cancel: true }; });
    }
  });

  pi.on('session_shutdown', async (event, ctx) => {
    alive = false;
    if (runtime.stop) await runtime.stop(ctx);
    if (reopen && (event.reason === 'reload' || event.reason === 'quit')) { discard(reopen.file, reopen.value); reopen = undefined; }
    if (event.reason === 'reload') return;
    locks.get(ctx.sessionManager)?.release();
    locks.delete(ctx.sessionManager);
  });
  pi.on('input', (e, ctx) => {
    if (!blocked) { restored = ''; return; }
    const wait = WAIT[blocked];
    if (!wait) return notify(ctx, blocked), { action: 'handled' };
    const ui = blocked === SWITCHING ? switchUi : ctx.hasUI ? ctx.ui : undefined;
    if (e.source === 'interactive' && ui) {
      // Inputs put back stay in the order they were sent, before any text typed while earlier input hooks ran.
      const draft = ui.getEditorText(), mine = restored && (draft === restored || draft.startsWith(`${restored}\n`)) ? restored : '';
      const rest = mine ? draft.slice(mine.length + 1) : draft;
      restored = mine ? `${mine}\n${e.text}` : e.text;
      ui.setEditorText(rest.trim() ? `${restored}\n${rest}` : restored);
    }
    ui ? ui.notify(wait, 'info') : console.error(wait);
    return { action: 'handled' };
  });
  pi.on('tool_call', () => blocked ? { block: true, reason: REFUSED[blocked] ?? blocked, terminate: true } : undefined);
  pi.on('user_bash', () => blocked ? { result: { output: REFUSED[blocked] ?? blocked, exitCode: 1, cancelled: true, truncated: false } } : undefined);
  for (const e of ['session_before_compact', 'session_before_tree', 'session_before_fork']) pi.on(e, () => blocked ? { cancel: true } : undefined);
}
