// Moving exercises out of each repo's tmp/ into the exercise home, and back.
//
// The unit is a whole set: <project>/tmp/<date>/teaching-exercises/<set>. Git
// holds none of it, so a set is moved by one rename() on one filesystem, after
// a backup, and nothing is ever copied and deleted. Every step after the
// journal is written can be repeated: a run that was killed goes on with
// resumeRun(), and undoRun() takes a finished one back.
//
// Order: lock, checks again, backup, journal, moved.json, root.json, rename,
// opened records, conversations, ids checked, package links, empty folders.
//
// planMove() only reads. exercise-place.mjs says what the files left behind mean.
import { promises as fs, createReadStream, existsSync, readFileSync, realpathSync, statSync, constants } from 'node:fs';
import { createInterface } from 'node:readline';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { EX_ROOT, EX_SKIP, IS_DEMO, createScanner, datedRoots, inDemoSpace, pool } from './exercise-scan.mjs';
import { ignoredFolders, isIgnored } from './exercise-ignore.mjs';
import { exerciseEntrypoint } from './exercises.mjs';
import { climbingPaths } from './exercise-move-paths.mjs';
import {
  checkHome, idsOf, journalDir, linkPackages, loadMoves, lockFile, mirrorOf, movedFile, movesDir, placeOf, repointPackages,
  projectFromPath, readLock, readRoot, repoOf, rootFileOf, updateMoved, writeRoot,
} from './exercise-place.mjs';

// The first release whose server knows the exercise home. An older one would
// list the moved exercises under wrong ids and clean up their opened records.
export const FIRST_RELEASE = '0.190.0';
const RECENT_MS = 10 * 60_000;
// Claude Code shortens and hashes a conversation folder name over 200 characters.
const MAX_PATH = 200;
const SCAN = { ms: 300_000, reads: 5_000_000 };
const SAME_TIME_MS = 0.01; // utimes() keeps about a microsecond

const under = (abs, folder) => abs === folder || abs.startsWith(folder + path.sep);
const lstat = (abs) => fs.lstat(abs).catch((e) => { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null; throw e; });
const readText = (abs) => fs.readFile(abs, 'utf8').catch((e) => { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null; throw e; });
const problem = (message) => Object.assign(new Error(message), { expected: true });

function realish(abs) {
  for (let dir = abs; ; dir = path.dirname(dir)) {
    try { return path.join(realpathSync(dir), path.relative(dir, abs)); } catch { /* try the folder above */ }
    if (dir === path.dirname(dir)) return abs;
  }
}

const run = (file, args, options = {}) => new Promise((done) => {
  execFile(file, args, { timeout: 15_000, maxBuffer: 256 << 20, ...options }, (error, stdout, stderr) => done({ error, stdout: String(stdout), stderr: String(stderr) }));
});

// ---- Where things are ------------------------------------------------------

export function moveContext({ settings, configHome, homeDir = os.homedir(), onStep = async () => {} }) {
  const { home, error } = checkHome(settings?.['exercises.home'], settings, homeDir);
  return {
    settings, configHome, homeDir, home, homeError: error, onStep,
    claude: process.env.CLAUDE_CONFIG_DIR || path.join(homeDir, '.claude'),
    backups: path.join(homeDir, 'exercise-move-backup'),
    registry: path.join(process.env.GH_MD_EDITOR_HOME || path.join(homeDir, '.cache', 'gh-md-editor'), 'servers'),
  };
}

const recordFile = (ctx, exReal) => path.join(ctx.configHome, 'exercises', `${createHash('sha256').update(exReal).digest('hex').slice(0, 16)}.json`);
const chatFolder = (ctx, exReal) => path.join(ctx.claude, 'projects', exReal.replace(/[^A-Za-z0-9]/g, '-'));

const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// Read here and not through daemon.mjs, whose listing deletes stale entries.
async function runningServers(ctx) {
  const names = await fs.readdir(ctx.registry).catch(() => []);
  const rows = await Promise.all(names.filter((n) => n.endsWith('.json')).map(async (n) => {
    try { return JSON.parse(await fs.readFile(path.join(ctx.registry, n), 'utf8')); } catch { return null; }
  }));
  return rows.filter((r) => Number.isInteger(r?.pid) && r.pid > 0 && isAlive(r.pid));
}

// The IDEs that keep their list of moves in another folder than this command,
// so they would never learn of a move: started with another GH_MD_EDITOR_HOME,
// HOME or XDG_CONFIG_HOME. Only those that serve one of `places`, or a folder
// in or above one. Linux only: elsewhere the variables of a process are hidden.
const SEES_OTHER_IDES = existsSync('/proc/self/environ');
async function strangeServers(ctx, places) {
  if (!SEES_OTHER_IDES) return [];
  const ours = [realish(ctx.registry), realish(ctx.configHome)];
  const pidsIn = new Map(); // servers folder -> pids of the processes that use it
  for (const pid of (await fs.readdir('/proc')).filter((n) => /^\d+$/.test(n))) {
    const text = await fs.readFile(`/proc/${pid}/environ`, 'utf8').catch(() => '');
    const [own, home, xdg] = ['GH_MD_EDITOR_HOME', 'HOME', 'XDG_CONFIG_HOME'].map((name) => text.split('\0').find((v) => v.startsWith(`${name}=`))?.slice(name.length + 1));
    if (![own || home].some((v) => v && path.isAbsolute(v))) continue;
    const registry = realish(path.join(own || path.join(home, '.cache', 'gh-md-editor'), 'servers'));
    const config = realish(own ? path.join(own, 'config') : path.join(xdg || path.join(home, '.config'), 'gh-md-editor'));
    if (registry === ours[0] && config === ours[1]) continue;
    pidsIn.set(registry, (pidsIn.get(registry) ?? new Set()).add(Number(pid)));
  }
  const reals = places.map(realish);
  const out = [];
  for (const [registry, pids] of pidsIn) {
    for (const s of await runningServers({ registry })) {
      const root = pids.has(s.pid) && s.root ? realish(s.root) : null;
      if (root && reals.some((p) => under(p, root) || under(root, p))) out.push(s);
    }
  }
  return out;
}

function olderThan(version, first) {
  const parts = /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? '')?.slice(1).map(Number);
  if (!parts) return true;
  const want = first.split('.').map(Number);
  const at = parts.findIndex((n, i) => n !== want[i]);
  return at !== -1 && parts[at] < want[at];
}

// ---- Reading a set ---------------------------------------------------------

async function walk(dir, out = []) {
  for (const name of (await fs.readdir(dir)).sort()) {
    const abs = path.join(dir, name);
    const st = await fs.lstat(abs);
    out.push({ abs, st, link: st.isSymbolicLink(), dir: st.isDirectory() });
    if (st.isDirectory()) await walk(abs, out);
  }
  return out;
}

const signature = (entries) => entries.map((e) => `${e.abs}\0${e.st.ino}\0${e.st.size}\0${e.st.mtimeMs}`).join('\n');

// The exercise folders of a set. A shared folder beside them (`_lab`,
// node_modules) moves with the set and is not one.
async function exercisesIn(set) {
  const names = [];
  for (const e of await fs.readdir(set, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name.startsWith('.') || EX_SKIP.has(e.name)) continue;
    const abs = path.join(set, e.name);
    const inside = await fs.readdir(abs, { withFileTypes: true });
    if (inside.some((f) => f.name === '.grade') || (!e.name.startsWith('_') && await exerciseEntrypoint(abs, inside))) names.push(e.name);
  }
  return names.sort();
}

async function firstCwd(file) {
  const input = createReadStream(file, { encoding: 'utf8' });
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      let row = null;
      try { row = JSON.parse(line); } catch { continue; }
      if (typeof row?.cwd === 'string') return row.cwd;
    }
    return null;
  } finally { input.destroy(); }
}

// The conversations kept under one exercise's folder name that started in one
// of `owners`. Two exercises can share a folder name; the first cwd tells them apart.
async function chatsAt(ctx, exReal, owners) {
  const dir = chatFolder(ctx, exReal);
  const names = await fs.readdir(dir).catch(() => []);
  const out = [];
  for (const name of names.filter((n) => n.endsWith('.jsonl')).sort()) {
    const file = path.join(dir, name);
    if (!(await lstat(file))?.isFile()) continue;
    const cwd = await firstCwd(file);
    if (owners.includes(cwd)) out.push({ id: name.slice(0, -'.jsonl'.length), cwd });
  }
  return out;
}

