// A full text copy of one exercise folder, so it can be read and re-created
// after the folder is deleted: what the sync client uploads, and what a
// restore writes back.
//
// The copy is the folder as the learner last left it, `.grade/` included so a
// restore can be graded again. Left out, each named in `skipped` with a
// reason: `.grade/attempts.jsonl`, symlinks, build and tool folders, any
// hidden folder but `.grade`, hidden files and files named like secrets
// (`excluded`), files with a NUL byte or that are
// not UTF-8 (`binary`), files over 64 KB (`too-large`), and whatever does not
// fit in 256 KB / 200 files / 6 levels (`over-cap`). The cloud service checks
// the same caps and path rules (cloud/progress-sync/index.mjs).
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

const MAX_FILE = 64 * 1024;
const MAX_BYTES = 256 * 1024;
const MAX_FILES = 200;
const MAX_DEPTH = 6;
const MAX_PATH = 300;
const MAX_WALK = 5000;   // entries looked at before the rest of a huge tree is ignored
const MAX_SKIPPED = 200;
const SNIFF = 8 * 1024;
const EXCLUDED_DIRS = new Set(['.git', 'node_modules', '.venv', '__pycache__', '.pytest_cache', '.mypy_cache', 'dist', 'build']);
// Files that usually hold secrets, by name only: every hidden file, .env and key
// files, Terraform variables, password stores, and credentials, secrets and
// service account files with a data extension or none, whatever comes before the
// word (so gcp-credentials.json is left out and secrets_quiz.py is kept). They
// never leave the host.
const SECRET_FILE = /^\.|\.env\.|\.(env|pem|key|ppk|p12|pfx|jks|keystore|kdbx|tfvars)$|^id_(rsa|dsa|ecdsa|ed25519)$|^(credentials?|secrets?)$|^(.*[-_.])?(credentials?|secrets?|service[-_]?account)([-_.].*)?\.(json|ya?ml|toml|ini|txt|csv)$/i;
const ATTEMPTS = '.grade/attempts.jsonl';
const STARTER = '.grade/starter/';
const RESTORED = '.grade/restored.json';
// Names folders of this host: never in a copy, not even as left out, and never
// taken from one.
const ROOT_FILE = '.grade/root.json';
const STAND_IN = '.grade/stand-in.json'; // about one folder on one host (stand-ins.mjs)
const RESTORED_RE = /^[a-z0-9-]{1,40}~[a-f0-9]{16}$/;

const utf8 = new TextDecoder('utf-8', { fatal: true });
const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

// Why a blueprint path is unsafe to send or to write, or null. Relative,
// `/`-separated, no `..` or `.` or empty segment, no `\` or NUL, at most 300
// chars and 6 levels.
export function pathProblem(p) {
  if (typeof p !== 'string' || !p) return 'empty path';
  if (p.length > MAX_PATH) return `longer than ${MAX_PATH} chars`;
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) return 'absolute path';
  if (p.includes('\\') || p.includes('\0')) return 'contains \\ or NUL';
  const parts = p.split('/');
  if (parts.some((s) => s === '' || s === '.' || s === '..')) return 'empty, . or .. segment';
  if (parts.length > MAX_DEPTH) return `deeper than ${MAX_DEPTH} levels`;
  return null;
}

// sha1 over the sorted list of `path\0text\0`; the service computes the same.
export function blueprintHash(files) {
  const h = createHash('sha1');
  for (const f of [...files].sort(byPath)) h.update(`${f.path}\0${f.text}\0`);
  return h.digest('hex');
}

