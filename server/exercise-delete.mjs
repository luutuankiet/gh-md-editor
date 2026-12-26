// Deleting an exercise for good. Every check works on the real path, the
// preview hands out a token naming the exact folder it looked at, and the
// folder is renamed and looked at again before anything inside is removed.
import { promises as fs } from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { EX_ROOT, pool } from './exercise-scan.mjs';

const LEFTOVER = /^\.deleting-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LEFTOVER_AGE_MS = 10 * 60_000;
const GRADE_FILES = ['prompt.md', 'task.md', 'attempts.jsonl'];

export class Refusal extends Error {}

const lstat = (abs) => fs.lstat(abs, { bigint: true }).catch(() => null);

// Which folder this is, wherever it is moved. The birth time is part of it
// because a file system hands a freed inode number straight to the next folder.
async function identityOf(dir) {
  const parts = [await lstat(dir), await lstat(path.join(dir, '.grade'))];
  if (!parts.every((st) => st?.isDirectory())) return null;
  return parts.map((st) => `${st.dev}:${st.ino}:${st.birthtimeNs}`).join('/');
}

const tokenOf = (real, identity) => crypto.createHash('sha256').update(`${real}\n${identity}`).digest('hex').slice(0, 32);

// Files and allocated bytes, never through a symlink.
export async function measure(dir) {
  let files = 0;
  let bytes = 0;
  let level = [dir];
  while (level.length > 0) {
    const below = [];
    await pool(level, 16, async (d) => {
      const ents = await fs.readdir(d, { withFileTypes: true }).catch(() => []);
      for (const e of ents) {
        const st = await fs.lstat(path.join(d, e.name)).catch(() => null);
        bytes += (st?.blocks ?? 0) * 512;
        if (e.isDirectory()) below.push(path.join(d, e.name));
        else files += 1;
      }
    });
    level = below;
  }
  return { files, bytes };
}

// The one gate to deletion: → {real, identity, token} or a Refusal.
export async function checkDeletable(input, { toAbs, exerciseDirOf, root, exerciseHome, isGrading }) {
  if (typeof input !== 'string' || !input || input.includes('\0')) throw new Refusal('not a path');
  if (input.split(/[\\/]/).includes('..')) throw new Refusal('the path contains ".."');
  const abs = toAbs(input);
  if (!abs) throw new Refusal('the path is outside the served folder');
  const real = await fs.realpath(abs).catch(() => null);
  if (!real) throw new Refusal('the exercise is gone');
  // toAbs already resolved the served folder itself, so any difference left
  // is a symlink in the part the client named.
  if (real !== abs) throw new Refusal('the path goes through a symlink');
  if (exerciseDirOf(real) !== real || path.basename(real).startsWith('.')) throw new Refusal(`not an exercise folder (${EX_ROOT}/<topic>/<exercise>)`);
  for (const dir of [real, path.dirname(real), path.dirname(path.dirname(real))]) {
    if (!(await lstat(dir))?.isDirectory()) throw new Refusal('not a real folder');
  }
  const home = await fs.realpath(process.env.HOME || os.homedir()).catch(() => os.homedir());
  for (const keep of [root, home, exerciseHome].filter(Boolean)) {
    if (keep === real || keep.startsWith(real + path.sep)) throw new Refusal('it holds the served folder or the home folder');
  }
  if (await lstat(path.join(real, '.git'))) throw new Refusal('it is a git repository');
  const identity = await identityOf(real);
  const marks = await Promise.all(GRADE_FILES.map((n) => lstat(path.join(real, '.grade', n))));
  if (!identity || !marks.some((st) => st?.isFile())) throw new Refusal('it has no .grade folder, so it is not an exercise');
  if (isGrading(real)) throw new Refusal('a grading is running in it');
  return { real, identity, token: tokenOf(real, identity) };
}

// Move the folder out of the way, then make sure it is the one that was
// checked. A folder swapped in between goes back untouched.
export async function takeAway({ real, identity }, hooks = {}) {
  await hooks.beforeRename?.(real);
  const parked = path.join(path.dirname(real), `.deleting-${crypto.randomUUID()}`);
  try {
    await fs.rename(real, parked);
  } catch (e) {
    throw new Refusal(e.code === 'ENOENT' ? 'the exercise is gone' : `could not be moved: ${e.message}`);
  }
  if ((await identityOf(parked)) === identity) return parked;
  if (await lstat(real)) {
    const rescued = path.join(path.dirname(real), `recovered-${path.basename(real)}-${Date.now()}`);
    await fs.rename(parked, rescued);
    throw new Refusal(`the folder changed while deleting; what was there is now ${path.basename(rescued)}`);
  }
  await fs.rename(parked, real);
  throw new Refusal('the folder changed while deleting');
}

// What a crash between the rename and the removal left behind. The age check
// keeps this off a delete another server is in the middle of.
export async function sweepLeftovers(topic) {
  for (const name of (await fs.readdir(topic).catch(() => [])).filter((n) => LEFTOVER.test(n))) {
    const abs = path.join(topic, name);
    const st = await fs.lstat(abs).catch(() => null);
    if (st?.isDirectory() && Date.now() - st.ctimeMs > LEFTOVER_AGE_MS) await fs.rm(abs, { recursive: true, force: true }).catch(() => {});
  }
}

// rmdir only ever takes an empty folder; the first that is not ends the climb.
// In the exercise home the climb goes on through the mirror folders, up to the
// home itself, which stays. A folder with nothing but the link to its repo's
// packages counts as empty: the link goes, never what it points to.
export async function removeEmptyParents(real, { exerciseHome = null, keep = [] } = {}) {
  const topic = path.dirname(real);
  const root = path.dirname(topic);
  const dated = path.dirname(root);
  const removed = [];
  const climb = [topic, root, ...(/^\d{8}$/.test(path.basename(dated)) ? [dated] : [])];
  if (exerciseHome && real.startsWith(exerciseHome + path.sep)) {
    climb.length = 0;
    for (let dir = topic; dir !== exerciseHome; dir = path.dirname(dir)) climb.push(dir);
  }
  for (const dir of climb) {
    if (keep.some((k) => k === dir || k.startsWith(dir + path.sep))) break;
    if (!(exerciseHome ? await removeWithLink(dir) : await fs.rmdir(dir).then(() => true, () => false))) break;
    removed.push(dir);
  }
  return removed;
}

async function removeWithLink(dir) {
  const link = path.join(dir, 'node_modules');
  const names = await fs.readdir(dir).catch(() => []);
  const target = names.length === 1 && names[0] === 'node_modules' ? await fs.readlink(link).catch(() => null) : null;
  if (target !== null) await fs.unlink(link);
  try { await fs.rmdir(dir); return true; } catch {
    // Something was saved here meanwhile, and it may need the packages.
    if (target !== null) await fs.symlink(target, link).catch(() => {});
    return false;
  }
}