// The other conversations of a set at `here`: started in its own folder, or in a
// subfolder of an exercise, which may be gone. `exercises` are {name, from}; their
// own chats are left out. → {rows: [{id, cwd, dir, to}], notes}, `to` is null for
// a chat that cannot follow to `there`.
async function chatsBeside(ctx, here, there, exercises) {
  const [prefix, next] = [here, there].map((s) => path.basename(chatFolder(ctx, s)));
  const isOf = (folder, key) => folder === key.slice(0, MAX_PATH) || folder.startsWith(`${key.slice(0, MAX_PATH)}-`);
  const places = [here, there, ...exercises.flatMap((e) => e.from.map((f) => path.dirname(f)))];
  const own = new Map(exercises.map((e) => [path.basename(chatFolder(ctx, path.join(here, e.name))), [path.join(here, e.name), path.join(there, e.name), ...e.from]]));
  const projects = path.join(ctx.claude, 'projects');
  const folders = (await fs.readdir(projects).catch(() => [])).filter((n) => isOf(n, prefix)).sort();
  const siblings = (await fs.readdir(path.dirname(here)).catch(() => [])).map((n) => path.join(path.dirname(here), n)).filter((s) => s !== here);
  const [rows, notes] = [[], []];
  for (const folder of folders) {
    const dir = path.join(projects, folder);
    const ofSibling = siblings.some((s) => isOf(folder, path.basename(chatFolder(ctx, s))));
    const to = Math.max(prefix.length, folder.length, next.length + folder.length - prefix.length) > MAX_PATH ? null : path.join(projects, next + folder.slice(prefix.length));
    let found = 0;
    for (const name of (await fs.readdir(dir).catch(() => [])).filter((n) => n.endsWith('.jsonl')).sort()) {
      const file = path.join(dir, name);
      if (!(await lstat(file))?.isFile()) continue;
      const cwd = await firstCwd(file);
      if (own.get(folder)?.includes(cwd)) continue;
      if (cwd === null || !places.some((p) => under(cwd, p))) {
        // `s` and `s-2` share the start of the name: that one is not lost.
        if (!ofSibling && !(cwd && existsSync(cwd))) notes.push(`the conversation ${file} stays: ${cwd ? `it started in ${cwd}, which is not in this set` : 'it does not say where it started'}`);
        continue;
      }
      found += 1;
      rows.push({ id: name.slice(0, -'.jsonl'.length), cwd, dir, to });
      if (!to) notes.push(`the conversation ${file} stays: its folder name is too long to be worked out for the new place. It started in ${cwd}`);
    }
    if (found > 0 && !own.has(folder) && await lstat(path.join(dir, 'memory'))) notes.push(`Claude's memory folder stays at ${path.join(dir, 'memory')}`);
  }
  return { rows, notes };
}

async function takenBeside(rows) {
  const out = [];
  for (const { id, to } of rows) if (to && (await lstat(path.join(to, `${id}.jsonl`)) || await lstat(path.join(to, id)))) out.push(`the conversation ${id} already exists for the new place, in ${to}`);
  return out;
}

// ---- Who is using a set ----------------------------------------------------

function ownProcesses() {
  const own = new Set([process.pid, process.ppid]);
  for (let pid = process.ppid; pid > 1;) {
    let stat;
    try { stat = readFileSync(`/proc/${pid}/stat`, 'utf8'); } catch { break; }
    pid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    own.add(pid);
  }
  return own;
}

// → [{pid, cwd, command}]. This process and those that started it are left out:
// their command line names the set because the owner typed it.
async function processes() {
  const own = ownProcesses();
  if (existsSync('/proc/self/cwd')) {
    const pids = (await fs.readdir('/proc')).filter((n) => /^\d+$/.test(n)).map(Number);
    const rows = await Promise.all(pids.filter((p) => !own.has(p)).map(async (pid) => ({
      pid,
      cwd: await fs.readlink(`/proc/${pid}/cwd`).catch(() => ''),
      command: (await fs.readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '')).replaceAll('\0', ' ').trim(),
    })));
    return rows;
  }
  const [cwds, commands] = await Promise.all([run('lsof', ['-a', '-d', 'cwd', '-Fpn'], { timeout: 60_000 }), run('ps', ['-axo', 'pid=,command='])]);
  if (!cwds.stdout || commands.error) throw problem('cannot see which processes are running (needs lsof and ps), so nothing can be moved safely');
  const rows = new Map();
  for (const line of commands.stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (m) rows.set(Number(m[1]), { pid: Number(m[1]), cwd: '', command: m[2] });
  }
  let pid = 0;
  for (const line of cwds.stdout.split('\n')) {
    if (line[0] === 'p') pid = Number(line.slice(1));
    if (line[0] === 'n' && rows.has(pid)) rows.get(pid).cwd = line.slice(1);
  }
  return [...rows.values()].filter((r) => !own.has(r.pid));
}

// Chats of the IDE that run in tmux: the tag names their exercise even when no
// process has its folder there any more.
async function taggedChats() {
  const socket = process.env.GMD_TMUX_SOCKET;
  const { stdout } = await run('tmux', [...(socket ? ['-L', socket] : []), 'list-sessions', '-F', '#{session_name}\t#{session_path}\t#{@gmd_exercise}']);
  return stdout.split('\n').filter(Boolean).map((line) => {
    const [name, cwd, exercise] = line.split('\t');
    return { name, places: [cwd, exercise].filter((p) => p && path.isAbsolute(p)) };
  });
}

const inContainer = () => existsSync('/.dockerenv') || existsSync('/run/.containerenv');

