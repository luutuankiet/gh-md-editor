// Bringing work done on another computer (a stand-in) back into the original
// exercise: what to do with each file, and which attempts to add.
// Pure functions: no disk, no network. The caller backs up, writes and saves.
// In doubt both versions are kept; nothing here ever says to delete a file.
import { createHash } from 'node:crypto';
import { pathProblem } from './exercise-blueprint.mjs';

// Each host has its own; a copy from another host never replaces them.
const HOST_FILES = new Set(['.grade/attempts.jsonl', '.grade/root.json', '.grade/restored.json', '.grade/stand-in.json']);
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

// The hash of one file, from its text in a copy or its bytes on disk. A copy
// holds text without a byte order mark, so that is left out of the bytes too.
export function fileHash(content) {
  const bytes = Buffer.from(content);
  return createHash('sha1').update(bytes.subarray(0, 3).equals(BOM) ? bytes.subarray(3) : bytes).digest('hex');
}

export const hashesOf = (files) => Object.fromEntries(files.map((f) => [f.path, fileHash(f.text)]));

// One file, by hash; null means it is not there. `base` is the version both
// sides started from.
//   'same'     nothing to do
//   'keep'     only the original changed
//   'take'     only the stand-in changed
//   'conflict' both changed: the original stays, the other version goes beside it
//   'deleted'  gone on the stand-in: the original stays and the file is listed
export function decideFile({ base = null, own = null, theirs = null }) {
  if (own === theirs) return 'same';
  if (theirs === null) return base === null ? 'keep' : 'deleted';
  if (theirs === base) return 'keep';
  if (own === base) return 'take';
  return 'conflict';
}

// The base to start with when the stand-in continued another one (`parent`)
// whose work never came home: the original never had those versions, so only
// the files it holds in that very version count as known. Without this the
// parent's changes would look like the original's and be dropped unseen.
export const knownBase = (base, own) => Object.fromEntries(Object.entries(base).filter(([path, hash]) => Object.hasOwn(own, path) && own[path] === hash));

// The whole upload `files` ([{path, text}]) against the original's hashes `own`.
// `base` and `seen` are what the last merge returned (the first time: the base
// of the stand-in, and nothing); `seen` has the stand-in's version of each open
// conflict. `own` must hold every file on disk at a path of `base` or `files`,
// also one that a copy leaves out: a missing entry means there is no such file.
// → take: [{path, text, hash, replaces: hash | null}]
//   conflicts: [{path, text, hash, isNew}]   isNew: this version is not kept yet
//   deleted: [path], refused: [{path, reason}]
//   base, seen: for the next merge; save them only after `take` is written
export function mergeFiles({ base, own, files, seen = {} }) {
  const out = { take: [], conflicts: [], deleted: [], refused: [], base: { ...base }, seen: {} };
  const at = (map, path) => (Object.hasOwn(map, path) ? map[path] : null);
  const theirs = new Map();
  for (const f of files) {
    if (HOST_FILES.has(f.path)) continue;
    const reason = pathProblem(f.path) ?? (typeof f.text === 'string' ? null : 'no text');
    if (reason) out.refused.push({ path: f.path, reason });
    else theirs.set(f.path, { ...f, hash: fileHash(f.text) });
  }
  const refused = new Set(out.refused.map((r) => r.path));
  const paths = new Set([...Object.keys(base), ...theirs.keys()]);
  for (const path of [...paths].sort()) {
    if (HOST_FILES.has(path) || refused.has(path)) continue;
    const file = theirs.get(path);
    const mine = at(own, path);
    const decision = decideFile({ base: at(base, path), own: mine, theirs: file?.hash ?? null });
    if (decision === 'deleted') out.deleted.push(path);
    if (decision === 'take') out.take.push({ path, text: file.text, hash: file.hash, replaces: mine });
    if (decision === 'conflict') {
      out.conflicts.push({ path, text: file.text, hash: file.hash, isNew: at(seen, path) !== file.hash });
      out.seen[path] = file.hash; // the base stays, so it is a conflict until it is resolved
    }
    if (file && (decision === 'take' || decision === 'same')) out.base[path] = file.hash;
  }
  return out;
}

// The learner settled the conflict on `path`: whatever the original holds now
// already takes the stand-in's version into account. → the new {base, seen}
export function resolveConflict({ base, seen }, path) {
  if (!Object.hasOwn(seen, path)) return { base, seen };
  const { [path]: hash, ...rest } = seen;
  return { base: { ...base, [path]: hash }, seen: rest };
}

// The rows of `theirs` the original lacks, by `eid`, in the order they came,
// each naming the host it was done on. `own` are rows from parseAttempts.
export function attemptsToAdd(own, theirs, by) {
  const have = new Set(own.map((r) => r.eid));
  const add = [];
  for (const { session_id, ...row } of theirs) {
    if (typeof row.eid !== 'string' || !row.eid || have.has(row.eid)) continue;
    have.add(row.eid);
    add.push({ ...row, doneOn: row.doneOn ?? by });
  }
  return add;
}

// What to append to the log file for them, in one write. `text` is the file
// now: a last line that was cut off must not swallow the first new row.
export function attemptLines(text, rows) {
  if (rows.length === 0) return '';
  const gap = text === '' || text.endsWith('\n') ? '' : '\n';
  return gap + rows.map((r) => `${JSON.stringify(r)}\n`).join('');
}
