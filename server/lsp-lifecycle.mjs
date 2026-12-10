// Language server lifecycle: the parts that must work even after the IDE
// process that started a server is gone (SIGKILL, OOM, the SIGKILL fallback
// in `gh-md-editor down` / `upgrade`), plus the on-disk caches.
//
// Each IDE process records the servers it runs in
// <cache>/lsp-pids/<ide pid>.json as {pid, pgid, sid, start}. `start` is the
// kernel's process start time, so a pid the kernel has since handed to an
// unrelated process is never mistaken for one of ours. The next IDE to start
// (and `down` right after a SIGKILL) sweeps every file whose IDE is dead.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const cacheHome = () => process.env.GH_MD_EDITOR_HOME || path.join(os.homedir(), '.cache', 'gh-md-editor');
const pidsDir = () => path.join(cacheHome(), 'lsp-pids');

// ---------------------------------------------------------------------------
// Process table

// Every process as {pid, pgid, sid, start}. Linux reads /proc (start is in
// clock ticks since boot); elsewhere `ps` (start is epoch seconds). Values
// are only ever compared within one platform, so the units never mix.
export function processTable() {
  if (process.platform === 'linux') {
    const out = [];
    let names = [];
    try { names = readdirSync('/proc'); } catch { return out; }
    for (const n of names) {
      if (!/^\d+$/.test(n)) continue;
      const p = procStat(Number(n));
      if (p) out.push(p);
    }
    return out;
  }
  const r = spawnSync('ps', ['-axo', 'pid=,pgid=,lstart='], { encoding: 'utf8', timeout: 5000 });
  if (r.status !== 0) return [];
  const out = [];
  for (const line of r.stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const t = Date.parse(m[3]);
    out.push({ pid: Number(m[1]), pgid: Number(m[2]), sid: null, start: Number.isNaN(t) ? null : Math.floor(t / 1000) });
  }
  return out;
}

function procStat(pid) {
  let raw;
  try { raw = readFileSync(`/proc/${pid}/stat`, 'utf8'); } catch { return null; }
  // The command name is in parens and may itself contain ') ', so split on
  // the last one. Field 3 (state) is rest[0]; field N is rest[N - 3].
  const rest = raw.slice(raw.lastIndexOf(')') + 2).split(' ');
  return { pid, pgid: Number(rest[2]), sid: Number(rest[3]), start: Number(rest[19]) };
}

export function processStart(pid) {
  if (process.platform === 'linux') return procStat(pid)?.start ?? null;
  const r = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 3000 });
  const t = Date.parse((r.stdout || '').trim());
  return Number.isNaN(t) ? null : Math.floor(t / 1000);
}

// ---------------------------------------------------------------------------
// Pidfile for this IDE process

const self = { file: null, start: null, entries: new Map() };

export function lspRecord(id, pid, kind) {
  if (!pid) return;
  if (!self.file) {
    self.file = path.join(pidsDir(), `${process.pid}.json`);
    self.start = processStart(process.pid);
  }
  self.entries.set(id, { pid, pgid: pid, sid: pid, start: processStart(pid), kind });
  writeSelf();
}

export function lspUnrecord(id) {
  if (!self.entries.delete(id)) return;
  writeSelf();
}

// On a clean exit every server was just killed; nothing is left to sweep.
export function lspDropPidfile() {
  if (self.file) try { rmSync(self.file, { force: true }); } catch {}
}