// Every container, stopped ones too: they mount the old path again when started.
// → {state: 'ok' | 'none' | 'silent', rows: [{name, sources}]}
async function containers() {
  const ids = await run('docker', ['ps', '-aq', '--no-trunc']);
  if (ids.error) return { state: ids.error.code === 'ENOENT' ? 'none' : 'silent', rows: [] };
  const list = ids.stdout.split('\n').filter(Boolean);
  if (list.length === 0) return { state: 'ok', rows: [] };
  const seen = await run('docker', ['inspect', ...list]);
  try {
    const rows = JSON.parse(seen.stdout).map((c) => ({
      name: String(c.Name ?? c.Id).replace(/^\//, ''),
      sources: [
        ...(c.Mounts ?? []).map((m) => m.Source),
        ...(c.HostConfig?.Binds ?? []).map((b) => b.split(':')[0]),
      ].filter((s) => s && path.isAbsolute(s)),
      folder: c.Config?.Labels?.['com.docker.compose.project.working_dir'] ?? '',
    }));
    // A container removed between the two calls makes inspect fail with the rest listed.
    return { state: seen.error && rows.length === 0 ? 'silent' : 'ok', rows };
  } catch { return { state: 'silent', rows: [] }; }
}

// `abs` as the docker host names it, when this runs inside a container.
const unescaped = (s) => s.replace(/\\(\d{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));

// Folders mounted at or below `set`. Whatever mounts them would put them back
// at the old path. Linux only: other systems have no such table.
function mountsIn(set) {
  let text = '';
  try { text = readFileSync('/proc/self/mountinfo', 'utf8'); } catch { return []; }
  return text.split('\n').map((line) => unescaped(line.split(' ')[4] ?? '')).filter((point) => point && under(point, set));
}

function hostPath(abs) {
  if (!inContainer()) return null;
  let best = null;
  let text = '';
  try { text = readFileSync('/proc/self/mountinfo', 'utf8'); } catch { return null; }
  for (const line of text.split('\n')) {
    const [, , , root, point] = line.split(' ').map(unescaped);
    if (point && point !== '/' && under(abs, point) && (!best || point.length > best.point.length)) best = { root, point };
  }
  return best ? path.join(best.root, path.relative(best.point, abs)) : null;
}

// Whether a folder named by Docker is in the set, by this path or the host's.
function isInSet(folder, set, translate = hostPath) {
  const host = translate(set);
  return under(folder, set) || (!!host && `${folder}/`.includes(`${host}/`));
}

// Whether a mounted folder is in the set, or holds the set and would lose it.
export function mountConflict(source, from, to, translate = hostPath) {
  if (isInSet(source, from, translate) || (under(from, source) && !under(to, source))) return true;
  const [hostFrom, hostTo] = [translate(from), translate(to)];
  if (!hostFrom) return false;
  // The mount table gives the path inside its filesystem, which can miss the
  // front part of the host's path: compare the end of the source.
  for (let dir = path.dirname(hostFrom); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    // One or two names at the end of a path say too little; the whole path does not.
    if (source === dir || (dir.split(path.sep).length > 3 && source.endsWith(dir))) return !(hostTo && under(hostTo, dir));
  }
  return false;
}

async function lookAround() {
  const [procs, chats, docker] = await Promise.all([processes(), taggedChats(), containers()]);
  return { procs, chats, docker, links: linkSearch() };
}

// Why a set cannot be renamed right now, one text per user of it.
function usersOf(set, other, around) {
  const out = [];
  for (const p of around.procs) {
    if (p.cwd && under(p.cwd, set)) out.push(`process ${p.pid} runs in it (a chat, a grading or a terminal): ${p.command.slice(0, 80)}`);
    else if (`${p.command} `.includes(`${set}/`) || `${p.command} `.includes(`${set} `)) out.push(`process ${p.pid} has it on its command line: ${p.command.slice(0, 80)}`);
  }
  for (const c of around.chats) if (c.places.some((p) => under(realish(p), set))) out.push(`the chat ${c.name} in tmux belongs to it`);
  for (const c of around.docker.rows) {
    if (c.sources.some((s) => mountConflict(s, set, other))) out.push(`the container ${c.name} mounts it (stopped ones count: remove it first)`);
    else if (c.folder && isInSet(c.folder, set)) out.push(`the container ${c.name} was started by a compose file in it`);
  }
  return out;
}

// ---- The plan --------------------------------------------------------------

async function gitState(project) {
  let dir = project;
  while (!existsSync(path.join(dir, '.git'))) {
    if (dir === path.dirname(dir)) return { repo: false };
    dir = path.dirname(dir);
  }
  const dot = path.join(dir, '.git');
  if ((await fs.lstat(dot)).isFile()) {
    const target = (await fs.readFile(dot, 'utf8')).replace(/^gitdir:\s*/, '').trim();
    if (target.includes('/worktrees/')) return { skip: 'it is in a linked git worktree' };
    if (!target.includes('/modules/')) return { skip: 'its .git file is of an unknown kind' };
  }
  const top = await run('git', ['-C', project, 'rev-parse', '--show-toplevel']);
  return top.error ? { refuse: `git cannot read the repo at ${dir}: ${top.stderr.trim().split('\n')[0]}` } : { repo: true };
}

async function deviceOf(abs) {
  for (let dir = abs; ; dir = path.dirname(dir)) {
    const st = await fs.stat(dir).catch(() => null);
    if (st) return st.dev;
    if (dir === path.dirname(dir)) return null;
  }
}

async function freeTarget(ctx, mirror, date, name, taken) {
  for (let n = 1; ; n++) {
    const dated = date ? [n === 1 ? date : `${date}-${n}`] : [];
    const to = path.join(ctx.home, mirror, ...dated, EX_ROOT, name);
    const free = !taken.has(to) && !(await lstat(to));
    if (free) return { to };
    if (!date) return { to, refuse: `${to} already exists` };
  }
}

// Reads one set: → {from, name, project, exercises, skip, to, refusals, notes, mentions}
// The links in a set that a move away from `was` breaks, one text per link. The
// set is at `at` now, which is another place than `was` once it has moved.
async function brokenLinks(entries, at, was = at) {
  const out = [];
  for (const e of entries.filter((x) => x.link)) {
    const name = path.relative(at, e.abs);
    const link = await fs.readlink(e.abs);
    const full = path.resolve(path.dirname(path.join(was, name)), link);
    const inside = under(full, was) || under(realish(full), was);
    if (path.isAbsolute(link) ? inside : !under(full, was)) out.push(`the symlink ${name} points to ${link}, which breaks when the set moves`);
  }
  return out;
}

// Every symlink in a folder, read once per plan: a repo's tmp/ can hold a
// million files, so all the reading of one plan shares one time limit.
const LINK_SEARCH_MS = 60_000;
const LINK_SKIP = new Set(['node_modules', '.git', '.venv']);
function linkSearch() {
  const known = new Map();
  let deadline = 0;
  const search = { partial: false, in: null };
  const read = async (folder, deep) => {
    deadline ||= Date.now() + LINK_SEARCH_MS;
    const links = [];
    for (let level = [folder]; level.length > 0;) {
      const below = [];
      await pool(level, 16, async (dir) => {
        if (Date.now() > deadline) { search.partial = true; return; }
        for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
          const abs = path.join(dir, e.name);
          if (e.isSymbolicLink()) links.push({ abs, target: path.resolve(dir, await fs.readlink(abs).catch(() => '')) });
          else if (deep && e.isDirectory() && !LINK_SKIP.has(e.name)) below.push(abs);
        }
      });
      level = below;
    }
    return links;
  };
  search.in = (folder, deep) => {
    const key = `${deep}${folder}`;
    if (!known.has(key)) known.set(key, read(folder, deep));
    return known.get(key);
  };
  return search;
}

// What a move away from `was` breaks and does not repair, one text each: links
// from outside and the scripts of a .venv. `at` is where the set is now, `dated`
// its place in the repo. A link that led nowhere before is left out.
async function breaksOf(ctx, { at, was, dated, entries, links }) {
  const out = [];
  const project = projectFromPath(path.join(dated, 'x'));
  const { root } = await repoOf(project);
  const rows = new Map();
  for (const [folder, deep] of [[path.join(project, 'tmp'), true], [path.join(root, 'tmp'), true], [ctx.home, true], [project, false], [root, false]]) {
    for (const l of await links.in(folder, deep)) rows.set(l.abs, l.target);
  }
  for (const [link, target] of [...rows].sort()) {
    if (under(link, at) || under(link, was)) continue;
    const inSet = [target, realish(target)].find((t) => under(t, was));
    if (inSet && existsSync(path.join(at, path.relative(was, inSet)))) out.push(`the link ${link} points to ${target} and breaks`);
  }
  if (links.partial) out.push('links from outside were not all looked for: the folders are too large');

  for (const e of entries.filter((x) => path.basename(x.abs) === 'pyvenv.cfg')) {
    const venv = path.dirname(e.abs);
    const holds = (f) => f.st.isFile() && f.st.size < 1 << 20 && (f === e || f.abs.endsWith('.pth') || ['bin', 'Scripts'].some((d) => path.dirname(f.abs) === path.join(venv, d)));
    const old = [];
    for (const f of entries.filter((x) => under(x.abs, venv) && holds(x))) if ((await fs.readFile(f.abs, 'latin1')).includes(Buffer.from(`${was}/`).toString('latin1'))) old.push(f);
    if (old.length > 0) out.push(`${path.relative(at, venv)} holds the old path in ${old.length} file${old.length === 1 ? '' : 's'}, so its scripts break; make it again after the move`);
  }
  return out;
}

async function planSet(ctx, from, { linked, around, taken, moves, accepted }) {
  const set = { from, name: path.basename(from), project: projectFromPath(path.join(from, 'x')), exercises: [], skip: null, to: null, refusals: [], notes: [], mentions: [], breaks: [] };
  const refuse = (text, canAccept = false) => {
    if (canAccept && accepted(set)) set.notes.push(`accepted: ${text}`);
    else set.refusals.push({ text, canAccept });
  };
  if (linked) return { ...set, skip: 'the set is a symlink' };
  const folders = ignoredFolders(ctx.settings['exercises.ignoredFolders'], ctx.homeDir);
  if (isIgnored(from, folders.flatMap((f) => [f, realish(f)]))) return { ...set, skip: 'it is in an ignored folder' };
  set.exercises = await exercisesIn(from);
  for (const e of await fs.readdir(from, { withFileTypes: true })) {
    if (e.isSymbolicLink() && !EX_SKIP.has(e.name) && (await fs.stat(path.join(from, e.name)).catch(() => null))?.isDirectory()) return { ...set, skip: `its folder ${e.name} is a symlink` };
  }
  if (set.exercises.length === 0) return { ...set, skip: 'no exercise in it' };
  const git = await gitState(set.project);
  if (git.skip) return { ...set, skip: git.skip };
  if (git.refuse) refuse(git.refuse);
  if (git.repo) {
    const tracked = await run('git', ['-C', from, 'ls-files', '-z', '--', '.']);
    if (tracked.error) refuse('git cannot say whether its files are tracked');
    else if (tracked.stdout) return { ...set, skip: 'git tracks files in it' };
  }

  // Where it goes.
  const repo = await repoOf(set.project);
  const mirror = mirrorOf(path.join(repo.root, repo.within), ctx.home, realish(ctx.homeDir));
  const holder = path.dirname(path.dirname(from));
  const dated = path.dirname(path.dirname(holder)) === set.project;
  const target = await freeTarget(ctx, mirror, dated ? path.basename(holder) : null, set.name, taken);
  set.to = target.to;
  set.dated = dated;
  set.repo = mirror === '_no-repo' ? { root: '', within: '' } : repo;
  if (target.refuse) refuse(target.refuse);

  // What is in it.
  const entries = await walk(from);
  const newest = Math.max((await fs.stat(from)).mtimeMs, ...entries.map((e) => e.st.mtimeMs));
  if (Date.now() - newest < RECENT_MS) refuse('something in it changed in the last 10 minutes');
  for (const text of await brokenLinks(entries, from)) refuse(text);
  for (const dir of [path.dirname(from), from, ...set.exercises.map((n) => path.join(from, n))]) {
    if (!(await fs.access(dir, constants.W_OK | constants.X_OK).then(() => true, () => false))) refuse(`no permission to change ${dir}`);
  }
  const read = await climbingPaths({ set: from, project: set.project, exercises: set.exercises, files: entries.filter((e) => e.st.isFile()), names: [from, ...(under(from, ctx.homeDir) ? [`~/${path.relative(ctx.homeDir, from)}`] : [])] });
  for (const r of read.refusals) refuse(`${r.at}: ${r.text}`, true);
  set.notes.push(...read.notes.map((r) => `${r.at}: ${r.text}`));
  set.mentions = read.mentions;
  for (let dir = path.dirname(from); dir !== set.project && dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, 'node_modules'))) refuse(`packages in ${path.join(dir, 'node_modules')} stay behind`, true);
  }

  // What belongs to it elsewhere.
  for (const name of set.exercises) {
    const [here, there] = [path.join(from, name), path.join(set.to, name)];
    if (there.length > MAX_PATH) refuse(`the new path of ${name} has ${there.length} characters, over ${MAX_PATH}`);
    if ((await lstat(path.join(here, '.grade')))?.isSymbolicLink()) refuse(`${name}/.grade is a symlink`);
    else if (await lstat(rootFileOf(here)) && !(await readRoot(here))) refuse(`${name}/.grade/root.json cannot be read`);
    if (moves.moved.has(here)) refuse(`another exercise was moved away from ${here} earlier, and links to it would now lead here`);
    const record = await readText(recordFile(ctx, here));
    if (record !== null && !usableRecord(record, here)) refuse(`the opened record of ${name} cannot be read`);
    if (await lstat(recordFile(ctx, there))) refuse(`an opened record for ${there} already exists`);
    const chats = await chatsAt(ctx, here, [here, ...((await readRoot(here))?.from ?? [])]);
    for (const c of chats) {
      if (await lstat(path.join(chatFolder(ctx, there), `${c.id}.jsonl`)) || await lstat(path.join(chatFolder(ctx, there), c.id))) refuse(`the conversation ${c.id} already exists for ${there}`);
    }
    if (await lstat(path.join(chatFolder(ctx, here), 'memory'))) set.notes.push(`Claude's memory folder of ${name} stays at ${path.join(chatFolder(ctx, here), 'memory')}`);
  }

  const withFrom = await Promise.all(set.exercises.map(async (name) => ({ name, from: (await readRoot(path.join(from, name)))?.from ?? [] })));
  const beside = await chatsBeside(ctx, from, set.to, withFrom);
  for (const text of await takenBeside(beside.rows)) refuse(text);
  set.notes.push(...beside.notes);

  // Who uses it.
  for (const text of usersOf(from, set.to, around)) refuse(text);
  const compose = entries.find((e) => e.st.isFile() && /^(docker-)?compose[\w.-]*\.ya?ml$/.test(path.basename(e.abs)));
  if (compose && (around.docker.state === 'silent' || (around.docker.state === 'none' && inContainer()))) {
    refuse(`it has a compose file (${path.relative(from, compose.abs)}) and Docker cannot be asked whether its containers exist`, true);
  }
  for (const point of mountsIn(from)) refuse(`${point} is a mounted folder`);
  if (await deviceOf(from) !== await deviceOf(set.to)) refuse(`${set.to} is on another filesystem`);
  if (set.refusals.length === 0) set.breaks = await breaksOf(ctx, { at: from, was: from, dated: from, entries, links: around.links });
  return set;
}

