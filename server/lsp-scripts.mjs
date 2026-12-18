// Python files that are not part of the opened workspace's own project: a
// script that declares its dependencies in a `# /// script` header (PEP 723),
// and everything inside an exercise folder. Each gets a language server rooted
// at its own folder, with the environment uv keeps for the script.
//
// Nothing is written next to the script: uv builds the environment in its own
// cache, the same one `uv run` uses.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';

const UV_TIMEOUT_MS = 120_000;
const RETRY_FAILED_MS = 60_000;

// The text between `# /// script` and `# ///`, or null. Regex from PEP 723.
export function scriptMetadata(text) {
  const m = /^# \/\/\/ script[ \t]*\r?\n((?:^#(?:| .*)\r?\n)+?)^# \/\/\/[ \t]*\r?$/m.exec(text);
  return m ? m[1] : null;
}

// The exercise folder holding a path: <...>/teaching-exercises/<topic>/<slug>.
export function exerciseFolderOf(abs) {
  const parts = abs.split(path.sep);
  const i = parts.lastIndexOf('teaching-exercises');
  return i === -1 || parts.length < i + 4 ? null : parts.slice(0, i + 3).join(path.sep);
}

async function metadataOf(file) {
  try { return scriptMetadata(await fs.readFile(file, 'utf8')); } catch { return null; }
}

// {folder, script, metadata, exercise} for a file that should have its own
// server, else null. A file in an exercise without a header of its own (one
// under snapshot/) borrows the header of the exercise's script: ex.py, or the
// file `entrypointOf(folder)` names.
export async function scriptScope(fileAbs, entrypointOf = async () => null) {
  if (!/\.pyi?$/i.test(fileAbs)) return null;
  const exercise = exerciseFolderOf(fileAbs);
  const own = await metadataOf(fileAbs);
  if (!exercise) return own ? { folder: path.dirname(fileAbs), script: fileAbs, metadata: own, exercise: false } : null;
  const ex = path.join(exercise, (await entrypointOf(exercise)) ?? 'ex.py');
  const shared = await metadataOf(ex);
  if (shared) return { folder: exercise, script: ex, metadata: shared, exercise: true };
  return { folder: exercise, script: own ? fileAbs : null, metadata: own, exercise: true };
}

// First-party roots. Must be spelled out: ty gives a script with a header none
// at all. snapshot/ is a root of its own because exercises put it on sys.path.
export function scriptRoots(folder) {
  const snapshot = path.join(folder, 'snapshot');
  return existsSync(snapshot) ? [folder, snapshot] : [folder];
}

// The folder as a ty `src.include` pattern that matches only itself. ty rejects
// a pattern holding a bare space, `(`, `@` and others, and then fails to load
// the project. It has no escape for a backslash in a name: `?` is any one
// character.
export function folderPattern(folder) {
  return folder.split(path.sep).join('/')
    .replace(/[^\p{L}\p{N}/._-]/gu, (c) => (c === '\\' ? '?' : `\\${c}`));
}

function runUv(uv, args) {
  return new Promise((resolve) => {
    const child = spawn(uv, args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: UV_TIMEOUT_MS });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    child.on('error', (e) => resolve({ ok: false, out: '', err: e.message }));
    child.on('close', (code, signal) => resolve({ ok: code === 0, out: out.trim(), err: signal ? 'uv timed out' : err.trim() }));
  });
}

const builds = new Map(); // script path -> {key, at, failed, promise}

// Builds the script's environment, or reuses it while the header is unchanged,
// so editing the code below the header never runs uv. Resolves to {python} or
// {error}; it never throws. A failure is retried after a minute.
export function scriptEnvironment({ script, metadata }, uv) {
  if (!uv) return Promise.resolve({ error: 'uv is not on PATH, so packages this script declares cannot be found' });
  const key = createHash('sha256').update(metadata).digest('hex');
  const prev = builds.get(script);
  // `uv cache clean` takes a built environment away.
  const usable = prev?.failed ? Date.now() - prev.at <= RETRY_FAILED_MS : !prev?.python || existsSync(prev.python);
  if (prev?.key === key && usable) return prev.promise;
  const build = { key, at: Date.now(), failed: false, python: null, promise: null };
  build.promise = (async () => {
    // A lock file beside the script is the user's: --frozen reads it and never
    // rewrites it. Without one, uv writes none.
    const frozen = existsSync(`${script}.lock`) ? ['--frozen'] : [];
    const sync = ['sync', '--quiet', ...frozen, '--script', script];
    let synced = await runUv(uv, sync);
    // Without a network uv may still have everything in its cache.
    if (!synced.ok) {
      const cached = await runUv(uv, [...sync, '--offline']);
      if (cached.ok) synced = cached;
    }
    const found = synced.ok ? await runUv(uv, ['python', 'find', '--script', script]) : synced;
    if (found.ok && found.out) {
      build.python = found.out;
      return { python: found.out };
    }
    build.failed = true;
    build.at = Date.now();
    return { error: `uv could not build this script's environment: ${found.err || 'no interpreter found'}` };
  })();
  builds.set(script, build);
  return build.promise;
}

// The user asked to try again now, not in a minute.
export function forgetFailedBuild({ script }) {
  if (builds.get(script)?.failed) builds.delete(script);
}

// Which files get a server of their own, from the user's settings: files in
// exercise folders (the default), every script with a header, or none.
export function scopeAllowed(scope, settings) {
  const mode = settings['python.scriptEnvironments'];
  if (!scope || (mode !== 'exercises' && mode !== 'all')) return false;
  return scope.exercise ? settings['exercises.enabled'] === true : mode === 'all';
}

// Script servers alive at once. Each is a separate process of some 100 MB.
export const SCRIPT_SERVERS_MAX = 3;

// The sessions to stop so that at most the cap stays, used longest ago first.
// Only those with no open file are ever picked: stopping one whose file is
// open makes that tab ask for it back, which stops the next one, in a loop.
// When every one has a file open the cap is exceeded instead. `keep` is never
// picked.
export function scriptServersToStop(sessions, keep) {
  const idle = sessions.filter((s) => s !== keep && s.openDocs().size === 0);
  idle.sort((a, b) => a.script.usedAt - b.script.usedAt);
  return idle.slice(0, Math.max(0, sessions.length - SCRIPT_SERVERS_MAX));
}

// While the environment is being built every package looks missing. Those
// reports are held back; everything else goes through.
export function withoutImportErrors(diagnostics) {
  return diagnostics.filter((d) => !['unresolved-import', 'import-not-found'].includes(String(d.code)));
}
