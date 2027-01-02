import { randomUUID } from 'node:crypto';
import { watch } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { styleText } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { ensureDaemon, sendViaDaemon } from './daemon/client.mjs';
import { alive, attach, detachMatcher, drain, listHosts, settledHosts, startHost } from './host/client.mjs';
import { canonicalPath } from './roots/locks.mjs';
import { readJsonSync, textOf } from './roots/paths.mjs';
import { openStream } from './roots/transport.mjs';

const ALT_SCREEN = '\x1b[?1049h\x1b[H\x1b[2J', MAIN_SCREEN = '\x1b[?1049l';
const FAILED = ['error', 'aborted', 'length'];
const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const COMMANDS = [{ value: '/resume', label: 'resume', description: 'Open a past Session' }, { value: '/quit', label: 'quit', description: 'Exit the workbench' }];
const GROUPS = [
  ['attention', 'Needs attention', 'Sessions with a question for you or a reply you have not read'],
  ['working', 'Working', 'Sessions still working; they keep running when you close the terminal'],
  ['completed', 'Completed', 'Sessions with nothing new for you'],
];

/** Pi's modules from its package directory. */
export async function loadPi(root) {
  const load = p => import(pathToFileURL(p).href);
  const [tui, pi, themes, themeController, keys, logo, hints] = await Promise.all([
    load(createRequire(join(root, 'package.json')).resolve('@earendil-works/pi-tui')),
    load(join(root, 'dist/index.js')),
    load(join(root, 'dist/modes/interactive/theme/theme.js')),
    load(join(root, 'dist/modes/interactive/theme/theme-controller.js')),
    load(join(root, 'dist/core/keybindings.js')),
    load(join(root, 'dist/modes/interactive/components/pi-logo.js')),
    load(join(root, 'dist/modes/interactive/components/keybinding-hints.js')),
  ]);
  return { tui, pi, themes, themeController, keys, logo, hints };
}

async function branchMessages(pi, file) {
  const entries = pi.parseSessionEntries(await readFile(file, 'utf8'));
  pi.migrateSessionEntries(entries);
  const byId = new Map();
  let leaf;
  for (const e of entries) if (typeof e?.id === 'string' && e.type !== 'session') { byId.set(e.id, e); leaf = e; }
  const branch = [];
  for (let e = leaf; e && e.type !== 'compaction'; e = byId.get(e.parentId)) branch.push(e);
  return branch.reverse().flatMap(e => pi.sessionEntryToContextMessages(e));
}