function usableRecord(text, exReal) {
  try { const r = JSON.parse(text); return r?.version === 1 && r.path === exReal ? r : null; } catch { return null; }
}

// What stops a whole run, dry run excepted.
async function runBlockers(ctx, moves, servers, places, ownRun = null) {
  const out = [];
  if (IS_DEMO) out.push('this is a practice space, which has no exercise home');
  if (ctx.homeError) out.push(`setting exercises.home: ${ctx.homeError}`);
  for (const s of servers) if (olderThan(s.version, FIRST_RELEASE)) out.push(`the IDE on port ${s.port} is ${s.version ?? 'an unknown version'}; it must be ${FIRST_RELEASE} or newer, so upgrade and restart it first`);
  for (const s of await strangeServers(ctx, places)) {
    const which = `the IDE on port ${s.port} (process ${s.pid}, serving ${s.root}) was started with another GH_MD_EDITOR_HOME, HOME or XDG_CONFIG_HOME`;
    out.push(olderThan(s.version, FIRST_RELEASE)
      ? `${which} and is ${s.version ?? 'an unknown version'}, which cannot follow a move; stop it first`
      : `${which}, so it keeps its own list of moves and would not follow this one; stop it, or start it with the same ones as this command`);
  }
  if (moves.lock.held) out.push(`another move is running (process ${moves.lock.pid}). If that is not a move command, delete ${lockFile(ctx.configHome)}`);
  if (moves.movedBroken) out.push(`${movedFile(ctx.configHome)} cannot be read`);
  for (const j of moves.journals) {
    if (ownRun && runOf(j.file) === ownRun) continue;
    out.push(`an earlier run did not finish: gh-md-editor exercises move --resume ${runOf(j.file)}`);
  }
  return [...new Set(out)];
}

const placesIn = (journals) => journals.flatMap((j) => [j.from, j.to]);
const runOf = (file) => path.basename(file, '.json').replace(/-\d+$/, '');

function matcher(names, given, all) {
  const rows = names.map((n) => {
    const abs = realish(path.resolve(n));
    const hits = all.filter((f) => f === abs || path.basename(f) === n || f.endsWith(`${path.sep}${n}`));
    if (hits.length === 0) throw problem(`${given} ${n}: no such set here`);
    return hits;
  });
  const wanted = new Set(rows.flat());
  return (from) => wanted.has(from);
}

async function listSets(folder) {
  const { roots, tmps = [], links = [], others = [], partial, only } = await createScanner(SCAN).find(folder, true);
  if (only) throw problem(`${folder} is inside a ${EX_ROOT} folder; choose a folder above it`);
  const sets = [];
  const loose = [];
  for (const root of roots.sort()) {
    for (const e of await fs.readdir(root, { withFileTypes: true })) {
      const abs = path.join(root, e.name);
      if (e.name.startsWith('.') || EX_SKIP.has(e.name)) continue;
      const linked = e.isSymbolicLink();
      if (e.isDirectory() || (linked && (await fs.stat(abs).catch(() => null))?.isDirectory())) sets.push({ from: abs, linked });
      else loose.push(abs);
    }
  }
  return { sets, loose, partial, unread: [...await unreadLinks(links, [...tmps, ...roots]), ...await unreadProjects(others, roots)] };
}

// The links the search did not follow. One is left out when it leads nowhere, or
// to a place the search read at its real path. → [{link, target}]
async function unreadLinks(links, searched) {
  const out = [];
  for (const link of links.sort()) {
    const target = await fs.realpath(link).catch(() => null);
    if (!target || !(await fs.stat(target)).isDirectory()) continue;
    if (!searched.some((s) => under(target, s))) out.push({ link, target });
  }
  return out;
}

// The linked project folders with exercises the search did not see. Looks only at
// the usual places in the project itself. → [{link, target}]
async function unreadProjects(links, roots) {
  const seen = new Set(roots);
  const rows = await pool(links.sort(), 16, async (link) => {
    const target = await fs.realpath(link).catch(() => null);
    if (!target || !(await fs.stat(target)).isDirectory()) return null;
    const direct = path.join(target, EX_ROOT);
    const found = [...((await lstat(direct))?.isDirectory() ? [direct] : []), ...await datedRoots(path.join(target, 'tmp'))];
    return found.some((r) => !seen.has(realish(r))) ? { link, target } : null;
  });
  return rows.filter(Boolean);
}

// Every exercise in these sets as placeOf() sees it, for idsOf().
async function placesOf(ctx, froms, moves) {
  const out = [];
  for (const from of froms) for (const name of await exercisesIn(from)) out.push(await placeOf(path.join(from, name), ctx.settings, moves));
  return out;
}

// Reads only. → {served, home, blockers, sets, loose, unread, ids}
export async function planMove(ctx, { served, only = [], accept = [], ownLock = false } = {}) {
  const servers = await runningServers(ctx);
  const roots = [...new Set(servers.map((s) => s.root).filter(Boolean).map(realish))];
  if (!served && roots.length !== 1) throw problem(`${roots.length === 0 ? 'no IDE is running' : 'several IDEs are running'}: say which folder with --served DIR`);
  const start = served ? realish(path.resolve(served)) : roots[0];
  if (!(await fs.stat(start).catch(() => null))?.isDirectory()) throw problem(`${start} is not a folder`);
  const moves = await loadMoves(ctx.configHome);
  const blockers = await runBlockers(ctx, ownLock ? { ...moves, lock: { held: false } } : moves, servers, [start, ctx.home].filter(Boolean));
  if (!IS_DEMO && inDemoSpace(start)) blockers.push('that folder is in a practice space');
  const found = await listSets(start);
  if (found.partial) blockers.push('the search did not see every folder, so sets may be missing');
  const home = ctx.home ?? checkHome(undefined, {}, ctx.homeDir).home;
  const outside = found.sets.filter((s) => !under(s.from, home));
  const froms = outside.map((s) => s.from);
  const wanted = only.length > 0 ? matcher(only, '--only', froms) : () => true;
  const lifted = accept.length > 0 ? matcher(accept, '--accept', froms) : () => false;
  const around = await lookAround();
  const taken = new Set();
  const sets = [];
  for (const { from, linked } of outside) {
    if (!wanted(from)) continue;
    const set = await planSet({ ...ctx, home }, from, { linked, around, taken, moves, accepted: (s) => lifted(s.from) });
    if (!set.skip && set.refusals.length === 0) taken.add(set.to);
    sets.push(set);
  }
  const inHome = existsSync(home) ? (await listSets(home)).sets : [];
  const real = [...outside, ...inHome].filter((s) => !s.linked).map((s) => s.from);
  const ids = idsOf(await placesOf(ctx, [...new Set(real)], moves));
  return { served: start, home, blockers, sets, loose: found.loose.filter((f) => !under(f, home)), unread: found.unread.filter((u) => !under(u.link, home) && !under(u.target, home)), ids, docker: around.docker.state, seesOtherIdes: SEES_OTHER_IDES };
}

// ---- The lock and the journal ----------------------------------------------

async function takeLock(ctx, sets) {
  const file = lockFile(ctx.configHome);
  await fs.mkdir(movesDir(ctx.configHome), { recursive: true });
  const old = await readText(file);
  if (old !== null) {
    const now = await readLock(ctx.configHome);
    if (now.held) throw problem(`another move is running (process ${now.pid})`);
    const aside = `${file}.${randomUUID()}.old`;
    await fs.rename(file, aside);
    // Someone may have taken the lock since it was read: give theirs back.
    if (await readText(aside) !== old) {
      await fs.link(aside, file).catch(() => {});
      await fs.unlink(aside);
      throw problem('another move just started');
    }
    await fs.unlink(aside);
  }
  // Linked into place whole, so a reader never sees half a lock.
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  const text = `${JSON.stringify({ version: 1, pid: process.pid, startedAt: new Date().toISOString(), sets: sets.map((s) => ({ from: s.from, to: s.to })) }, null, 2)}\n`;
  await fs.writeFile(tmp, text, { mode: 0o600 });
  try { await fs.link(tmp, file); } catch (e) {
    throw e.code === 'EEXIST' ? problem('another move just started') : e;
  } finally { await fs.unlink(tmp); }
  return async () => { if (await readText(file) === text) await fs.unlink(file); };
}

async function syncToDisk(abs) {
  const handle = await fs.open(abs, 'r').catch(() => null);
  try { await handle?.sync(); } catch { /* some filesystems cannot sync a folder */ } finally { await handle?.close(); }
}

async function writeJournal(file, data) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flush: true });
  await fs.rename(tmp, file);
  await syncToDisk(path.dirname(file));
}

async function journalsOf(ctx, runId) {
  const names = (await fs.readdir(journalDir(ctx.configHome)).catch(() => [])).filter((n) => n.endsWith('.json') && runOf(n) === runId).sort();
  if (names.length === 0) throw problem(`no run ${runId} in ${journalDir(ctx.configHome)}`);
  return Promise.all(names.map(async (n) => {
    const file = path.join(journalDir(ctx.configHome), n);
    try { return { file, data: JSON.parse(await fs.readFile(file, 'utf8')) }; } catch { throw problem(`${file} cannot be read`); }
  }));
}

// ---- The backup ------------------------------------------------------------

