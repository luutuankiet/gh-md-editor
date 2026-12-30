// Chats of the right panel as tmux sessions on the user's default tmux socket,
// so they outlive this server and other tools on the host can open them too.
//
// Everything a chat is lives in tmux itself: session options (@gmd_*) say who
// started it, and Claude Code's own registry says which conversation it runs.
// Nothing is kept here that a restart would lose.
//
// Targets are ids tmux hands out ($3, %5) or `=name:`. A bare name matches by
// prefix, so `ful` would find `full`.
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PREFIX = 'tmux:';
const SEP = '|_|';
const NAME_MAX = 40;
const FIND_AGAIN_MS = 60_000;
const POLL_MS = 3000;
const WATCHED_FOR_MS = 10_000;
const FIRST_SIZE_WAIT_MS = 500;
const COLS = 120;
const ROWS = 40;
const BIN_FOLDERS = ['/opt/homebrew/bin', '/usr/local/bin', '/opt/local/bin', '/usr/bin'];
// The first call may start the tmux server, whose environment every later
// session on the host inherits. TMUX_TMPDIR stays: it picks the default socket.
const LEAKY = /^(CC_WEB_|GMD_|GH_MD_|CLAUDE|ANTHROPIC_|PAIR_PROGRAMMING_|TMUX(?!_TMPDIR$)|npm_)/;
const NO_SERVER = /no server running|error connecting to .*\((No such file or directory|Connection refused)\)|^no sessions/im;
export const SCROLL_KEYS = { up: '\x1b[5~', down: '\x1b[6~', end: '\x1b[1;5F' };
// Programs too common for their name to say "this is a chat".
const GENERIC = new Set(['node', 'bun', 'deno', 'npx', 'python', 'python3', 'sh', 'bash', 'zsh', 'fish', 'env', 'exec', 'sudo']);

// One pane per row. The free-text fields come last.
const FIELDS = {
  name: 'session_name', sid: 'session_id', created: 'session_created', attached: 'session_attached',
  pane: 'pane_id', pid: 'pane_pid', tty: 'pane_tty', dead: 'pane_dead', deadStatus: 'pane_dead_status',
  started: '?pane_start_command,1,', hidden: '@cc_web_hidden', origin: '@gmd_origin', claude: '@gmd_claude',
  command: 'pane_current_command', cwd: 'session_path', exercise: '@gmd_exercise',
};
const FORMAT = Object.values(FIELDS).map((f) => `#{${f}}`).join(SEP);

export class ChatError extends Error {
  constructor(status, message, extra = {}) { super(message); this.status = status; this.extra = extra; }
}

export const isTmuxId = (id) => typeof id === 'string' && id.startsWith(PREFIX);
const nameOf = (id) => id.slice(PREFIX.length);