// Every candidate file under exAbs as `a/b/c` paths, plus what was left out.
async function walk(exAbs) {
  const files = [];
  const skipped = [];
  let seen = 0;
  async function visit(dirAbs, rel, depth) {
    const ents = await fs.readdir(dirAbs, { withFileTypes: true }).catch(() => []);
    ents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of ents) {
      if (++seen > MAX_WALK) return;
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) { skipped.push({ path: p, reason: 'excluded' }); continue; }
      if (e.isDirectory()) {
        const hidden = e.name.startsWith('.') && !(depth === 0 && e.name === '.grade');
        if (hidden || EXCLUDED_DIRS.has(e.name)) { skipped.push({ path: p, reason: 'excluded' }); continue; }
        if (depth + 1 >= MAX_DEPTH) { skipped.push({ path: p, reason: 'over-cap' }); continue; }
        await visit(path.join(dirAbs, e.name), p, depth + 1);
        continue;
      }
      if (!e.isFile() || p === ROOT_FILE || p === STAND_IN) continue;
      if (SECRET_FILE.test(e.name)) { skipped.push({ path: p, reason: 'excluded' }); continue; }
      if (p === ATTEMPTS) { skipped.push({ path: p, reason: 'excluded' }); continue; }
      if (pathProblem(p)) { skipped.push({ path: p.replace(/[\\\0]/g, '?').slice(0, MAX_PATH), reason: 'excluded' }); continue; }
      files.push({ path: p, abs: path.join(dirAbs, e.name) });
    }
  }
  await visit(exAbs, '', 0);
  return { files, skipped };
}

// The file's text, or the reason it is left out.
async function readText(abs) {
  const st = await fs.lstat(abs).catch(() => null);
  if (!st?.isFile()) return { reason: 'excluded' };
  if (st.size > MAX_FILE) return { reason: 'too-large' };
  const buf = await fs.readFile(abs).catch(() => null);
  if (!buf) return { reason: 'excluded' };
  if (buf.length > MAX_FILE) return { reason: 'too-large' };
  if (buf.subarray(0, SNIFF).includes(0)) return { reason: 'binary' };
  try {
    return { text: utf8.decode(buf), bytes: buf.length };
  } catch {
    return { reason: 'binary' };
  }
}

// → {hash, files: [{path, text}], skipped: [{path, reason}], bytes} for the
// exercise folder exAbs. `entry` is its entrypoint relative to the folder
// (or null); it is kept right after README.md and .grade/task.md when the
// caps bite.
export async function collectBlueprint(exAbs, entry) {
  const { files: found, skipped } = await walk(exAbs);
  const first = ['README.md', '.grade/task.md', entry ? entry.split(path.sep).join('/') : null].filter(Boolean);
  const rank = (p) => { const i = first.indexOf(p); return i === -1 ? first.length : i; };
  found.sort((a, b) => rank(a.path) - rank(b.path) || byPath(a, b));

  const files = [];
  let bytes = 0;
  for (const f of found) {
    if (files.length >= MAX_FILES) { skipped.push({ path: f.path, reason: 'over-cap' }); continue; }
    const r = await readText(f.abs);
    if (r.reason) { skipped.push({ path: f.path, reason: r.reason }); continue; }
    if (bytes + r.bytes > MAX_BYTES) { skipped.push({ path: f.path, reason: 'over-cap' }); continue; }
    files.push({ path: f.path, text: r.text });
    bytes += r.bytes;
  }
  // A delete or a move renames the folder away, also in the middle of this: what
  // was read then is not the exercise, and must not replace a good copy.
  const gone = !(await fs.stat(exAbs).catch(() => null))?.isDirectory();
  return { hash: blueprintHash(files), files, skipped: skipped.slice(0, MAX_SKIPPED), bytes, gone };
}

// Whether a copy lacks something useful. The attempts file is left out of every
// copy on purpose, so on its own it does not count.
export function isPartial(skipped, legacy) {
  return legacy === true || (Array.isArray(skipped) && skipped.some((s) => s?.path !== ATTEMPTS));
}

const unsafe = (msg) => Object.assign(new Error(msg), { code: 'EUNSAFE' });

// The copy's files with each `.grade/starter/<path>` put over `<path>`, or null
// when a fresh start is not possible: no starting files, or one was left out of
// the copy (too large, say) while the learner's version of it was kept, which
// would hand back the old answer as if it were new. Files the learner added
// under other names stay. Throws `EUNSAFE` for a starting file that would land
// outside the exercise or inside its `.grade/`.
export function freshFiles(files, skipped = []) {
  const starters = files.filter((f) => f.path.startsWith(STARTER))
    .map((f) => ({ path: f.path.slice(STARTER.length), text: f.text }));
  if (starters.length === 0) return null;
  for (const s of starters) {
    const bad = pathProblem(s.path) ?? (/^\.grade(\/|$)/i.test(s.path) ? 'inside .grade' : null);
    if (bad) throw unsafe(`refusing the starting file ${JSON.stringify(s.path.slice(0, 80))}: ${bad}`);
  }
  // One path is the other, or a folder the other needs.
  const clash = (a, b) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  const lost = skipped.filter((s) => s.path.startsWith(STARTER)).map((s) => s.path.slice(STARTER.length));
  if (lost.some((p) => files.some((f) => clash(f.path, p)))) return null;
  return [...files.filter((f) => !starters.some((s) => clash(f.path, s.path))), ...starters];
}