// The set as a tar, its records and conversations as copies. Throws, with
// nothing changed yet, when the set moved under it or the tar is not complete.
// `renamed`: the set is already at the new place, and `there` is the old one.
async function backUp(ctx, folder, set, there, exercises, owners, renamed = false) {
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  await writeJournal(path.join(folder, 'origin.json'), originOf(ctx, folder, set, renamed ? [there, set] : [set, there]));
  const before = await walk(set);
  const tar = path.join(folder, 'set.tar');
  const made = await run('tar', ['--format=posix', '-cf', tar, '-C', path.dirname(set), `./${path.basename(set)}`], { timeout: 0, env: { ...process.env, COPYFILE_DISABLE: '1' } });
  if (made.error) throw problem(`the backup failed: ${made.stderr.trim().split('\n')[0] || made.error.message}`);
  const list = await run('tar', ['-tf', tar], { timeout: 0 });
  const count = list.stdout.split('\n').filter(Boolean).length;
  if (list.error || count !== before.length + 1) throw problem(`the backup holds ${count} entries, not ${before.length + 1}`);
  if (signature(await walk(set)) !== signature(before)) throw problem('something in it changed while the backup was made');
  await syncToDisk(tar);
  await backUpAround(ctx, folder, set, there, exercises, owners);
}

// For a person who has only the backup folder: what it holds and how to put it back.
function originOf(ctx, folder, set, [from, to]) {
  const quoted = (s) => `'${s.replaceAll("'", "'\\''")}'`;
  return {
    version: 1,
    at: new Date().toISOString(),
    from,
    to,
    copiedFrom: set,
    restore: [
      'Try "gh-md-editor exercises move --undo" first. By hand, with no IDE running:',
      `1. The set, only when nothing is at ${set}: mkdir -p ${quoted(path.dirname(set))} && tar -xf ${quoted(path.join(folder, 'set.tar'))} -C ${quoted(path.dirname(set))}`,
      `2. The files in records/, if there are any, go to ${path.join(ctx.configHome, 'exercises')}`,
      `3. The folders in chats/, if there are any, go to ${path.join(ctx.claude, 'projects')}`,
    ],
  };
}

// What belongs to the set at `set` and lies outside it.
async function backUpAround(ctx, folder, set, there, exercises, owners) {
  for (const name of exercises) await backUpBeside(ctx, folder, path.join(set, name), owners(name));
  const { rows } = await chatsBeside(ctx, set, there, exercises.map((name) => ({ name, from: owners(name) })));
  for (const { id, dir } of rows) await copyChat(folder, dir, id);
}

async function copyChat(folder, dir, id) {
  const to = path.join(folder, 'chats', path.basename(dir));
  await copyIn(path.join(dir, `${id}.jsonl`), to);
  if (await lstat(path.join(dir, id))) await copyIn(path.join(dir, id), to);
}

// Its opened record and its conversations.
async function backUpBeside(ctx, folder, ex, owners) {
  const record = await readText(recordFile(ctx, ex));
  if (record !== null) await copyIn(recordFile(ctx, ex), path.join(folder, 'records'));
  for (const c of await chatsAt(ctx, ex, owners)) await copyChat(folder, chatFolder(ctx, ex), c.id);
}

async function copyIn(abs, folder) {
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  await fs.cp(abs, path.join(folder, path.basename(abs)), { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, errorOnExist: true, force: false });
}

// ---- The steps, each safe to repeat ----------------------------------------

// Runs `work` and gives these folders their times back. `known` has the times
// from the journal, for a run that was stopped before it could do so.
async function keepTimes(folders, known, work) {
  const times = await Promise.all(folders.map((f) => lstat(f)));
  try { await work(); } finally {
    for (const [i, f] of folders.entries()) if (times[i] && await lstat(f)) await fs.utimes(f, times[i].atimeMs / 1000, (known?.[i] ?? times[i].mtimeMs) / 1000);
  }
}

// [the exercise folder, its .grade], for keepTimes()
async function exerciseTimes(ex) {
  return Promise.all([ex, path.join(ex, '.grade')].map(async (f) => (await lstat(f))?.mtimeMs ?? null));
}
const knownTimes = (j, name) => (j.resumed ? j.times?.[name] : null);

// The same for a package link of linkPackages(). A running IDE makes them too: its own stay.
async function sweepLinkTemps(ctx, to) {
  for (let dir = path.dirname(to); under(dir, ctx.home); dir = path.dirname(dir)) {
    for (const n of await fs.readdir(dir).catch(() => [])) {
      const pid = /^node_modules\.(\d+)\.[0-9a-f-]{36}\.tmp$/.exec(n)?.[1];
      if (pid && !isAlive(Number(pid)) && (await lstat(path.join(dir, n)))?.isSymbolicLink()) await fs.unlink(path.join(dir, n));
    }
  }
}

// A process killed inside a write leaves its temporary file behind.
async function sweepRootTemps(ex) {
  const dir = path.join(ex, '.grade');
  const left = (await fs.readdir(dir).catch(() => [])).filter((n) => /^root\.json\.\d+\.[0-9a-f-]{36}\.tmp$/.test(n));
  for (const n of left) await fs.unlink(path.join(dir, n));
}

async function setRoot(ex, data, known = null) {
  const grade = path.join(ex, '.grade');
  await keepTimes([ex, grade], known, async () => {
    await sweepRootTemps(ex);
    await writeRoot(ex, data);
    await syncToDisk(rootFileOf(ex));
  });
}

async function restoreRoot(ex, was, known = null) {
  const grade = path.join(ex, '.grade');
  if (!(await lstat(ex))) return;
  await keepTimes([ex, grade], known, async () => {
    await sweepRootTemps(ex);
    if (was.rootText === null) await fs.rm(rootFileOf(ex), { force: true });
    else if (await readText(rootFileOf(ex)) !== was.rootText) {
      const tmp = `${rootFileOf(ex)}.${process.pid}.${randomUUID()}.tmp`;
      await fs.writeFile(tmp, was.rootText, { mode: was.rootMode });
      await fs.utimes(tmp, was.rootTime / 1000, was.rootTime / 1000);
      await fs.rename(tmp, rootFileOf(ex));
    }
    if (!was.hadGrade) await fs.rmdir(grade).catch(() => {}); // only when nothing else is in it
  });
}

// `rawText` is the text to put back when only the path differs from it.
// A different record already at the new place wins; the old one is kept in the backup.
async function moveRecord(ctx, here, there, rawText, j, warnings) {
  const text = await readText(recordFile(ctx, here));
  if (text === null) return;
  const record = usableRecord(text, here);
  if (!record) { warnings.push(`the opened record of ${here} cannot be read and was left: ${recordFile(ctx, here)}`); return; }
  const next = { ...record, path: there };
  const present = await readText(recordFile(ctx, there));
  if (present === null) {
    const same = rawText && JSON.stringify(JSON.parse(rawText)) === JSON.stringify(next);
    const tmp = `${recordFile(ctx, there)}.${process.pid}.${randomUUID()}.tmp`;
    await fs.writeFile(tmp, same ? rawText : `${JSON.stringify(next, null, 2)}\n`);
    await syncToDisk(tmp);
    await fs.rename(tmp, recordFile(ctx, there));
  } else if (JSON.stringify(usableRecord(present, there)) !== JSON.stringify(next)) {
    const kept = path.join(j.backup, 'records-kept', path.basename(recordFile(ctx, here)));
    await fs.mkdir(path.dirname(kept), { recursive: true, mode: 0o700 });
    await fs.copyFile(recordFile(ctx, here), kept);
    await syncToDisk(kept);
    await syncToDisk(path.dirname(kept));
    warnings.push(`${there} already had an opened record, which was kept; the one of ${here} is saved as ${kept}`);
  }
  await ctx.onStep('record-written');
  await fs.unlink(recordFile(ctx, here));
}

// The side folder goes first: the conversation file is what finds it again
// after a kill between the two.
async function moveChats(ctx, here, there, owners, warnings) {
  const [from, to] = [chatFolder(ctx, here), chatFolder(ctx, there)];
  if (from !== to) await moveChatFiles(ctx, from, to, await chatsAt(ctx, here, owners), warnings);
}

async function moveBeside(ctx, here, there, exercises, warnings) {
  const { rows, notes } = await chatsBeside(ctx, here, there, exercises);
  for (const dir of new Set(rows.filter((r) => r.to).map((r) => r.dir))) {
    const chats = rows.filter((r) => r.dir === dir);
    await moveChatFiles(ctx, dir, chats[0].to, chats, warnings);
  }
  warnings.push(...notes);
}

async function moveChatFiles(ctx, from, to, chats, warnings) {
  for (const { id } of chats) {
    await fs.mkdir(to, { recursive: true });
    for (const name of [id, `${id}.jsonl`]) {
      if (!(await lstat(path.join(from, name)))) continue;
      if (await lstat(path.join(to, name))) { warnings.push(`${path.join(from, name)} was left: ${to} already has one`); break; }
      await fs.rename(path.join(from, name), path.join(to, name));
      await ctx.onStep('chat-part-moved');
    }
  }
  await fs.rmdir(from).catch(() => {}); // only when nothing else is in it
}

const foldersAbove = (j) => [path.dirname(j.from), ...(j.dated ? [path.dirname(path.dirname(j.from)), path.dirname(path.dirname(path.dirname(j.from)))] : [])];

async function timesOf(folders) {
  const out = {};
  for (const f of folders) { const st = await lstat(f); out[f] = st ? { time: st.mtimeMs, mode: st.mode & 0o7777 } : null; }
  return out;
}

function missingAbove(abs) {
  const out = [];
  for (let dir = path.dirname(abs); !existsSync(dir); dir = path.dirname(dir)) out.push(dir);
  return out; // deepest first
}

const packageLinks = async (ctx, to) => {
  const out = [];
  for (let dir = path.dirname(to); under(dir, ctx.home); dir = path.dirname(dir)) {
    if ((await lstat(path.join(dir, 'node_modules')))?.isSymbolicLink()) out.push(path.join(dir, 'node_modules'));
  }
  return out;
};