// cc-web's rule for a session name, plus no leading dash.
export const cleanName = (text) => String(text ?? '').trim().replace(/[^\w-]/g, '_').replace(/^-+/, '').slice(0, NAME_MAX);
// Cut the base, never the suffix: it is what tells two chats apart.
const withSuffix = (base, suffix) => base.slice(0, NAME_MAX - suffix.length) + suffix;
// tmux reads a final `;` as the end of its own command.
const escapeEnd = (text) => String(text).replace(/;$/, '\\;');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const bareTty = (tty) => String(tty ?? '').replace(/^\/dev\//, '');

function run(file, args, options) {
  return new Promise((resolve) => {
    execFile(file, args, { encoding: 'utf8', timeout: 5000, maxBuffer: 4 << 20, ...options }, (error, stdout, stderr) => {
      resolve({ error, stdout, stderr: String(stderr).trim() || (error ? error.message : '') });
    });
  });
}

/**
 * @param deps.pty            node-pty, or null
 * @param deps.chatEnv        (id) => the variables a chat gets, without secrets
 * @param deps.programs       async () => the program names of the chat commands
 * @param deps.serverPids     () => pids of the live gh-md-editor servers on this host
 * @param deps.broadcast      (event) => sends it to every open page
 * @param deps.graceMs        how long a hung-up chat has before it is killed
 */
export function createTmuxChats({ pty, chatEnv, programs, serverPids, broadcast, graceMs }) {
  const socket = process.env.GMD_TMUX_SOCKET; // tests only
  const supervisor = process.env.CC_WEB_SUPERVISOR_SESSION || 'cc-web-svc';
  const baseArgs = ['-u', ...(socket ? ['-L', socket] : [])];
  const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !LEAKY.test(key)));

  // --- the tmux program ------------------------------------------------------
  let found = null; // {bin, version} | {reason}
  let foundAt = 0;

  async function findTmux() {
    if (found?.bin || (found && Date.now() - foundAt < FIND_AGAIN_MS)) return found;
    foundAt = Date.now();
    const candidates = process.env.TMUX_BIN ? [process.env.TMUX_BIN] : ['tmux', ...BIN_FOLDERS.map((dir) => path.join(dir, 'tmux'))];
    found = { reason: 'tmux is not installed on this host' };
    for (const bin of candidates) {
      const { error, stdout } = await run(bin, ['-V'], { env: cleanEnv() });
      if (error) continue;
      const version = stdout.trim().replace(/^tmux\s+/, '');
      const [, major, minor] = version.match(/(\d+)\.(\d+)/) ?? [];
      if (major && Number(major) * 100 + Number(minor) < 302) {
        found = { reason: `tmux ${version} is too old: 3.2 or newer is needed` };
        continue;
      }
      return (found = { bin, version });
    }
    return found;
  }

  async function tmux(...args) {
    const { bin, reason } = await findTmux();
    if (!bin) return { ok: false, out: '', err: reason };
    const { error, stdout, stderr } = await run(bin, [...baseArgs, ...args], { env: cleanEnv() });
    if (error?.code === 'ENOENT') found = null;
    return { ok: !error, out: stdout, err: stderr };
  }

  // --- what runs where -------------------------------------------------------
  // Claude Code's registry, one <pid>.json per running session. It is not a
  // documented format, so anything unreadable is skipped, never an error.
  async function registryRecords() {
    const dir = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'sessions');
    const files = (await fs.readdir(dir).catch(() => [])).filter((name) => /^\d+\.json$/.test(name) && isAlive(parseInt(name, 10)));
    const records = await Promise.all(files.map(async (name) => {
      const pid = parseInt(name, 10);
      try {
        const record = JSON.parse(await fs.readFile(path.join(dir, name), 'utf8'));
        if (typeof record.sessionId !== 'string' || !(await sameProcess(pid, record.procStart))) return null;
        return { pid, sessionId: record.sessionId };
      } catch { return null; }
    }));
    return records.filter(Boolean);
  }

  // A pid is reused after a while. Where /proc exists, the start time tells.
  async function sameProcess(pid, procStart) {
    if (process.platform !== 'linux' || !/^\d+$/.test(String(procStart ?? ''))) return true;
    const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8').catch(() => '');
    const startTime = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    return !startTime || startTime === String(procStart);
  }

  async function ttysOf(pids) {
    if (pids.length === 0) return new Map();
    const { stdout } = await run('ps', ['-o', 'pid=,tty=', '-p', pids.join(',')]);
    const rows = stdout.split('\n').map((line) => line.trim().split(/\s+/)).filter((row) => row.length === 2 && !row[1].startsWith('?'));
    return new Map(rows.map(([pid, tty]) => [Number(pid), bareTty(tty)]));
  }

  const endedText = new Map(); // pane id → its last lines, which no longer change
  async function lastLines(pane) {
    if (!endedText.has(pane)) {
      const { out } = await tmux('capture-pane', '-p', '-S', '-20', '-t', pane);
      const lines = out.split('\n').map((line) => line.trimEnd()).filter((line) => line && !/^Pane is dead/.test(line));
      endedText.set(pane, lines.slice(-20).join('\n'));
    }
    return endedText.get(pane);
  }

  // One session from its panes: what it is, and which pane holds the chat.
  async function describe(panes, known) {
    const [first] = panes;
    const live = panes.filter((p) => p.dead !== '1');
    const sessionIdOf = (p) => known.byTty.get(bareTty(p.tty)) ?? null;
    const isOurs = !!first.origin;
    const withRecord = live.find(sessionIdOf);
    const chatPane = withRecord ?? live.find((p) => known.programs.has(p.command)) ?? (isOurs ? live.find((p) => p.started) : null);
    const pane = chatPane ?? live[0] ?? first;
    const state = chatPane ? 'running' : live.length > 0 ? 'idle' : 'ended';
    return {
      id: PREFIX + first.name, name: first.name, sid: first.sid, created: Number(first.created),
      viewers: Number(first.attached), panes: panes.length, pane: pane.pane, pid: Number(pane.pid),
      pids: panes.map((p) => Number(p.pid)), cwd: first.cwd, exercise: first.exercise || null,
      resume: (withRecord && sessionIdOf(withRecord)) || first.claude || null,
      startedOn: first.claude || null, // `resume` differs after a /clear or a /resume in it
      origin: ['grading', 'panel'].includes(first.origin) ? first.origin : 'elsewhere',
      state, ended: state === 'ended' ? { status: pane.deadStatus === '' ? null : Number(pane.deadStatus), text: await lastLines(pane.pane) } : null,
      isChat: isOurs || !!chatPane,
      hidden: first.hidden === '1',
      // The supervisor of cc-web, or a terminal that a server like this one runs in.
      excluded: first.name === supervisor || panes.some((p) => known.serverTtys.has(bareTty(p.tty))),
    };
  }

  let cached = { ok: false, reason: 'not read yet', sessions: [], records: [] };
  let scans = 0;
  let cachedScan = 0;

  // A fresh look at tmux. Never shared with a caller that asked earlier: the
  // resume lock depends on seeing what was created just before.
  async function refresh() {
    const scan = ++scans;
    const next = await read();
    if (scan > cachedScan) { cached = next; cachedScan = scan; }
    return next;
  }

  async function read() {
    const [listing, records, names] = await Promise.all([tmux('list-panes', '-a', '-F', FORMAT), registryRecords(), programs()]);
    const servers = [process.pid, ...serverPids()];
    const ttys = await ttysOf([...new Set([...servers, ...records.map((r) => r.pid)])]);
    for (const record of records) record.tty = ttys.get(record.pid) ?? null;
    const { bin, version } = found ?? {};
    if (!listing.ok && !(bin && NO_SERVER.test(listing.err))) return { ok: false, reason: listing.err, sessions: [], records };
    const known = {
      byTty: new Map(records.filter((r) => r.tty).map((r) => [r.tty, r.sessionId])),
      serverTtys: new Set(servers.map((pid) => ttys.get(pid)).filter(Boolean)),
      programs: new Set(['claude', ...names.filter((name) => !GENERIC.has(name))]),
    };
    const bySession = new Map();
    for (const line of listing.ok ? listing.out.split('\n').filter(Boolean) : []) {
      const values = line.split(SEP);
      const pane = Object.fromEntries(Object.keys(FIELDS).map((key, i) => [key, values[i] ?? '']));
      bySession.set(pane.sid, [...(bySession.get(pane.sid) ?? []), pane]);
    }
    const sessions = await Promise.all([...bySession.values()].map((panes) => describe(panes, known)));
    return { ok: true, version, serverRunning: listing.ok, sessions, records };
  }

  const listed = (state) => state.sessions.filter((s) => s.isChat && !s.hidden && !s.excluded);
  const reachable = (state, name) => state.sessions.find((s) => s.name === name && !s.excluded) ?? null;

  // --- telling open pages ----------------------------------------------------
  let watchedUntil = 0;
  let pollTimer = null;
  let told = '';
  const signature = (state) => JSON.stringify([state.ok, listed(state)]);

  function watch() {
    watchedUntil = Date.now() + WATCHED_FOR_MS;
    pollTimer ??= setInterval(async () => {
      if (Date.now() > watchedUntil) {
        clearInterval(pollTimer);
        pollTimer = null;
        return;
      }
      const now = signature(await refresh());
      if (now !== told) announce(now);
    }, POLL_MS).unref();
  }

  function announce(now) {
    told = now;
    broadcast({ t: 'chats' });
  }

  async function list() {
    const state = await refresh();
    told = signature(state);
    watch();
    return {
      tmux: state.ok ? { ok: true, version: state.version } : { ok: false, reason: state.reason },
      hidden: state.sessions.filter((s) => s.hidden && !s.excluded).length,
      chats: listed(state).map(withOurs),
    };
  }

  const withOurs = (s) => ({ ...s, ours: [...views].filter((v) => v.sid === s.sid).length });

  // --- creating --------------------------------------------------------------
  async function inService() {
    return /\.service\s*$/.test(await fs.readFile('/proc/self/cgroup', 'utf8').catch(() => ''));
  }

  // tmux's first call starts its server in the caller's cgroup, and stopping a
  // systemd unit kills that whole group. A scope of its own avoids it.
  async function newSession(args, serverRunning) {
    if (!serverRunning && (await inService())) {
      const scoped = await run('systemd-run', ['--user', '--scope', '--collect', '--quiet', '--', found.bin, ...baseArgs, ...args], { env: cleanEnv() });
      if (!scoped.error) return { ok: true, out: scoped.stdout, err: '' };
    }
    return await tmux(...args);
  }

  // → {sid} | {duplicate: true}
  async function start(name, { cwd, command, tags, env }, serverRunning) {
    const target = `=${name}:`;
    // tmux replaces a PATH given with -e by the caller's, so `env` sets it.
    const { PATH: searchPath, ...variables } = { ...chatEnv(PREFIX + name), ...env };
    const shell = os.userInfo().shell || process.env.SHELL || '/bin/bash';
    const setTags = Object.entries(tags).filter(([, value]) => value)
      .flatMap(([key, value]) => [';', 'set-option', '-t', target, `@gmd_${key}`, escapeEnd(value)]);
    const made = await newSession([
      'new-session', '-d', '-P', '-F', '#{session_id}', '-s', name, '-c', escapeEnd(cwd), '-x', String(COLS), '-y', String(ROWS),
      ...Object.entries(variables).flatMap(([key, value]) => ['-e', escapeEnd(`${key}=${value}`)]),
      ...(searchPath ? ['/usr/bin/env', escapeEnd(`PATH=${searchPath}`)] : []), shell, '-lc', escapeEnd(command),
      ...setTags,
      ';', 'set-option', '-w', '-t', target, 'remain-on-exit', 'failed',
      ';', 'set-option', '-t', target, 'detach-on-destroy', 'on',
    ], serverRunning);
    if (made.ok) return { sid: made.out.trim() };
    if (/duplicate session/.test(made.err)) return { duplicate: true };
    throw new ChatError(500, `tmux could not start the chat: ${made.err}`);
  }

  const locks = new Map(); // claude session id → the last start queued for it
  async function oneAtATime(key, work) {
    if (!key) return await work();
    const mine = (locks.get(key) ?? Promise.resolve()).catch(() => {}).then(work);
    locks.set(key, mine);
    try { return await mine; } finally { if (locks.get(key) === mine) locks.delete(key); }
  }

  // The chat that already runs this conversation, hidden ones included.
  function runningChat(state, resume) {
    const chat = state.sessions.find((s) => !s.excluded && s.state === 'running' && s.resume === resume);
    if (chat) return chat;
    const elsewhere = state.records.find((r) => r.sessionId === resume);
    if (elsewhere) throw new ChatError(409, 'this conversation is already open in another program on this host', { code: 'running_elsewhere', pid: elsewhere.pid });
    return null;
  }

  // `typedName` is refused when taken; `baseName` gets a number instead.
  // → {chat, attached}, or null when tmux cannot be used here.
  function create({ typedName, baseName, resume, cwd, command, origin, exercise, env }) {
    return oneAtATime(resume, async () => {
      let state = await refresh();
      if (resume) {
        const chat = runningChat(state, resume);
        if (chat) return { chat: withOurs(chat), attached: true };
      }
      if (!state.ok) return null;
      if (!pty) throw new ChatError(500, 'node-pty is not installed, so a chat could not be shown');
      const typed = typedName ? cleanName(typedName) : '';
      if (typedName && !typed) throw new ChatError(400, 'this name has no usable character', { field: 'name' });
      if (typed === supervisor) throw new ChatError(400, `${supervisor} is reserved`, { field: 'name' });
      // What an earlier failed run of the same conversation left on screen.
      for (const old of resume ? state.sessions.filter((s) => s.state === 'ended' && s.resume === resume && !s.excluded) : []) await tmux('kill-session', '-t', old.sid);

      const suffix = resume ? `-${resume.slice(0, 8)}` : '';
      const base = withSuffix(cleanName(baseName) || 'chat', suffix);
      const tags = { origin, claude: resume, exercise };
      for (let n = 1; n <= 99; n++) {
        const name = typed || (n === 1 ? base : withSuffix(base, `-${n}`));
        if (name === supervisor) continue;
        const made = await start(name, { cwd, command, tags, env }, state.serverRunning);
        state = await refresh();
        if (made.sid) {
          const chat = state.sessions.find((s) => s.sid === made.sid);
          if (!chat) throw new ChatError(502, 'the chat ended as soon as it started');
          announce(signature(state));
          return { chat: withOurs(chat), attached: false };
        }
        // Another server on this host may have started this conversation just now.
        const chat = resume && runningChat(state, resume);
        if (chat) return { chat: withOurs(chat), attached: true };
        if (typed) {
          const holder = listed(state).find((s) => s.name === name);
          throw new ChatError(409, `a session named ${name} already exists`, { code: 'name_taken', field: 'name', id: holder?.id ?? null });
        }
      }
      throw new ChatError(409, `every name from ${base} to ${base}-99 is taken`, { code: 'name_taken', field: 'name', id: null });
    });
  }

  // --- ending ----------------------------------------------------------------
  // `created` guards against a name that was reused since the page listed it.
  async function kill(id, created) {
    const state = await refresh();
    const s = state.sessions.find((x) => x.id === id);
    if (!s) throw new ChatError(404, 'no such chat');
    if (s.excluded) throw new ChatError(403, 'this session runs a server');
    if (created && Number(created) !== s.created) throw new ChatError(409, 'another session has this name now', { code: 'changed' });
    // A plain session of the user's is only ended by a page that listed it as a chat.
    if (!s.isChat && !created) throw new ChatError(404, 'no such chat');
    const { ok, err } = await tmux('kill-session', '-t', s.sid);
    if (!ok && !/can't find session/.test(err)) throw new ChatError(500, err);
    setTimeout(() => { for (const pid of s.pids) void run('pkill', ['-KILL', '-s', String(pid)]); }, graceMs);
    announce(signature(await refresh()));
  }

  // --- viewing ---------------------------------------------------------------
  // One attached tmux client per open view. Closing it leaves the chat alone.
  const views = new Set();

  async function find(id) {
    return isTmuxId(id) ? reachable(await refresh(), nameOf(id)) : null;
  }

  function attach(ws, id) {
    const send = (frame) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame)); };
    const view = { ws, id, sid: null, client: null, closed: false };
    let size = null;
    let gotSize = () => {};
    const firstSize = new Promise((resolve) => { gotSize = resolve; setTimeout(resolve, FIRST_SIZE_WAIT_MS); });
    let typedEarly = '';
    let scrolling = Promise.resolve();

    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (msg.t === 'd' && typeof msg.d === 'string') {
        if (view.client) view.client.write(msg.d);
        else typedEarly += msg.d;
      } else if (msg.t === 'r' && Number.isInteger(msg.cols) && Number.isInteger(msg.rows)) {
        size = { cols: Math.max(2, msg.cols), rows: Math.max(1, msg.rows) };
        try { view.client?.resize(size.cols, size.rows); } catch { /* it just ended */ }
        gotSize();
      } else if (msg.t === 'scroll' && Object.hasOwn(SCROLL_KEYS, msg.to)) {
        scrolling = scrolling.then(() => scroll(id, msg.to)).catch(() => {});
      }
    });
    ws.on('close', () => close(view));

    void (async () => {
      const [s] = await Promise.all([find(id), firstSize]);
      if (view.closed) return;
      if (!s || s.state === 'ended' || !pty) {
        send({ t: 'x', code: s?.ended?.status ?? 0, signal: 0 });
        return ws.close();
      }
      // With this off, ending the chat would move the view into another session.
      await tmux('set-option', '-t', `${s.sid}:`, 'detach-on-destroy', 'on');
      if (view.closed) return;
      view.sid = s.sid;
      const { cols, rows } = size ?? { cols: 80, rows: 24 };
      // -T lets links and copies through without changing the user's tmux settings;
      // -E keeps this server's environment out of the session's.
      view.client = pty.spawn(found.bin, [...baseArgs, '-T', 'hyperlinks,clipboard,256,RGB', 'attach-session', '-E', '-t', s.sid], {
        name: 'xterm-256color', cols, rows, cwd: os.homedir(), env: { ...cleanEnv(), TERM: 'xterm-256color' },
      });
      views.add(view);
      view.client.onData((d) => send({ t: 'd', d }));
      view.client.onExit(async () => {
        views.delete(view);
        if (view.closed) return;
        // The exit code is 0 for a detach and for an ended chat alike.
        const still = (await tmux('has-session', '-t', s.sid)).ok;
        send({ t: 'x', code: 0, signal: 0, ...(still ? { detached: true } : {}) });
        ws.close();
      });
      if (typedEarly) view.client.write(typedEarly);
    })().catch((e) => {
      console.error(`tmux chat ${id}: ${e.message}`);
      ws.close();
    });
  }

  function close(view) {
    view.closed = true;
    views.delete(view);
    try { view.client?.kill('SIGHUP'); } catch { /* already gone */ }
  }

  // Shutdown: the pages get no "ended" frame, because the chats have not.
  const closeViews = () => { for (const view of [...views]) close(view); };
  const socketsOf = (id) => [...views].filter((v) => v.id === id).map((v) => v.ws);

  // --- keys sent without a view ----------------------------------------------
  const sendBytes = (pane, text) => tmux('send-keys', '-t', pane, '-H', ...[...Buffer.from(text)].map((b) => b.toString(16).padStart(2, '0')));

  // The page always sees the alternate screen, because tmux itself uses it, so
  // only the server can tell which way of scrolling the program understands.
  async function scroll(id, to) {
    const s = cached.sessions.find((x) => x.id === id && !x.excluded) ?? (await find(id));
    if (!s) return;
    const { out } = await tmux('display-message', '-p', '-t', s.pane, '#{alternate_on} #{pane_in_mode}');
    const [alternate, inMode] = out.trim().split(' ').map((flag) => flag !== '0');
    if (alternate && !inMode) await sendBytes(s.pane, SCROLL_KEYS[to]);
    else if (to === 'up') await tmux('copy-mode', '-e', '-u', '-t', s.pane);
    else if (inMode) await tmux('send-keys', '-t', s.pane, '-X', to === 'down' ? 'page-down-and-cancel' : 'cancel');
  }

  // What copyPrompt needs: the pid on the pane's terminal, and an ordered write.
  async function promptSession(id) {
    const s = await find(id);
    if (!s || s.state === 'ended') return null;
    // Copy mode swallows every key.
    await tmux('send-keys', '-t', s.pane, '-X', 'cancel');
    let writes = Promise.resolve();
    return { pid: s.pid, pty: { write: (text) => { writes = writes.then(() => sendBytes(s.pane, text)); } } };
  }

  return {
    list, create, kill, find, attach, closeViews, socketsOf, promptSession, refresh,
    // Synchronous, for exercises.mjs: call refresh() first. Hidden ones are in it too.
    cachedChats: () => cached.sessions.filter((s) => s.isChat && !s.excluded),
  };
}