const fmtDuration = (ms, compact = false) => {
  const s = Math.max(0, Math[compact ? 'round' : 'floor'](ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return compact ? `${Math.floor(s / 60)}m` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
  if (compact && s >= 86400) return `${Math.floor(s / 86400)}d`;
  return compact ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 3600)}h ${String(Math.floor(s / 60) % 60).padStart(2, '0')}m`;
};

export function conversation({ tui: T, pi, themes }, messages, { outputPad, working, toUser = false }) {
  const { theme } = themes, markdown = themes.getMarkdownTheme(), view = new T.Container();
  const isUser = m => m.role === 'user' || (m.role === 'custom' && m.customType === 'pi-agents' && m.details?.user);
  messages = messages.filter(m => isUser(m) ? textOf(m.content).trim() : m.role !== 'custom' || m.display);
  // Precompute whether an assistant message appears after index i before the next user message (O(N)).
  const hasLaterAssistant = new Array(messages.length).fill(false);
  for (let i = messages.length - 1, seen = false; i >= 0; i--) {
    hasLaterAssistant[i] = seen;
    if (isUser(messages[i])) seen = false;
    else if (messages[i].role === 'assistant') seen = true;
  }
  const hasText = m => m.content.some(p => p.type === 'text' && p.text.trim());
  const folded = new Set(), starts = new Map(), first = {};
  let last = first, texts = [], ended = true;
  const finish = () => { for (const i of toUser ? texts : texts.slice(0, -1)) folded.add(i); texts = []; };
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (isUser(m) || (ended && m.role === 'custom')) {
      finish();
      starts.set(i, last = { start: m.timestamp === undefined ? undefined : new Date(m.timestamp).getTime() });
      ended = false;
    } else if (m.role === 'assistant') {
      ended = m.stopReason !== 'toolUse';
      last.start ??= m.timestamp; last.end = m.timestamp;
      if (hasText(m) && (!FAILED.includes(m.stopReason) || hasLaterAssistant[i])) texts.push(i);
    }
  }
  const current = working && !ended ? last : undefined;
  // With toUser, the running turn's texts fold too: the user reads only what message_user said.
  if (!current || toUser) finish();
  let turn = starts.get(0) ?? first, timed = false, steps = 0, retries = 0, notes = false, custom = false, tools = [], told = [];

  const rule = (head, retry = '', names = []) => {
    if (!(view.children.at(-1) instanceof T.Spacer)) view.addChild(new T.Spacer(1));
    const lbl = shown => theme.fg('muted', head) + retry + theme.fg('muted', shown.length ? `: ${shown.join(', ')}` : '');
    view.addChild({
      invalidate() {},
      render(width) {
        const inner = Math.max(0, width - 2 * outputPad), room = Math.max(0, inner - 8);
        let text = lbl(names);
        for (let n = names.length - 1; n >= 0 && T.visibleWidth(text) > room; n--) text = lbl([...names.slice(0, n), '…']);
        return [' '.repeat(Math.min(outputPad, width)) + T.truncateToWidth(theme.fg('borderMuted', '─── ') + T.truncateToWidth(text, room) + theme.fg('borderMuted', ' ───'), inner)];
      },
    });
  };
  const fold = () => {
    if (!steps && !retries && !notes) return;
    let head = steps ? `${steps} step${steps > 1 ? 's' : ''}` : '';
    if (!timed && turn !== current && turn.start !== undefined && turn.end !== undefined) head = [`Worked for ${fmtDuration(turn.end - turn.start)}`, head].filter(Boolean).join(', ');
    timed = true;
    const retry = retries ? theme.fg('muted', head ? ', ' : '') + theme.fg('warning', `${retries} ${retries > 1 ? 'retries' : 'retry'}`) : '';
    const names = [...new Set(tools), ...(custom ? ['messages'] : [])];
    if (head || retry || names.length) rule(head, retry, names);
    steps = retries = 0; notes = custom = false; tools = [];
  };
  const endTurn = () => { fold(); for (const c of told) view.addChild(c); told = []; };

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (starts.has(i)) { endTurn(); turn = starts.get(i); timed = false; }
    if (isUser(m)) { view.addChild(new T.Spacer(1)); view.addChild(new pi.UserMessageComponent(textOf(m.content).trim(), markdown, outputPad)); }
    else if (m.role === 'assistant') {
      const content = toUser ? [] : m.content.filter(p => p.type === 'text' && p.text.trim());
      const failed = FAILED.includes(m.stopReason), retried = failed && hasLaterAssistant[i];
      const calls = m.content.flatMap(p => p.type === 'toolCall' && !(toUser && p.name === 'message_user') ? [p.name] : []);
      if (folded.has(i)) notes = true;
      else if (content.length || (failed && !retried)) {
        fold();
        view.addChild(new pi.AssistantMessageComponent(retried ? { ...m, content, stopReason: 'stop', errorMessage: undefined } : { ...m, content }, true, markdown, undefined, outputPad));
      }
      if (retried) retries++;
      steps += calls.length; tools.push(...calls);
    } else if (toUser && m.role === 'toolResult' && m.toolName === 'message_user' && !m.isError && typeof m.details?.toUser?.text === 'string') {
      told.push(new pi.AssistantMessageComponent({ role: 'assistant', content: [{ type: 'text', text: m.details.toUser.text }], stopReason: 'stop', timestamp: m.timestamp }, true, markdown, undefined, outputPad));
    } else if (m.role === 'branchSummary') { endTurn(); rule('Branch summary'); }
    else if (m.role === 'custom') { steps++; custom = true; }
  }
  endTurn();
  if (!view.children.length) view.addChild(new T.Text(theme.fg('dim', 'No messages yet.'), 1, 1));
  return view;
}

/** What the workbench says of a message it could not send to the Session `named`. */
export const sendFailure = (named, e) => e.code === 'UNAVAILABLE' ? `${named} cannot take messages because ${e.message}.`
  : e.code === 'ETIMEDOUT' ? `${named} did not confirm the message in time. It may have received it.` : e.message;

const timeOf = s => Math.max(s.finishedAt ?? 0, Date.parse(s.updatedAt ?? '') || 0);
/** The shortest prefix of a Session's ID, at least 8 characters, that no other Session's ID starts with. */
const shortOf = (s, sessions) => {
  for (let n = 8; n < s.id.length; n++) { const p = s.id.slice(0, n); if (!sessions.some(o => o.id !== s.id && o.id.startsWith(p))) return p; }
  return s.id;
};
export const labelOf = (s, sessions) => s.name || s.title || shortOf(s, sessions);
const stateOf = s => (s.attention || s.status === 'blocked') ? 'attention' : (s.status === 'working' || s.agents > 0) ? 'working' : 'completed';

export async function workbench({ pi: executable, root: piRoot, paths, sessionDir }) {
  const modules = await loadPi(piRoot);
  const { tui: T, pi, themes, themeController, keys, logo, hints } = modules, { theme } = themes;
  const agentDir = pi.getAgentDir(), settings = pi.SettingsManager.create(process.cwd(), agentDir);
  let messageUser = false;
  try { messageUser = readJsonSync(join(agentDir, 'settings.json'), {}, true)?.['pi-agents']?.messageUser === true; } catch {}
  themes.initTheme(settings.getTheme());
  T.setCapabilityOverrides(settings.getTerminalCapabilityOverrides());
  const keybindings = keys.KeybindingsManager.create(agentDir);
  T.setKeybindings(keybindings);
  const detach = hints.keyText('app.suspend'), isDetach = detachMatcher(T, keybindings);
  const terminal = new T.ProcessTerminal(), ui = new T.TuiMainScreen(terminal);
  const themeSync = new themeController.InteractiveThemeController(ui, {
    getSettingsManager: () => settings, showError: m => say(m, 'error'), onChanged: () => ui.requestRender(true),
  });
  const env = Object.fromEntries(Object.entries(process.env).filter(e => e[1] !== undefined));
  let sessions = [], stream, connected = false, quitting = false, layout, selectedKey, top = 0, notice, modal, pane, picked, lastCtrlC = 0, finish, mode = { kind: 'list' }, previewToken = 0;
  const sending = new Map();
  const trunc = (l, w) => T.truncateToWidth(l, w);

  const mention = s => {
    if (s.name && !/\s/.test(s.name)) return s.name;
    return shortOf(s, sessions);
  };
  const named = s => `"${labelOf(s, sessions)}"`;
  const say = (text, color = 'dim') => { notice = text && theme.fg(color, `${{ warning: 'Warning: ', error: 'Error: ' }[color] ?? ''}${text}`); ui.requestRender(); };

  function rows() {
    if (layout?.sessions === sessions) return layout;
    const list = [], sorted = sessions.map(s => ({ s, t: timeOf(s) })).sort((a, b) => b.t - a.t).map(e => e.s);
    for (const [state, title, note] of GROUPS) {
      const members = sorted.filter(s => stateOf(s) === state).sort((a, b) => !a.main - !b.main);
      if (list.length) list.push({ gap: true });
      list.push({ header: title });
      if (!members.length) list.push({ note });
      for (const session of members) list.push({ key: session.id, session });
    }
    return layout = { sessions, list, choices: list.filter(r => r.key) };
  }
  const selectable = () => rows().choices;
  const selected = () => { const c = selectable(); return c.find(r => r.key === selectedKey) ?? c[0]; };
  const move = step => {
    const c = selectable(); if (!c.length) return;
    selectedKey = c[Math.min(c.length - 1, Math.max(0, Math.max(0, c.findIndex(r => r.key === selected()?.key)) + step))].key;
    ui.requestRender();
  };
  const selectNeighbor = id => {
    const c = selectable(), i = c.findIndex(r => r.key === id);
    selectedKey = (c[i + 1] ?? c[i - 1])?.key;
  };

  function renderRow({ session: s }, isSel, w) {
    const icon = s.status === 'working' ? theme.fg('accent', SPINNER[Math.floor(Date.now() / 80) % SPINNER.length])
      : s.status === 'unknown' ? theme.fg('dim', '?')
      : s.status === 'blocked' ? theme.fg('warning', '●')
      : theme.fg(s.attention === 'failed' ? 'error' : s.attention === 'done' ? 'success' : 'dim', s.running ? '●' : '○');
    let act = s.status === 'working' ? (s.tool ? `running ${s.tool}` : 'working')
      : s.status === 'blocked' ? 'waiting for your answer'
      : s.status === 'unknown' ? 'open in a Pi started without pd' : s.reply ?? '';
    if (s.agents > 0) act += `${act ? ' · ' : ''}${s.agents} ${s.agents === 1 ? 'agent' : 'agents'} running`;
    const nw = Math.min(32, Math.max(12, Math.floor(w * 0.3))), fitted = T.truncateToWidth(labelOf(s, sessions), nw, '…', true);
    const name = s.main ? theme.fg('accent', fitted) : fitted;
    const right = theme.fg('dim', `  ${fmtDuration(Date.now() - timeOf(s), true).padStart(3)}`);
    const room = w - 6 - nw - T.visibleWidth(right);
    return trunc(`${isSel ? theme.fg('accent', theme.bold('❯ ')) : '  '}${icon} ${isSel ? theme.bold(name) : name}  ${room > 0 ? T.truncateToWidth(theme.fg('muted', act), room, '…', true) : ''}${right}`, w);
  }

  function header(w) {
    const counts = GROUPS.map(([st, t]) => `${sessions.filter(s => stateOf(s) === st).length} ${t.toLowerCase()}`).join(' · ');
    const title = `${theme.bold('Pi Agents')}${theme.fg('dim', ` · ${connected ? counts : 'connecting…'}`)}`;
    const k = pane ? [
      hints.keyHint('app.tools.expand', 'attach'),
      hints.rawKeyHint(['lineUp', 'halfPageUp', 'pageUp', 'lineDown', 'halfPageDown', 'pageDown'].map(n => hints.keyText(`tui.altScreen.${n}`)).filter(Boolean).join('/'), 'scroll'),
      hints.rawKeyHint([detach, hints.keyText('tui.select.cancel')].filter(Boolean).join('/'), 'close'),
    ] : [
      hints.keyHint('tui.select.confirm', 'attach'), hints.keyHint('app.suspend', 'quit'), hints.rawKeyHint('space', 'preview'),
      hints.rawKeyHint('ctrl+x', 'stop'), hints.keyHint('app.session.delete', 'remove'), hints.rawKeyHint('@', 'message'), hints.rawKeyHint('/', 'commands'),
    ];
    const [first, second] = logo.supportsPiLogo() ? logo.piLogoLines().map(l => `${l} `) : [`${logo.piWordmark()} `, ''];
    return [trunc(` ${first}${title}`, w), trunc(` ${second}${k.join(theme.fg('muted', ' · '))}`, w)];
  }

  const editor = new T.Editor(ui, themes.getEditorTheme());
  editor.focused = true;
  editor.onSubmit = text => { void submit(text.trim()); if (pane) editor.setText(pane.mention); };
  editor.setAutocompleteProvider({
    async getSuggestions(lines, line, col) {
      const before = line === 0 ? lines[0].slice(0, col) : '';
      if (!/^\/\S*$/.test(before)) return null;
      const items = COMMANDS.filter(i => i.value.startsWith(before));
      return items.length ? { items, prefix: before } : null;
    },
    applyCompletion(lines, line, col, item, prefix) {
      const start = col - prefix.length, text = `${item.value} `;
      return { lines: lines.with(line, lines[line].slice(0, start) + text + lines[line].slice(col)), cursorLine: line, cursorCol: start + text.length };
    },
  });

  const root = {
    invalidate() { editor.invalidate(); pane?.invalidate(); },
    render(w) {
      if (modal) return modal.render(w);
      const lines = ['', ...header(w), ''], input = ['', notice ? trunc(` ${notice}`, w) : '', ...editor.render(w)], { list } = rows();
      const space = terminal.rows - lines.length - input.length;
      const prev = pane?.render(w, Math.max(5, space - Math.min(list.length, Math.floor(space / 3)))) ?? [];
      const cur = selected()?.key, h = Math.max(3, terminal.rows - lines.length - prev.length - input.length);
      const idx = Math.max(0, list.findIndex(r => r.key === cur)), anchor = list[idx - 1]?.header ? idx - 1 : idx;
      if (anchor < top || idx >= top + h) top = anchor - Math.floor(h / 2);
      top = Math.max(0, Math.min(top, list.length - h));
      const vis = list.slice(top, top + h);
      for (const r of vis) lines.push(r.gap ? '' : r.header ? trunc(theme.bold(r.header), w) : r.note ? trunc(theme.fg('dim', `  ${r.note}`), w) : renderRow(r, r.key === cur, w));
      return [...lines, ...prev, ...Array(h - vis.length).fill(''), ...input];
    },
    handleInput(data) {
      const empty = ['', pane?.mention].includes(editor.getText());
      if (isDetach(data)) return void (pane ? pane.close() : quit());
      if (mode.kind !== 'list' || pane?.handleInput(data, empty)) return;
      if (keybindings.matches(data, 'app.clear')) {
        if (!empty) return editor.setText(pane?.mention ?? '');
        if (Date.now() - lastCtrlC < 1000) return void quit();
        lastCtrlC = Date.now(); return say(`Press ${hints.keyText('app.clear')} again to quit`);
      }
      if (T.matchesKey(data, 'ctrl+x')) {
        const s = selected()?.session;
        if (!['working', 'blocked'].includes(s?.status) || !stream) return say('The selected Session is not working.');
        stream.send({ type: 'interrupt', id: s.id }); return say(`Stopping ${named(s)}…`);
      }
      if (empty && keybindings.matches(data, 'app.session.delete')) return void remove(selected()?.session);
      if (pane) { const before = editor.getText(); editor.handleInput(data); if (pane && !editor.getText().startsWith(pane.mention)) editor.setText(before); return; }
      if (empty && keybindings.matches(data, 'tui.select.cancel')) return void quit();
      if (empty && keybindings.matches(data, 'tui.select.up')) return move(-1);
      if (empty && keybindings.matches(data, 'tui.select.down')) return move(1);
      if (empty && keybindings.matches(data, 'tui.select.confirm')) return void (selected() && openSession(selected().session));
      if (empty && T.matchesKey(data, 'space')) return void preview(selected()?.session);
      if (empty && data === '@') return pick(s => {
        picked = { session: s, mention: `@${mention(s)} ` };
        if (sessions.some(o => o.id === s.id)) selectedKey = s.id;
        editor.setText(picked.mention);
      });
      editor.handleInput(data);
    },
  };

  async function connect() {
    while (!quitting) {
      try {
        await ensureDaemon(paths, { sessionDir });
        stream = await openStream(paths.daemon, { action: 'stream', role: 'workbench' }, {
          onMessage: m => { if (m?.type === 'sessions' && Array.isArray(m.sessions)) { sessions = m.sessions; pane?.sync(); ui.requestRender(); } },
          onClose: () => { stream = undefined; connected = false; ui.requestRender(); if (!quitting) void connect(); },
        });
        connected = true; ui.requestRender(); return;
      } catch (e) { say(`Cannot reach the daemon: ${e.message}`, 'error'); await delay(1000); }
    }
  }

  async function attachTo(socket, id) {
    mode = { kind: 'attached', id }; ui.stop();
    let res;
    try { res = await attach(socket, { isDetach, drainInput: false }); }
    finally { process.stdout.write(ALT_SCREEN); ui.start(); ui.requestRender(true); }
    say(res.reason === 'exited' ? 'Pi exited.' : res.reason === 'closed' ? `The host stopped unexpectedly. See ${paths.hostLog}` : res.reason === 'takeover' ? 'Attached in another terminal.' : '', res.reason === 'closed' ? 'error' : 'dim');
  }

  async function openSession(s) {
    if (mode.kind !== 'list') return;
    mode = { kind: 'opening', id: s.id };
    stream?.send({ type: 'show', id: s.id });
    try {
      await sending.get(s.id);
      const match = h => h.session?.id === s.id, hosted = (await settledHosts(paths, match)).find(match);
      if (hosted) return await attachTo(hosted.socket, s.id);
      if (s.running || s.status === 'unknown') return say(`${named(s)} is open in a Pi started without pd. Quit it there, then open it here.`, 'warning');
      say(`Starting ${named(s)}…`);
      await attachTo(await startHost(paths, { pi: executable, args: ['--session', s.sessionFile], cwd: s.cwd, cols: process.stdout.columns, rows: process.stdout.rows, waitForTerminal: true }), s.id);
    } catch (e) { say(e.message, 'error'); } finally { mode = { kind: 'list' }; }
  }

  async function remove(s) {
    if (!s || !stream) return;
    if (s.running) {
      const host = s.status === 'idle' && (await listHosts(paths)).find(h => h.session?.id === s.id);
      if (!host || host.attached) return say(`Quit ${named(s)} before removing it.`, 'warning');
      say(`Quitting ${named(s)}…`);
      process.kill(host.pid, 'SIGTERM');
      for (let w = 0; alive(host.pid); w += 100) { if (w >= 5000) return say(`${named(s)} did not quit; attach it to see why.`, 'warning'); await delay(100); }
    } else if (s.status !== 'idle') return say(`Quit ${named(s)} before removing it.`, 'warning');
    if (!stream) return;
    stream.send({ type: 'hide', id: s.id });
    selectNeighbor(s.id);
    sessions = sessions.filter(o => o.id !== s.id);
    if (pane?.session.id === s.id) pane.close();
    say(`Removed ${named(s)}; /resume brings it back.`);
  }

  async function preview(session) {
    if (!session?.sessionFile) return;
    const token = ++previewToken, finishedAt = () => sessions.find(o => o.id === session.id)?.finishedAt;
    let messages, shownAt = finishedAt();
    try { messages = await branchMessages(pi, session.sessionFile); } catch (e) { if (token === previewToken) say(e.message, 'error'); return; }
    if (token !== previewToken || quitting || mode.kind !== 'list' || !sessions.some(o => o.id === session.id)) return;
    pane?.close();
    selectedKey = session.id;
    const isWorking = () => ['working', 'blocked'].includes(sessions.find(o => o.id === session.id)?.status ?? session.status);
    let busy = isWorking(), viewport, scroll = 0, page = 1, timer, reading, stale, closed, scrolled, hideBar;
    const show = () => conversation(modules, messages, { outputPad: settings.getOutputPad(), working: busy, toUser: messageUser && !!session.main });
    let body = show();
    const border = themes.getEditorTheme().borderColor;
    const changed = () => { if (!timer) timer = setTimeout(refresh, 1000); else if (reading) stale = true; };
    const refresh = async () => {
      reading = true; const at = finishedAt(); let latest;
      try { latest = await branchMessages(pi, session.sessionFile); } catch (e) { say(e.message, 'error'); }
      reading = false; timer = undefined;
      if (closed) return;
      if (latest) { messages = latest; shownAt = at; body = show(); ui.requestRender(); }
      if (stale) { stale = false; changed(); }
    };
    const watcher = watch(session.sessionFile, changed);
    const close = () => {
      closed = true; watcher.close();
      const cur = sessions.find(o => o.id === session.id);
      if (stream && cur?.attention && cur.finishedAt === shownAt) {
        stream.send({ type: 'see', id: session.id, at: shownAt });
        const seen = { ...cur, attention: undefined };
        if (stateOf(seen) !== stateOf(cur)) selectNeighbor(session.id);
        sessions = sessions.map(o => o === cur ? seen : o);
      }
      clearTimeout(timer); clearTimeout(hideBar);
      if (editor.getText() === pane?.mention) editor.setText('');
      pane = undefined; ui.requestRender(true);
    };
    pane = {
      session, mention: `@${mention(session)} `, close,
      sync() { if (finishedAt() !== shownAt) { if (reading) stale = true; else { clearTimeout(timer); timer = setTimeout(refresh); } } },
      invalidate() { viewport = undefined; body.invalidate(); },
      render(w, max) {
        if (busy !== isWorking()) { busy = !busy; body = show(); }
        const topBar = ['', border('─'.repeat(w))], bar = w > 1 ? settings.getFullscreenScrollbar() : 'hidden', bw = bar === 'always' ? w - 1 : w;
        if (viewport?.body !== body || viewport.width !== bw) {
          const lines = body.render(bw); let first = 0;
          while (first < lines.length && !T.stripTerminalSequences(lines[first]).trim()) first++;
          viewport = { body, width: bw, lines, first };
        }
        const { lines, first } = viewport, len = lines.length - first;
        page = Math.max(1, max - 2);
        scroll = Math.min(scroll, Math.max(0, len - page));
        const end = len - scroll, start = Math.max(0, end - page), shown = lines.slice(first + start, first + end);
        if (bar !== 'always' && !(bar === 'auto' && scrolled && len > page)) return [...topBar, ...shown];
        const track = shown.length, size = Math.max(Math.min(2, track), Math.min(track, Math.round(track * track / len)));
        const off = len === track ? 0 : Math.round(start / (len - track) * (track - size));
        return [...topBar, ...shown.map((l, r) => `${T.truncateToWidth(l, w - 1, '', true)}${r >= off && r < off + size ? theme.fg('scrollbarThumb', '┃') : theme.fg('scrollbarTrack', '│')}`)];
      },
      handleInput(data, empty) {
        if (keybindings.matches(data, 'app.tools.expand') || (empty && keybindings.matches(data, 'tui.select.confirm'))) return close(), void openSession(session), true;
        if (!empty && keybindings.matches(data, 'tui.select.cancel')) return editor.setText(pane.mention), true;
        if (keybindings.matches(data, 'tui.select.cancel') || (empty && (T.matchesKey(data, 'space') || keybindings.matches(data, 'app.clear')))) return close(), true;
        const half = Math.max(1, Math.floor(page / 2));
        const steps = { lineUp: 1, lineDown: -1, halfPageUp: half, halfPageDown: -half, pageUp: page - 1, pageDown: 1 - page, top: Infinity, bottom: -Infinity };
        const act = Object.keys(steps).find(n => keybindings.matches(data, `tui.altScreen.${n}`));
        const step = empty && keybindings.matches(data, 'tui.select.up') ? 1 : empty && keybindings.matches(data, 'tui.select.down') ? -1 : act ? steps[act] : 0;
        if (!step) return false;
        scroll = Math.max(0, scroll + step); scrolled = true;
        clearTimeout(hideBar); hideBar = setTimeout(() => { scrolled = false; ui.requestRender(); }, 1000);
        ui.requestRender(); return true;
      },
    };
    pane.sync(); editor.setText(pane.mention); ui.requestRender(true);
  }

  function pick(onPick) {
    const { SessionManager, SessionSelectorComponent } = pi, configured = sessionDir === join(agentDir, 'sessions') ? undefined : sessionDir;
    const closeModal = () => { modal = undefined; ui.setFocus(root); ui.requestRender(true); };
    const selector = new SessionSelectorComponent(
      (p, s) => SessionManager.list(process.cwd(), configured, p, s),
      (p, s) => configured ? SessionManager.listAll(configured, p, s) : SessionManager.listAll(p, s),
      async file => {
        closeModal();
        const known = sessions.find(s => s.sessionFile && canonicalPath(s.sessionFile) === canonicalPath(file));
        if (known) return onPick(known);
        try { const h = JSON.parse((await readFile(file, 'utf8')).split('\n', 1)[0]); onPick({ id: h.id, cwd: h.cwd, sessionFile: file }); }
        catch (e) { say(e.message, 'error'); }
      }, closeModal, quit, () => ui.requestRender(), { keybindings },
    );
    selector.getSessionList().onToggleScope?.();
    selector.getSessionList().onToggleSort?.();
    modal = selector; ui.setFocus(selector); ui.requestRender(true);
  }

  async function submit(text) {
    if (!text) return;
    editor.addToHistory(text);
    if (text === '/quit') return quit();
    if (text === '/resume') return pick(s => void openSession(s));
    if (text.startsWith('@')) {
      const target = pane ?? picked;
      if (!target || !`${text} `.startsWith(target.mention)) return say('Press @ on an empty input to choose a Session.', 'warning');
      const body = text.slice(target.mention.length).trim();
      if (!body) return;
      const s = target.session;
      say(`Sending to ${named(s)}…`);
      const pending = sendViaDaemon(paths, { id: randomUUID(), user: true, recipient: s.id, body }, { sessionDir, launch: { command: executable, args: [], env } });
      const settled = pending.then(() => {}, () => {});
      sending.set(s.id, settled);
      void settled.then(() => { if (sending.get(s.id) === settled) sending.delete(s.id); });
      try { await pending; say(`Sent to ${named(s)}.`); } catch (e) { say(sendFailure(named(s), e), 'error'); }
      return;
    }
    try { await startHost(paths, { pi: executable, args: [text], cwd: process.cwd(), cols: process.stdout.columns, rows: process.stdout.rows }); say('Started a new Session.'); }
    catch (e) { say(e.message, 'error'); }
  }

  async function quit() {
    if (quitting) return;
    quitting = true; stream?.close(); themeSync.disableAutoSync(); ui.stop();
    process.stdin.setRawMode(true); process.stdin.resume();
    await drain(process.stdin, process.stdout);
    process.stdin.setRawMode(false); process.stdin.pause();
    process.stdout.write(`${MAIN_SCREEN}${styleText('dim', 'Sessions keep running. To reopen:')} pd agents\n`);
    finish();
  }

  ui.addChild(root); ui.setFocus(root); process.stdout.write(ALT_SCREEN); ui.start(); themeSync.applyFromSettings();
  let tick = 0;
  setInterval(() => { if (++tick % 125 === 0 || sessions.some(s => s.status === 'working')) ui.requestRender(); }, 80).unref();
  void connect();
  await new Promise(r => { finish = r; });
}