async function whereIs(j) {
  const [from, to] = [await lstat(j.from), await lstat(j.to)];
  const ours = (st) => !!st && st.ino === j.ino;
  if (ours(to)) return { at: 'to', stray: !!from };
  if (ours(from)) {
    if (to) throw problem(`${j.to} exists and is not from this run; move it away, then resume`);
    return { at: 'from', stray: false };
  }
  throw problem(`the set is neither at ${j.from} nor at ${j.to}; its backup is ${j.backup}`);
}

async function forward(ctx, file, j, warnings) {
  const step = ctx.onStep;
  const at = await whereIs(j);
  if (at.at === 'from') {
    await updateMoved(ctx.configHome, (moved) => {
      for (const e of j.exercises) {
        if (moved.get(path.join(j.to, e.name))?.id === e.id) moved.delete(path.join(j.to, e.name));
        moved.set(path.join(j.from, e.name), { id: e.id, path: path.join(j.to, e.name) });
      }
    });
    await syncToDisk(movedFile(ctx.configHome));
    await step('moved');
    for (const e of j.exercises) {
      // Deleted since the backup: writing its root file would bring the folder back.
      if (!(await lstat(path.join(j.from, e.name)))) continue;
      await setRoot(path.join(j.from, e.name), { ...e.repo, id: e.id, path: path.join(j.to, e.name), from: e.from }, knownTimes(j, e.name));
      await step('root');
    }
    await fs.mkdir(path.dirname(j.to), { recursive: true });
    await step('folders');
    // rename() silently replaces an empty folder.
    if (await lstat(j.to)) throw problem(`${j.to} appeared during the move`);
    await fs.rename(j.from, j.to);
    await syncToDisk(path.dirname(j.to));
    await syncToDisk(path.dirname(j.from));
    await step('rename');
  }
  const late = j.exercises.filter((e) => e.late);
  if (late.length > 0) {
    await updateMoved(ctx.configHome, (moved) => { for (const e of late) moved.set(path.join(j.from, e.name), { id: e.id, path: path.join(j.to, e.name) }); });
    for (const e of late) if (await lstat(path.join(j.to, e.name))) await setRoot(path.join(j.to, e.name), { ...e.repo, id: e.id, path: path.join(j.to, e.name), from: e.from }, knownTimes(j, e.name));
  }
  for (const e of j.exercises) {
    const [here, there] = [path.join(j.from, e.name), path.join(j.to, e.name)];
    if (!(await lstat(there))) continue;
    await fs.mkdir(path.join(ctx.configHome, 'exercises'), { recursive: true });
    await moveRecord(ctx, here, there, null, j, warnings);
    await step('record');
    await moveChats(ctx, here, there, e.from, warnings);
    await step('chats');
  }
  await moveBeside(ctx, j.from, j.to, j.exercises, warnings);
  const wrong = await wrongIds(ctx, j);
  if (wrong.length > 0) throw problem(`these exercises lost their id: ${wrong.join(', ')}`);
  await step('verified');
  await sweepLinkTemps(ctx, j.to);
  for (const e of j.exercises) {
    const there = path.join(j.to, e.name);
    if (!(await lstat(there))) continue;
    for (const l of await linkPackages(await placeOf(there, ctx.settings), ctx.settings)) if (l.state === 'in the way') warnings.push(`${l.link} is a real folder, so the packages of ${l.target} were not linked`);
  }
  await step('links');
  for (const dir of foldersAbove(j).slice(0, 2)) if (!(await fs.rmdir(dir).then(() => true, () => false))) break;
  await step('parents');
  if (await lstat(j.from)) warnings.push(`${j.from} exists again: something wrote there during the move. It was left as it is`);
  await writeJournal(file, { ...j, done: true, after: await timesOf(foldersAbove(j)), warnings });
  await step('done');
}

async function wrongIds(ctx, j) {
  const moves = await loadMoves(ctx.configHome);
  const sets = (await listSets(ctx.home)).sets.filter((s) => !s.linked).map((s) => s.from);
  const ids = idsOf(await placesOf(ctx, [...new Set([...sets, j.to])], moves));
  return j.exercises.filter((e) => ids.has(path.join(j.to, e.name)) && ids.get(path.join(j.to, e.name)) !== e.id).map((e) => e.name);
}

// Takes a set back, from any state between a finished move and none at all.
// Why a set cannot go back: its repo was renamed or deleted. Making the old folder
// again would split the work from the repo, and a new name is not guessed.
function repoGone(j) {
  const project = projectFromPath(path.join(j.from, 'x'));
  if (statSync(project, { throwIfNoEntry: false })?.isDirectory()) return null;
  return `${project} no longer exists, so the set stays at ${j.to}. If the repo was renamed, rename it back and undo again, or keep the set where it is`;
}

async function backward(ctx, file, j, warnings) {
  const step = ctx.onStep;
  const made = [];
  if ((await whereIs(j)).at === 'to') {
    const gone = repoGone(j);
    if (gone) throw problem(gone);
    if (await lstat(j.from)) throw problem(`${j.from} is taken`);
    made.push(...missingAbove(j.from));
    if (made.length > 0) {
      await writeJournal(file, j = { ...j, remade: [...new Set([...(j.remade ?? []), ...made])] });
      await fs.mkdir(path.dirname(j.from), { recursive: true });
    }
    await step('undo-folders');
    if (await lstat(j.from)) throw problem(`${j.from} is taken`);
    await fs.rename(j.to, j.from);
    await syncToDisk(path.dirname(j.from));
    await step('undo-rename');
  }
  const later = j.later ?? { chats: [], added: [] };
  for (const e of j.exercises) {
    const [old, home] = [path.join(j.from, e.name), path.join(j.to, e.name)];
    if (!(await lstat(old))) continue;
    // Chats started in the home keep naming it, so the exercise must remember it.
    if (later.chats.includes(e.name)) await setRoot(old, { ...e.repo, id: e.id, path: old, from: [...e.from.slice(0, -1), home] }, knownTimes(j, e.name));
    else await restoreRoot(old, e, knownTimes(j, e.name));
    await step('undo-root');
    await moveRecord(ctx, home, old, e.record, j, warnings);
    await step('undo-record');
    await moveChats(ctx, home, old, [...e.from, home], warnings);
    await step('undo-chats');
  }
  for (const a of later.added) {
    const [old, home] = [path.join(j.from, a.name), path.join(j.to, a.name)];
    if (!(await lstat(old))) continue;
    await setRoot(old, { ...a.repo, id: a.id, path: old, from: [...a.from, home] }, knownTimes(j, a.name));
    await moveRecord(ctx, home, old, null, j, warnings);
    await moveChats(ctx, home, old, [...a.from, home], warnings);
    await step('undo-added');
  }
  await moveBeside(ctx, j.to, j.from, [...j.exercises, ...later.added], warnings);
  await updateMoved(ctx.configHome, (moved) => {
    for (const e of j.exercises) {
      const row = moved.get(path.join(j.from, e.name));
      if (row && !row.deleted && row.id === e.id) moved.delete(path.join(j.from, e.name));
      if (later.chats.includes(e.name)) moved.set(path.join(j.to, e.name), { id: e.id, path: path.join(j.from, e.name) });
    }
    for (const a of later.added) moved.set(path.join(j.to, a.name), { id: a.id, path: path.join(j.from, a.name) });
  });
  await step('undo-moved');
  // Links and folders this run made, unless another set uses them by now.
  for (const link of await packageLinks(ctx, j.to)) {
    if (j.linksBefore.includes(link) || (await listSets(path.dirname(link))).sets.length > 0) continue;
    await fs.unlink(link);
  }
  await sweepLinkTemps(ctx, j.to);
  for (const dir of j.madeFolders) await fs.rmdir(dir).catch((e) => { // only when empty
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(e.code)) warnings.push(`the empty folder ${dir} could not be removed: ${e.message}`);
  });
  await step('undo-home');
  for (const dir of foldersAbove(j)) {
    const [was, after, now] = [j.before[dir], j.after?.[dir], await lstat(dir)];
    if (!was || !now) continue;
    const remade = (j.remade ?? []).includes(dir);
    if (remade) await fs.chmod(dir, was.mode);
    if (remade || !j.after || dirUntouched(j, dir, after, now)) await fs.utimes(dir, now.atimeMs / 1000, was.time / 1000);
  }
  if (await lstat(j.to)) warnings.push(`${j.to} exists again: something wrote there during the undo. It was left as it is`);
  await writeJournal(file, { ...j, done: true, undone: true, warnings });
  await step('undo-done');
}

// Whether nobody but this undo changed a folder since the move: `seen` is its
// time right before the undo touched it.
function dirUntouched(j, dir, after, now) {
  const seen = j.seen?.[dir];
  return !!after && !!seen && Math.abs(after.time - seen.time) < SAME_TIME_MS && !!now;
}

// ---- Runs ------------------------------------------------------------------

const newRun = () => `${new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}-${randomUUID().slice(0, 4)}`;

// `stayed` holds the sets the plan skipped or refused.
// → {run, moved: [set], failed: [{from, reason}], stayed: [{from, reason}], unread, warnings, stopped}
export async function applyMove(ctx, options) {
  const first = await planMove(ctx, options);
  if (first.blockers.length > 0) throw problem(first.blockers.join('\n'));
  const chosen = first.sets.filter((s) => !s.skip && s.refusals.length === 0);
  const stayed = first.sets.filter((s) => !chosen.includes(s)).map((s) => ({ from: s.from, reason: s.skip ?? s.refusals.map((r) => r.text).join('; ') }));
  const result = { run: null, moved: [], failed: [], stayed, unread: first.unread, warnings: [], stopped: null };
  if (chosen.length === 0) return result;
  const runId = result.run = newRun();
  const release = await takeLock(ctx, chosen);
  try {
    await ctx.onStep('locked');
    const again = await planMove(ctx, { ...options, only: chosen.map((s) => s.from), ownLock: true });
    if (again.blockers.length > 0) throw problem(again.blockers.join('\n'));
    for (const [i, was] of chosen.entries()) {
      const set = again.sets.find((s) => s.from === was.from);
      const reason = !set ? 'it is gone' : set.skip ?? set.refusals[0]?.text ?? (set.to === was.to ? null : 'its new place was taken');
      if (reason) { result.failed.push({ from: was.from, reason }); continue; }
      const stopped = await moveOne(ctx, runId, i + 1, set, again.ids, result);
      if (stopped) { result.stopped = stopped; break; }
    }
  } finally { await release(); }
  return result;
}