const inside = (child, parent) => child === parent || child.startsWith(parent + path.sep);

// Writes blueprint.files into targetAbs, a folder that must not exist yet,
// then `.grade/restored.json` = {from: {host, id, path}, restoredAt, partial}.
// `within` is the folder nothing may land outside of (the served folder):
// the parent of targetAbs must resolve inside it, symlinks followed, and so
// must every written file. Every path is checked before anything is written;
// files are created with `wx`, so nothing existing is ever overwritten. On a
// failure after the folder was made, the folder is removed again.
// → {files, partial}. Throws an Error with `code` 'EEXIST' when the folder
// exists, 'EUNSAFE' for a path that would escape.
export async function restoreBlueprint(targetAbs, blueprint, from, within = path.dirname(targetAbs)) {
  const list = (Array.isArray(blueprint?.files) ? blueprint.files : []).filter((f) => f?.path !== RESTORED && ![ROOT_FILE, STAND_IN].includes(String(f?.path).toLowerCase()));
  for (const f of list) {
    const bad = pathProblem(f?.path);
    if (bad) throw unsafe(`refusing to write ${JSON.stringify(String(f?.path).slice(0, 80))}: ${bad}`);
    if (typeof f.text !== 'string') throw unsafe(`${f.path} has no text`);
  }
  if (new Set(list.map((f) => f.path)).size !== list.length) throw unsafe('the copy names one file twice');

  const withinReal = await fs.realpath(within);
  const parent = path.dirname(targetAbs);
  if (!inside(path.resolve(parent), path.resolve(within))) throw unsafe('the target is outside the served folder');
  // Check the deepest folder that exists before creating the rest, so a
  // symlinked `tmp` pointing elsewhere never gets folders made through it.
  let existing = path.resolve(parent);
  while (!(await fs.lstat(existing).catch(() => null)) && existing !== path.dirname(existing)) existing = path.dirname(existing);
  if (!inside(await fs.realpath(existing), withinReal)) throw unsafe('the target folder resolves outside the served folder');
  await fs.mkdir(parent, { recursive: true });
  const parentReal = await fs.realpath(parent);
  if (!inside(parentReal, withinReal)) throw unsafe('the target folder resolves outside the served folder');
  const target = path.join(parentReal, path.basename(targetAbs));
  await fs.mkdir(target); // EEXIST when it is there, even as a symlink

  try {
    const targetReal = await fs.realpath(target);
    for (const f of list) {
      const abs = path.join(targetReal, ...f.path.split('/'));
      await fs.mkdir(path.dirname(abs), { recursive: true });
      const dirReal = await fs.realpath(path.dirname(abs));
      if (!inside(dirReal, targetReal)) throw unsafe(`${f.path} resolves outside the restored folder`);
      await fs.writeFile(abs, f.text, { flag: 'wx' });
      if (!inside(await fs.realpath(abs), targetReal)) throw unsafe(`${f.path} resolves outside the restored folder`);
    }
    const partial = isPartial(blueprint?.skipped, blueprint?.legacy);
    await fs.mkdir(path.join(targetReal, '.grade'), { recursive: true });
    const marker = { from: { host: String(from?.host ?? ''), id: String(from?.id ?? ''), path: String(from?.path ?? '') }, restoredAt: new Date().toISOString(), partial };
    await fs.writeFile(path.join(targetReal, '.grade', 'restored.json'), JSON.stringify(marker, null, 2) + '\n', { flag: 'wx' });
    return { files: list.length, partial };
  } catch (e) {
    await fs.rm(target, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
}

// → `host~id` of the archived exercise this folder was restored from, or null.
export async function readRestored(exAbs) {
  try {
    const raw = JSON.parse(await fs.readFile(path.join(exAbs, '.grade', 'restored.json'), 'utf8'));
    const key = `${raw?.from?.host}~${raw?.from?.id}`;
    return RESTORED_RE.test(key) ? key : null;
  } catch {
    return null;
  }
}