function writeSelf() {
  try {
    if (!self.entries.size) return lspDropPidfile();
    mkdirSync(pidsDir(), { recursive: true });
    const tmp = `${self.file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ idePid: process.pid, ideStart: self.start, servers: [...self.entries.values()] }) + '\n', { mode: 0o600 });
    renameSync(tmp, self.file);
  } catch {}
}

// ---------------------------------------------------------------------------
// Sweep

// Kills what is left of the language servers recorded by IDE processes that
// are no longer running. `onlyIdePid` restricts it to one file (used by
// `down` after its SIGKILL fallback). Returns [{idePid, kind, pids}].
export function lspSweepOrphans({ onlyIdePid = null, log = () => {} } = {}) {
  const dir = pidsDir();
  let files = [];
  try { files = readdirSync(dir).filter((f) => /^\d+\.json$/.test(f)); } catch { return []; }
  if (onlyIdePid != null) files = files.filter((f) => f === `${onlyIdePid}.json`);
  if (!files.length) return [];
  const table = processTable();
  const byPid = new Map(table.map((p) => [p.pid, p]));
  const swept = [];
  for (const f of files) {
    const file = path.join(dir, f);
    let rec;
    try { rec = JSON.parse(readFileSync(file, 'utf8')); } catch { rmSync(file, { force: true }); continue; }
    const idePid = Number(rec.idePid ?? f.slice(0, -5));
    if (idePid === process.pid) continue;
    const ide = byPid.get(idePid);
    // Same pid AND same start time: that IDE is still running and owns them.
    if (ide && (rec.ideStart == null || ide.start === rec.ideStart)) continue;
    for (const e of Array.isArray(rec.servers) ? rec.servers : []) {
      const pids = orphansOf(e, table);
      for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch {} }
      if (pids.length) {
        swept.push({ idePid, kind: e.kind, pids });
        log(`language servers: swept ${pids.length} leftover process${pids.length === 1 ? '' : 'es'} of ${e.kind ?? 'a server'} (pids ${pids.join(', ')}) from gh-md-editor pid ${idePid}, which is gone`);
      }
    }
    rmSync(file, { force: true });
  }
  return swept;
}

// The processes still in a recorded server's group or session. The kernel
// never hands out a pid that is still some live group's or session's id, so
// while any member is alive the id is still ours. The one case to rule out is
// the leader slot itself being reused after the whole group emptied: a live
// process with pid == pgid whose start time differs from the recorded one.
function orphansOf(e, table) {
  if (!e || !e.pgid || e.start == null) return [];
  const leader = table.find((p) => p.pid === e.pgid);
  if (leader && leader.start !== e.start) return [];
  return table
    .filter((p) => p.pid !== process.pid && p.start != null && p.start >= e.start
      && (p.pgid === e.pgid || (e.sid && p.sid === e.sid)))
    .map((p) => p.pid);
}

// ---------------------------------------------------------------------------
// Parent-death signal

// Linux only: `setpriv --pdeathsig KILL` makes the kernel SIGKILL the server
// the moment the IDE dies, by any means. It covers the leader only (a fork
// clears it), so the sweep above still handles workers.
let setprivPath;
export function pdeathsigWrap(cmd, args) {
  if (process.platform !== 'linux' || process.env.GH_MD_EDITOR_NO_PDEATHSIG) return { cmd, args };
  if (setprivPath === undefined) {
    setprivPath = null;
    for (const d of (process.env.PATH || '').split(path.delimiter).concat(['/usr/bin', '/bin'])) {
      const p = path.join(d || '.', 'setpriv');
      if (existsSync(p)) {
        const r = spawnSync(p, ['--pdeathsig', 'KILL', '--', 'true'], { timeout: 3000 });
        if (r.status === 0) setprivPath = p;
        break;
      }
    }
  }
  return setprivPath ? { cmd: setprivPath, args: ['--pdeathsig', 'KILL', '--', cmd, ...args] } : { cmd, args };
}

// ---------------------------------------------------------------------------
// Caches

const DAY = 24 * 3600 * 1000;
export const JDTLS_MAX_AGE_MS = 30 * DAY;
export const JDTLS_CAP_BYTES = 2 * 1024 ** 3;

export const jdtlsRoot = () => path.join(cacheHome(), 'jdtls');

// Size in bytes via `du -sk`, which is far cheaper than walking in JS.
export function duBytes(p) {
  return new Promise((resolve) => {
    if (!existsSync(p)) return resolve(0);
    const c = spawn('du', ['-sk', p], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    c.stdout.on('data', (d) => (out += d));
    c.on('error', () => resolve(null));
    c.on('close', () => {
      const n = parseInt(out, 10);
      resolve(Number.isNaN(n) ? null : n * 1024);
    });
  });
}

// One row per jdtls data dir. `folder.txt`, written when a server starts,
// names the project the index belongs to; dirs from before it existed only
// have their mtime to go on.
export async function jdtlsDirs(inUse) {
  const root = jdtlsRoot();
  let names = [];
  try { names = await fsp.readdir(root); } catch { return []; }
  const rows = [];
  for (const id of names) {
    const dir = path.join(root, id);
    let st;
    try { st = statSync(dir); } catch { continue; }
    if (!st.isDirectory()) continue;
    let folder = null;
    try { folder = readFileSync(path.join(dir, 'folder.txt'), 'utf8').trim() || null; } catch {}
    rows.push({
      id,
      dir,
      folder,
      folderExists: folder ? existsSync(folder) : null,
      lastUsed: st.mtimeMs,
      bytes: await duBytes(dir),
      inUse: inUse.has(dir),
    });
  }
  return rows;
}

// jdtls data dirs: drop those whose project is gone or that were not used for
// 30 days, then oldest first until the total is under the cap. A dir a
// running server uses is never touched. `all` drops every unused one.
export async function lspPruneCaches({ inUse = new Set(), all = false, now = Date.now(), maxAgeMs = JDTLS_MAX_AGE_MS, capBytes = JDTLS_CAP_BYTES, log = () => {} } = {}) {
  const rows = await jdtlsDirs(inUse);
  const removed = [];
  const drop = (r, why) => {
    try { rmSync(r.dir, { recursive: true, force: true }); removed.push({ id: r.id, bytes: r.bytes, why }); } catch {}
  };
  const keep = [];
  for (const r of rows) {
    if (r.inUse) { keep.push(r); continue; }
    if (all) drop(r, 'cleared');
    else if (r.folderExists === false) drop(r, 'project folder is gone');
    else if (now - r.lastUsed > maxAgeMs) drop(r, `unused for ${Math.floor((now - r.lastUsed) / DAY)} days`);
    else keep.push(r);
  }
  let total = keep.reduce((n, r) => n + (r.bytes ?? 0), 0);
  for (const r of keep.filter((k) => !k.inUse).sort((a, b) => a.lastUsed - b.lastUsed)) {
    if (total <= capBytes) break;
    drop(r, 'over the size cap');
    total -= r.bytes ?? 0;
  }
  for (const r of removed) log(`language servers: removed jdtls index ${r.id} (${r.why})`);
  return removed;
}

// Caches the IDE uses but does not own: shared with every other npm and uv
// user on the host, so they are only ever measured, never pruned here.
export function sharedCaches() {
  const npmCache = process.env.npm_config_cache || path.join(os.homedir(), '.npm');
  const uvCache = process.env.UV_CACHE_DIR || (process.env.XDG_CACHE_HOME
    ? path.join(process.env.XDG_CACHE_HOME, 'uv')
    : path.join(os.homedir(), process.platform === 'darwin' ? 'Library/Caches/uv' : '.cache/uv'));
  return [
    { name: 'npx', dir: path.join(npmCache, '_npx'), note: 'shared with every npx user; `npm cache verify` garbage-collects npm' },
    { name: 'uv', dir: uvCache, note: 'shared with every uv user; `uv cache prune` removes unused entries' },
  ];
}