const timesIn = async (set, names) => Object.fromEntries(await Promise.all(names.map(async (n) => [n, await exerciseTimes(path.join(set, n))])));

const repoFrom = (root, repo) => (root ? { root: root.root, within: root.within, ...(root.remote ? { remote: root.remote } : {}) } : repo);

// What the journal keeps of one exercise. `old` is its folder before the move, when it is already in the home.
async function exerciseEntry(ctx, ex, id, repo, old = ex) {
  const known = await readRoot(ex);
  const st = await lstat(rootFileOf(ex));
  return {
    name: path.basename(ex), id,
    repo: repoFrom(known, repo),
    from: [...new Set([...(known?.from ?? []).filter((f) => f !== old), old])],
    rootText: await readText(rootFileOf(ex)), rootTime: st?.mtimeMs ?? null, rootMode: st ? st.mode & 0o777 : null,
    hadGrade: !!(await lstat(path.join(ex, '.grade'))),
    record: await readText(recordFile(ctx, old)),
  };
}

async function idsWith(ctx, set, moves) {
  const home = existsSync(ctx.home) ? (await listSets(ctx.home)).sets.filter((s) => !s.linked).map((s) => s.from) : [];
  return idsOf(await placesOf(ctx, [...new Set([...home, set])], moves));
}

// What was added in the home since the move: whole exercises, and chats of moved
// ones. After an undo's rename (`set` is the old folder) only a record or a chat
// that names the home tells such work from work made in the old folder.
async function laterWork(ctx, j, set, moves, ids) {
  const out = { added: [], chats: [] };
  const names = await exercisesIn(set);
  for (const name of names) {
    const [ex, home, old] = [set, j.to, j.from].map((s) => path.join(s, name));
    const root = await readRoot(ex);
    const chats = await chatsAt(ctx, home, [home]);
    if (set === j.from) chats.push(...await chatsAt(ctx, old, [home]));
    if (j.exercises.some((e) => e.name === name)) { if (chats.length > 0) out.chats.push(name); }
    else if (set === j.to || chats.length > 0 || await lstat(recordFile(ctx, home))) {
      out.added.push({ name, id: ids.get(ex) ?? (await placeOf(ex, ctx.settings, moves)).id, from: root?.from ?? [], repo: repoFrom(root, j.exercises[0].repo) });
    }
  }
  // Chats beside the exercises: one exercise has to remember the home for them.
  const known = [...j.exercises, ...out.added];
  const { rows } = await chatsBeside(ctx, j.to, j.from, known);
  if (set === j.from) rows.push(...(await chatsBeside(ctx, j.from, j.to, known)).rows);
  const kept = j.exercises.map((e) => e.name).filter((n) => names.includes(n));
  for (const { cwd } of rows.filter((r) => under(r.cwd, j.to))) {
    const [first] = path.relative(j.to, cwd).split(path.sep);
    if (out.added.some((a) => a.name === first)) continue;
    const name = kept.includes(first) ? first : kept[0];
    if (name && !out.chats.includes(name)) out.chats.push(name);
  }
  return out;
}

// The journal of a stopped run with the work added since. What it already holds
// stays: those are the originals from before the run. Written only when it grew.
async function refresh(ctx, file, j, warnings) {
  const { at } = await whereIs(j);
  const set = j[at];
  const moves = await loadMoves(ctx.configHome);
  const ids = await idsWith(ctx, set, moves);
  const [old, next] = j.undo ? [j.to, j.from] : [j.from, j.to];
  const grown = { ...j, times: { ...j.times } };
  let names = [];
  if (j.undo) {
    const was = j.later ?? { added: [], chats: [] };
    const now = await laterWork(ctx, j, set, moves, ids);
    const added = now.added.filter((a) => !was.added.some((b) => b.name === a.name));
    const chats = now.chats.filter((n) => !was.chats.includes(n));
    if (added.length + chats.length === 0) return j;
    names = added.map((a) => a.name);
    grown.later = { added: [...was.added, ...added], chats: [...was.chats, ...chats] };
  } else {
    for (const name of await exercisesIn(set)) {
      if (j.exercises.some((e) => e.name === name)) continue;
      const [ex, before] = [path.join(set, name), path.join(j.from, name)];
      // Already in the home: without a trace at the old path it was made there.
      if (at === 'to' && !(await lstat(recordFile(ctx, before))) && (await chatsAt(ctx, before, [before])).length === 0) continue;
      if (at === 'from' && moves.moved.has(before)) throw problem(`another exercise was moved away from ${before} earlier; rename the new one, then resume`);
      if (path.join(j.to, name).length > MAX_PATH) throw problem(`the new path of ${name} is over ${MAX_PATH} characters; rename it, then resume`);
      names.push(name);
      grown.exercises = [...grown.exercises, { ...await exerciseEntry(ctx, ex, ids.get(ex), j.exercises[0].repo, before), ...(at === 'to' ? { late: true } : {}) }];
    }
    if (names.length === 0) return j;
  }
  for (const name of names) {
    if (await lstat(rootFileOf(path.join(set, name))) && !(await readRoot(path.join(set, name)))) throw problem(`${name}/.grade/root.json cannot be read`);
  }
  if (names.length > 0) {
    // The first backup was made before this work: keep it, and make another.
    let n = 2;
    while (await lstat(`${j.backup}-${n}`)) n += 1;
    const folder = `${j.backup}-${n}`;
    const all = await exercisesIn(set);
    const owners = (name) => [path.join(old, name), path.join(next, name), ...([...grown.exercises, ...(grown.later?.added ?? [])].find((e) => e.name === name)?.from ?? [])];
    await backUp(ctx, folder, set, set === old ? next : old, all, owners, set !== old);
    if (set !== old) await backUpAround(ctx, folder, old, next, all, owners);
    grown.laterBackups = [...(j.laterBackups ?? []), folder];
    Object.assign(grown.times, await timesIn(set, names));
    warnings.push(`${names.join(', ')} came after the backup of ${old}, so there is a second backup: ${folder}`);
  }
  await writeJournal(file, grown);
  return grown;
}

async function moveOne(ctx, runId, number, set, ids, result) {
  const nn = String(number).padStart(2, '0');
  const file = path.join(journalDir(ctx.configHome), `${runId}-${nn}.json`);
  const backup = path.join(ctx.backups, runId, nn);
  let j;
  try {
    const exercises = [];
    for (const name of set.exercises) {
      exercises.push(await exerciseEntry(ctx, path.join(set.from, name), ids.get(path.join(set.from, name)), set.repo));
    }
    await backUp(ctx, backup, set.from, set.to, set.exercises, (name) => exercises.find((e) => e.name === name).from);
    await ctx.onStep('backup');
    // The checks ran before the first set of the run: a chat may have started since.
    const used = usersOf(set.from, set.to, await lookAround());
    if (used.length > 0) throw problem(used[0]);
    j = {
      version: 1, done: false, run: runId, from: set.from, to: set.to, dated: set.dated, backup, exercises,
      ino: (await fs.lstat(set.from)).ino, before: await timesOf(foldersAbove(set)),
      madeFolders: missingAbove(set.to), linksBefore: await packageLinks(ctx, set.to), times: await timesIn(set.from, set.exercises),
    };
    await writeJournal(file, j);
  } catch (e) {
    result.failed.push({ from: set.from, reason: e.message });
    return null; // nothing was changed
  }
  await ctx.onStep('journal');
  try {
    await forward(ctx, file, j, result.warnings);
    result.moved.push({ from: set.from, to: set.to, backup });
    result.warnings.push(...set.breaks);
    return null;
  } catch (e) {
    if ((await whereIs(j).catch(() => null))?.at === 'from') {
      try {
        await backward(ctx, file, { ...j, resumed: true }, result.warnings);
        result.failed.push({ from: set.from, reason: `${e.message} (taken back, nothing moved)` });
        return null;
      } catch { /* the journal stays open: resume goes on from here */ }
    }
    return `${set.from}: ${e.message}`;
  }
}

async function readyFor(ctx, runId, journals) {
  const moves = await loadMoves(ctx.configHome);
  const blockers = await runBlockers(ctx, moves, await runningServers(ctx), placesIn(journals), runId);
  if (blockers.length > 0) throw problem(blockers.join('\n'));
}

// What a resumed run broke, in the set and outside it. The
// set has moved, so a failure here must not look like a failed move.
async function afterResume(ctx, { at, was, dated, links }) {
  try {
    const entries = await walk(at);
    return [...await brokenLinks(entries, at, was), ...await breaksOf(ctx, { at, was, dated, entries, links })].map((text) => `${at}: ${text}`);
  } catch (e) {
    return [`${at}: its links were not checked: ${e.message}`];
  }
}

