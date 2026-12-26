// Finding <anywhere>/teaching-exercises/ folders without straining the host.
//
// A bounded walk on demand, cached for a minute; there is no watcher and no
// timer. Only the places are cached, never what is in them: the caller reads
// topics and attempts from disk each time, so a verdict is never stale.
import { promises as fs } from 'node:fs';
import { existsSync } from 'node:fs';
import path from 'node:path';

export const EX_SKIP = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__', 'dist', 'build', 'target', '.cache']);
export const EX_ROOT = 'teaching-exercises';
// The practice space of `gh-md-editor demo` holds this file. Only a server whose
// own home is in there may list its exercises.
export const DEMO_MARKER = '.gmd-demo';
export function inDemoSpace(abs) {
  for (let dir = path.resolve(abs); ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, DEMO_MARKER))) return true;
    if (dir === path.dirname(dir)) return false;
  }
}
export const IS_DEMO = !!process.env.GH_MD_EDITOR_HOME && existsSync(path.join(process.env.GH_MD_EDITOR_HOME, '..', DEMO_MARKER));
const DATED = /^\d{8}$/;
const LIMITS = { depth: 10, parallel: 16, reads: 20_000, ms: 2_000, ttl: 60_000, folders: 50 };

// Run `work` over `items`, at most `n` at a time, keeping the order.
export async function pool(items, n, work) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await work(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return out;
}

const readDir = (abs) => fs.readdir(abs, { withFileTypes: true }).catch(() => []);
const isRealDir = async (abs) => !!(await fs.lstat(abs).catch(() => null))?.isDirectory();

// tmp/ holds scratch copies, so only tmp/YYYYMMDD/teaching-exercises counts.
// Links on that way are not followed; `links` collects them.
export async function datedRoots(tmpAbs, links = []) {
  const all = (await readDir(tmpAbs)).filter((e) => DATED.test(e.name));
  const dated = all.filter((e) => e.isDirectory());
  links.push(...all.filter((e) => e.isSymbolicLink()).map((e) => path.join(tmpAbs, e.name)));
  const found = [];
  for (const e of dated) {
    const abs = path.join(tmpAbs, e.name, EX_ROOT);
    if (await isRealDir(abs)) found.push(abs);
    else if ((await fs.lstat(abs).catch(() => null))?.isSymbolicLink()) links.push(abs);
  }
  return found;
}

// A start inside a teaching-exercises/ tree, at a topic, an exercise or deeper:
// the tree's root, and the topic or exercise folder the start sits in. Walking
// down from such a start finds no root, so the root is taken from the path, and
// `only` keeps the listing to what is under the start. Null for any other start.
export function treeScope(start) {
  const parts = start.split(path.sep);
  const i = parts.lastIndexOf(EX_ROOT);
  if (i === -1 || i === parts.length - 1) return null;
  return { root: parts.slice(0, i + 1).join(path.sep), only: parts.slice(0, i + 3).join(path.sep) };
}

// Whether an exercise folder is one a scan restricted to `only` may list.
export const withinScope = (exAbs, only) => !only || exAbs === only || exAbs.startsWith(only + path.sep);

export function createScanner(overrides = {}) {
  const limits = { ...LIMITS, ...overrides };
  const cache = new Map(); // start folder → { at, promise }
  const stats = { scans: 0 };

  // The start folder itself is exempt from the tmp rule, so opening a scratch
  // folder directly still finds what is in it.
  async function walk(start) {
    stats.scans += 1;
    if (path.basename(start) === EX_ROOT) return { roots: [start], tmps: [], links: [], partial: false };
    const roots = [];
    const tmps = [];
    const others = []; // every other link, for `exercises move`
    const links = []; // where exercises would be looked for, were it no link
    const deadline = Date.now() + limits.ms;
    let reads = 0;
    let partial = false;
    let level = [start];
    for (let depth = 0; level.length > 0 && depth <= limits.depth; depth++) {
      const below = [];
      await pool(level, limits.parallel, async (dir) => {
        if (reads >= limits.reads || Date.now() > deadline) { partial = true; return; }
        reads += 1;
        const entries = await readDir(dir);
        if (!IS_DEMO && entries.some((e) => e.name === DEMO_MARKER)) return;
        for (const e of entries) {
          // isDirectory() is false for a symlink, so links are never followed.
          if (e.isSymbolicLink() && (e.name === 'tmp' || e.name === EX_ROOT)) links.push(path.join(dir, e.name));
          else if (e.isSymbolicLink() && !EX_SKIP.has(e.name) && !e.name.startsWith('.')) others.push(path.join(dir, e.name));
          if (!e.isDirectory() || EX_SKIP.has(e.name)) continue;
          const abs = path.join(dir, e.name);
          if (e.name === EX_ROOT) roots.push(abs);
          else if (e.name === 'tmp') tmps.push(abs);
          else if (!e.name.startsWith('.')) below.push(abs);
        }
      });
      level = below;
    }
    for (const found of await pool(tmps, limits.parallel, (tmp) => datedRoots(tmp, links))) roots.push(...found);
    return { roots, tmps, links, others, partial };
  }

  // Simultaneous callers share one walk. On a warm cache the usual places are
  // looked at again (the start folder, its tmp/, and every tmp/ the walk saw):
  // a few reads, and an exercise created a second ago is there.
  async function find(start, fresh = false) {
    if (!IS_DEMO && inDemoSpace(start)) return { roots: [], partial: false };
    // Inside a tree the answer comes from the path alone: no walk, no cache.
    const scope = treeScope(start);
    if (scope) return { roots: [scope.root], partial: false, only: scope.only };
    let hit = cache.get(start);
    const warm = !!hit && (!hit.done || (!fresh && Date.now() - hit.at < limits.ttl));
    if (!warm) {
      hit = { at: Date.now(), done: false, promise: null };
      hit.promise = walk(start).finally(() => { hit.done = true; });
      cache.delete(start);
      cache.set(start, hit);
      if (cache.size > limits.folders) cache.delete(cache.keys().next().value);
      const { roots, tmps, links, others, partial } = await hit.promise;
      return { roots: [...new Set(roots)], tmps, links, others, partial };
    }
    const { roots, tmps, partial } = await hit.promise;
    const all = new Set(roots);
    const direct = path.join(start, EX_ROOT);
    if (await isRealDir(direct)) all.add(direct);
    const ownTmp = path.join(start, 'tmp');
    const places = [...new Set([...tmps, ...((await isRealDir(ownTmp)) ? [ownTmp] : [])])];
    for (const found of await pool(places, limits.parallel, (tmp) => datedRoots(tmp))) for (const r of found) all.add(r);
    return { roots: [...all], partial };
  }

  return { find, clear: () => cache.clear(), stats };
}