// Finishes what a stopped run left: forward for a move, back for an undo.
export async function resumeRun(ctx, runId) {
  const all = await journalsOf(ctx, runId);
  const open = all.filter((j) => j.data.done !== true);
  const result = { run: runId, moved: [], failed: [], warnings: [], stopped: null };
  if (open.length === 0) return result;
  await readyFor(ctx, runId, open.map((j) => j.data));
  const release = await takeLock(ctx, open.map((j) => j.data));
  try {
    const around = await lookAround();
    for (const { file, data } of open) {
      const used = [...usersOf(data.from, data.to, around), ...usersOf(data.to, data.from, around)];
      try {
        if (used.length > 0) throw problem(used[0]);
        const j = await refresh(ctx, file, { ...data, resumed: true }, result.warnings);
        await (data.undo ? backward : forward)(ctx, file, j, result.warnings);
        const [was, at] = data.undo ? [data.to, data.from] : [data.from, data.to];
        result.moved.push({ from: was, to: at, backup: data.backup });
        result.warnings.push(...await afterResume(ctx, { at, was, dated: data.from, links: around.links }));
      } catch (e) {
        // The sets do not depend on each other: the rest can still finish.
        result.stopped = [result.stopped, `${data.from}: ${e.message}`].filter(Boolean).join('\n');
      }
    }
  } finally { await release(); }
  return result;
}

// Reads only. → {run, sets: [{from: home folder, to: old folder, refusals, added, chats}]}, last moved first
export async function planUndo(ctx, runId) {
  const done = (await journalsOf(ctx, runId)).filter((j) => !j.data.undone);
  if (done.some((j) => j.data.done !== true)) throw problem(`run ${runId} did not finish: resume it first`);
  const moves = await loadMoves(ctx.configHome);
  const home = existsSync(ctx.home) ? (await listSets(ctx.home)).sets.filter((s) => !s.linked).map((s) => s.from) : [];
  const ids = idsOf(await placesOf(ctx, home, moves));
  const around = await lookAround();
  const sets = [];
  for (const { file, data: j } of done.reverse()) {
    const set = { file, journal: j, from: j.to, to: j.from, refusals: [], notes: [], added: [], chats: [], breaks: [] };
    sets.push(set);
    if (await lstat(j.from)) set.refusals.push(`${j.from} is taken`);
    const here = await lstat(j.to);
    if (!here?.isDirectory() || here.ino !== j.ino) { set.refusals.push(`the set is no longer at ${j.to}`); continue; }
    const gone = repoGone(j);
    if (gone) { set.refusals.push(gone); continue; }
    set.refusals.push(...usersOf(j.to, j.from, around));
    const entries = await walk(j.to);
    set.refusals.push(...await brokenLinks(entries, j.to));
    if (await deviceOf(j.from) !== here.dev) set.refusals.push(`${j.from} is on another filesystem`);
    Object.assign(set, await laterWork(ctx, j, j.to, moves, ids));
    const beside = await chatsBeside(ctx, j.to, j.from, [...j.exercises, ...set.added]);
    set.refusals.push(...await takenBeside(beside.rows));
    set.notes.push(...beside.notes);
    for (const name of await exercisesIn(j.to)) {
      const [ex, old] = [path.join(j.to, name), path.join(j.from, name)];
      const root = await readRoot(ex);
      const chats = await chatsAt(ctx, ex, [ex, ...(root?.from ?? [])]);
      if (await lstat(rootFileOf(ex)) && !root) set.refusals.push(`${name}/.grade/root.json cannot be read`);
      if (await lstat(recordFile(ctx, old))) set.refusals.push(`an opened record for ${old} already exists`);
      for (const c of chats) if (await lstat(path.join(chatFolder(ctx, old), `${c.id}.jsonl`)) || await lstat(path.join(chatFolder(ctx, old), c.id))) set.refusals.push(`the conversation ${c.id} already exists for ${old}`);
    }
    if (set.refusals.length === 0) set.breaks = await breaksOf(ctx, { at: j.to, was: j.to, dated: j.from, entries, links: around.links });
  }
  return { run: runId, sets, blockers: await runBlockers(ctx, moves, await runningServers(ctx), placesIn(done.map((j) => j.data))) };
}

export async function undoRun(ctx, runId) {
  const first = await planUndo(ctx, runId);
  if (first.blockers.length > 0) throw problem(first.blockers.join('\n'));
  const result = { run: runId, moved: [], failed: [], warnings: [], stopped: null };
  if (first.sets.length === 0) return result;
  const release = await takeLock(ctx, first.sets.map((s) => s.journal));
  try {
    await ctx.onStep('locked');
    for (const set of (await planUndo({ ...ctx }, runId)).sets) {
      if (set.refusals.length > 0) { result.failed.push({ from: set.from, reason: set.refusals[0] }); continue; }
      const { file, journal } = set;
      const backup = path.join(ctx.backups, `${runId}-undo-${randomUUID().slice(0, 4)}`, path.basename(file, '.json').slice(runId.length + 1));
      let j;
      try {
        const names = await exercisesIn(journal.to);
        await backUp(ctx, backup, journal.to, journal.from, names, (name) => [path.join(journal.to, name), ...(journal.exercises.find((e) => e.name === name)?.from ?? set.added.find((a) => a.name === name).from)]);
        await ctx.onStep('undo-backup');
        j = { ...journal, done: false, undo: true, backup, resumed: false, times: await timesIn(journal.to, names), later: { chats: set.chats, added: set.added }, seen: await timesOf(foldersAbove(journal)) };
        await writeJournal(file, j);
      } catch (e) {
        result.failed.push({ from: set.from, reason: e.message });
        continue;
      }
      await ctx.onStep('undo-journal');
      try {
        await backward(ctx, file, j, result.warnings);
        result.moved.push({ from: set.from, to: set.to, backup });
        result.warnings.push(...set.breaks);
      } catch (e) {
        result.stopped = `${set.from}: ${e.message}`;
        break;
      }
    }
  } finally { await release(); }
  return result;
}

// ---- Naming an exercise's repo by hand -------------------------------------

async function lockedIdle(ctx, set, work) {
  if (IS_DEMO) throw problem('this is a practice space, which has no exercise home');
  const moves = await loadMoves(ctx.configHome);
  if (moves.journals.length > 0) throw problem(`an earlier move did not finish: gh-md-editor exercises move --resume ${runOf(moves.journals[0].file)}`);
  const release = await takeLock(ctx, [{ from: set, to: set }]);
  try { return await work(moves); } finally { await release(); }
}

// Says which project an exercise belongs to. An exercise moved by hand keeps
// its id; a copy of one that is still there gets its own.
// → {exercise, root, was: 'new' | 'kept' | 'moved by hand' | 'copy', links}
export async function setExerciseRoot(ctx, exercise, project) {
  const ex = await fs.realpath(path.resolve(exercise)).catch(() => null);
  if (!ex || path.basename(path.dirname(path.dirname(ex))) !== EX_ROOT) throw problem(`${exercise} is not an exercise folder (…/${EX_ROOT}/<set>/<exercise>)`);
  if (!(await exercisesIn(path.dirname(ex))).includes(path.basename(ex))) throw problem(`${exercise} is not an exercise`);
  if (!(await fs.stat(path.resolve(project)).catch(() => null))?.isDirectory()) throw problem(`${project} is not a folder`);
  if ((await lstat(path.join(ex, '.grade')))?.isSymbolicLink()) throw problem(`${ex}/.grade is a symlink`);
  return lockedIdle(ctx, path.dirname(ex), async () => {
    const known = await readRoot(ex);
    if (!known && await lstat(rootFileOf(ex))) throw problem(`${rootFileOf(ex)} cannot be read, so it was not changed`);
    const repo = await repoOf(path.resolve(project));
    let was = known ? 'kept' : 'new';
    let own = known?.id ? { id: known.id, path: known.path, from: known.from } : {};
    if (known?.id && known.path !== ex) {
      was = existsSync(known.path) ? 'copy' : 'moved by hand';
      own = was === 'copy' ? {} : { id: known.id, path: ex, from: [...new Set([...known.from, known.path])] };
      if (was !== 'copy') await updateMoved(ctx.configHome, (moved) => { moved.set(known.path, { id: known.id, path: ex }); });
    }
    const root = await writeRoot(ex, { ...repo, ...own });
    return { exercise: ex, root, was, links: await linkPackages(await placeOf(ex, ctx.settings), ctx.settings) };
  });
}

// A repo was renamed or moved: points the exercises of the home at its new place.
// → [{exercise, from, to}]
export async function moveRepoRoot(ctx, oldRoot, newRoot, { apply = false } = {}) {
  if (ctx.homeError) throw problem(`setting exercises.home: ${ctx.homeError}`);
  const old = realish(path.resolve(oldRoot));
  const next = realish(path.resolve(newRoot));
  if (!(await fs.stat(next).catch(() => null))?.isDirectory()) throw problem(`${newRoot} is not a folder`);
  const rows = [];
  const sets = existsSync(ctx.home) ? (await listSets(ctx.home)).sets.filter((s) => !s.linked) : [];
  for (const { from } of sets) for (const name of await exercisesIn(from)) {
    const known = await readRoot(path.join(from, name));
    if (!known?.root || !under(known.root, old)) continue;
    const at = path.join(next, path.relative(old, known.root));
    if (!existsSync(at)) throw problem(`${at} does not exist, and ${path.join(from, name)} would need it`);
    const repo = await repoOf(at);
    rows.push({ exercise: path.join(from, name), from: known.root, to: repo.root, data: { ...known, remote: undefined, ...repo, within: path.join(repo.within, known.within).replace(/^\.$/, '') } });
  }
  if (apply && rows.length > 0) await lockedIdle(ctx, ctx.home, async () => {
    for (const r of rows) {
      // Links first: a run stopped here still finds this exercise by its old repo.
      await repointPackages(r.exercise, ctx.home, old, next);
      await writeRoot(r.exercise, r.data);
      await linkPackages(await placeOf(r.exercise, ctx.settings), ctx.settings);
    }
  });
  return rows.map(({ data, ...r }) => r);
}
