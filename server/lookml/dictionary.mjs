// Picks the LookML dictionary to use and keeps it up to date. The package holds
// one copy; a weekly job publishes a fresh one, see
// .github/workflows/lookml-data.yml. The copy in the package is always the
// fallback, so every failure here costs one log line and nothing else.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

/** The version of the file's structure. A change that an older editor cannot read needs a new number and a new folder on the data branch. */
export const SHAPE = 1;

const DATA_URL = process.env.LOOKML_PARAMETERS_URL || `https://raw.githubusercontent.com/luutuankiet/gh-md-editor/lookml-data/v${SHAPE}/parameters.json`;
// The same folder as CACHE_HOME in ../index.mjs.
const CACHE_DIR = path.join(process.env.GH_MD_EDITOR_HOME || path.join(os.homedir(), '.cache', 'gh-md-editor'), 'lookml');
const CACHE_FILE = path.join(CACHE_DIR, `parameters.v${SHAPE}.json`);
const STATE_FILE = path.join(CACHE_DIR, `state.v${SHAPE}.json`);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const TIMEOUT = Number(process.env.LOOKML_PARAMETERS_TIMEOUT_MS) || 20_000;
export const MAX_BYTES = 5_000_000;

// --- checks ----------------------------------------------------------------------

const DOCS = 'https://docs.cloud.google.com/looker/';
const NAME = /^[\w.*-]+$/;
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * What makes this Markdown unsafe to show, or null. The text becomes HTML in
 * the browser, so outside code there is no HTML, no image and no link other
 * than https. Code is recognised in its plainest form only: anything a
 * Markdown parser could read differently counts as a problem.
 */
export function unsafeMarkdown(text) {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b-\u001f\u007f\u2028\u2029]/.test(text)) return 'a control character';
  let fenced = false;
  for (const line of text.split('\n')) {
    if (fenced) {
      if (line === '```') fenced = false;
      else if (/^\s*(```|~~~)/.test(line)) return 'an unclear code fence';
      continue;
    }
    if (/^```\w*$/.test(line)) { fenced = true; continue; }
    if (/``|~~~|\\`/.test(line) || line.split('`').length % 2 === 0) return 'an unclear code mark';
    if (/\]\([^)]*`/.test(line.replace(/`[^`]*`(?=[^(]*\]\()/g, ''))) return 'a code mark in a link';
    // A bare address becomes a link that swallows a code mark right behind it.
    if (/(:\/\/|www\.)\S*`/i.test(line.replace(/`[^`]*`/g, '`'))) return 'a code mark in a link';
    const prose = line.replace(/`[^`]*`/g, 'code');
    if (/<[a-z/!?]/i.test(prose)) return 'HTML';
    if (/!\[/.test(prose)) return 'an image';
    if (/^[\s>*+-]*\[[^\]]*\]:/.test(prose)) return 'a link definition';
    if (/\]\((?!https:\/\/[\w.-]+[/)#?])/.test(prose)) return 'a link that is not https';
  }
  return fenced ? 'an open code fence' : null;
}

/** Every reason not to use this dictionary; an empty list means it is good. */
export function dictionaryProblems(data) {
  if (!isObject(data) || !isObject(data.source) || !isObject(data.scopes) || !isObject(data.entries)) return ['not a dictionary'];
  const problems = [];
  if (data.source.shape !== SHAPE) problems.push(`data shape ${JSON.stringify(data.source.shape)}, expected ${SHAPE}`);
  if (typeof data.source.built !== 'string' || !(builtAt(data) > 0)) problems.push('no build date');
  if (builtAt(data) > Date.now() + DAY) problems.push('a build date in the future');
  for (const [id, e] of Object.entries(data.entries)) {
    if (!isObject(e) || id === '__proto__') { problems.push(`${id}: not an entry`); continue; }
    const wrong = entryProblem(e);
    if (wrong) problems.push(`${id}: ${wrong}`);
  }
  for (const [scope, names] of Object.entries(data.scopes)) {
    if (!isObject(names) || scope === '__proto__') { problems.push(`scope ${scope}: not a scope`); continue; }
    for (const [name, id] of Object.entries(names)) {
      if (!NAME.test(name) || name === '__proto__') problems.push(`scope ${scope}: bad name ${name}`);
      else if (typeof id !== 'string' || !Object.hasOwn(data.entries, id)) problems.push(`scope ${scope}: ${name} points at a missing entry`);
    }
  }
  if (!isObject(data.scopes['*']) || !Object.keys(data.entries).length) problems.push('no entries');
  return problems;
}

function entryProblem(e) {
  if (typeof e.name !== 'string' || !NAME.test(e.name)) return 'bad name';
  if (typeof e.definition !== 'string' || !e.definition.trim()) return 'empty definition';
  if (typeof e.url !== 'string' || !e.url.startsWith(DOCS) || /[\s()<>"'`\\]/.test(e.url)) return 'the link is not a Looker docs page';
  if (!isObject(e.values)) return 'bad values';
  // The sample is put inside a code fence of its own.
  if (e.usage !== null && (typeof e.usage !== 'string' || /```|~~~/.test(e.usage))) return 'bad sample';
  for (const field of ['title', 'definition', 'accepts', 'default']) {
    if (e[field] === null && field !== 'title') continue;
    if (typeof e[field] !== 'string') return `${field} is not text`;
    const unsafe = unsafeMarkdown(e[field]);
    if (unsafe) return `${field} holds ${unsafe}`;
  }
  for (const [value, text] of Object.entries(e.values)) {
    if (!NAME.test(value) || value === '__proto__') return `bad value name ${value}`;
    if (typeof text !== 'string') return `value ${value} is not text`;
    const unsafe = unsafeMarkdown(text);
    if (unsafe) return `value ${value} holds ${unsafe}`;
  }
  return null;
}

/** Losses too large to be an edit of the docs: more likely a page layout the generator no longer reads. */
export function lossProblems(next, previous) {
  const problems = [];
  const count = (o) => Object.keys(o ?? {}).length;
  const drop = (what, now, before, share) => {
    if (before - now > Math.max(2, before * share)) problems.push(`${what}: ${now}, was ${before}`);
  };
  drop('entries', count(next.entries), count(previous.entries), 0.05);
  drop('scopes', count(next.scopes), count(previous.scopes), 0.05);
  for (const [scope, names] of Object.entries(previous.scopes ?? {})) drop(`names in ${scope}`, count(next.scopes[scope]), count(names), 0.2);
  return problems;
}

const builtAt = (data) => Date.parse(data?.source?.built ?? data?.source?.retrieved ?? '') || 0;

// --- the local copies --------------------------------------------------------------

const sha = (text) => createHash('sha256').update(text).digest('hex');

function readState() {
  try {
    const state = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
    return isObject(state) ? state : {};
  } catch { return {}; }
}

/** Written beside the target and renamed: several servers share this folder. */
function replaceFile(file, text) {
  mkdirSync(CACHE_DIR, { recursive: true });
  const partial = `${file}.${process.pid}.partial`;
  try {
    writeFileSync(partial, text);
    renameSync(partial, file);
  } catch (e) {
    rmSync(partial, { force: true });
    throw e;
  }
}

/** The downloaded copy when it is good and newer than `current`, else null. */
function newerCached(current, log) {
  let text;
  try { text = readFileSync(CACHE_FILE, 'utf8'); } catch { return null; }
  try {
    const data = JSON.parse(text);
    if (builtAt(data) <= builtAt(current)) return null;
    const [problem] = [...dictionaryProblems(data), ...lossProblems(data, current)];
    if (!problem) return data;
    log(`lookml: the downloaded dictionary is not used: ${problem}`);
  } catch (e) {
    log(`lookml: the downloaded dictionary is not used: ${e.message}`);
  }
  return null;
}

/**
 * Returns the best dictionary on this machine at once. Later, when a download
 * brings a newer good one, calls `onUpdate(data)`. With `autoUpdate` false only
 * the copy in the package is used and nothing is downloaded.
 */
export function openDictionary({ bundledFile, log, onUpdate, autoUpdate = true }) {
  let current = { scopes: {}, entries: {} };
  try {
    current = JSON.parse(readFileSync(bundledFile, 'utf8'));
  } catch (e) {
    log(`lookml: the dictionary in the package cannot be read: ${e.code ?? e.message}`);
  }
  let from = 'from the package';
  if (autoUpdate) {
    const cached = newerCached(current, log);
    if (cached) [current, from] = [cached, 'downloaded earlier'];
  }
  log(`lookml: ${Object.keys(current.entries).length} dictionary entries, ${from}`);
  if (!autoUpdate) return current;

  let seen = readState().sha;
  const adopt = () => {
    // Another server may have done the download, so the shared state decides.
    const { sha: latest } = readState();
    if (!latest || latest === seen) return;
    seen = latest;
    const data = newerCached(current, log);
    if (!data) return;
    current = data;
    log(`lookml: dictionary updated, ${Object.keys(data.entries).length} entries built ${data.source.built}`);
    onUpdate(data);
  };
  const check = () => {
    adopt();
    if (!isDue(readState())) return;
    // A worker does the download and the checks, so a hover never waits for
    // them; unref lets the process end in the middle of one.
    try {
      const worker = new Worker(fileURLToPath(import.meta.url), { workerData: { lookmlDownload: true, bundledFile } });
      worker.on('message', ({ line, written }) => {
        if (line) log(line);
        // The same content again still counts: the file it replaced was damaged or gone.
        if (written) seen = null;
        adopt();
      });
      worker.on('error', (e) => log(`lookml: the dictionary download failed: ${e.message}`));
      worker.unref();
    } catch (e) {
      log(`lookml: the dictionary download failed: ${e.message}`);
    }
  };
  setImmediate(check).unref();
  // An editor can stay open for weeks.
  setInterval(check, HOUR).unref();
  return current;
}

// --- the download, in the worker -------------------------------------------------------

/** A date further away than a day comes from a clock that was wrong. */
const isDue = ({ nextCheck = 0 }) => !(nextCheck > Date.now() && nextCheck <= Date.now() + DAY);

async function readLimited(response) {
  const parts = [];
  let size = 0;
  for await (const part of response.body) {
    size += part.length;
    if (size > MAX_BYTES) throw new Error(`larger than ${MAX_BYTES} bytes`);
    parts.push(part);
  }
  return Buffer.concat(parts).toString('utf8');
}

/** Says whether a new file was written; throws the reason when there is none although there should be. */
async function download(bundledFile) {
  const state = readState();
  if (!isDue(state)) return false;
  let cachedText = null;
  try { cachedText = readFileSync(CACHE_FILE, 'utf8'); } catch {}
  // The ETag counts only for the very bytes it came with.
  const etag = cachedText !== null && state.sha === sha(cachedText) ? state.etag : null;
  // Claimed before the request, so servers that start together send one. This
  // also finds an unwritable folder before anything is downloaded.
  replaceFile(STATE_FILE, JSON.stringify({ ...state, nextCheck: Date.now() + DAY }));
  let response;
  try {
    response = await fetch(DATA_URL, {
      headers: { 'user-agent': 'gh-md-editor', accept: 'application/json', ...(etag ? { 'if-none-match': etag } : {}) },
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT),
    });
  } catch (e) {
    // No answer at all, for example offline: worth another try soon.
    replaceFile(STATE_FILE, JSON.stringify({ ...state, nextCheck: Date.now() + HOUR }));
    throw new Error(e.cause?.code ?? e.message);
  }
  if (response.status === 304) return false;
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const text = await readLimited(response);
  const data = JSON.parse(text);
  let bundled = { scopes: {}, entries: {} };
  try { bundled = JSON.parse(readFileSync(bundledFile, 'utf8')); } catch {}
  const [problem] = [...dictionaryProblems(data), ...lossProblems(data, bundled)];
  if (problem) throw new Error(problem);
  replaceFile(CACHE_FILE, text);
  replaceFile(STATE_FILE, JSON.stringify({ nextCheck: Date.now() + DAY, etag: response.headers.get('etag'), sha: sha(text) }));
  return true;
}

if (!isMainThread && workerData?.lookmlDownload) {
  let line = null;
  let written = false;
  try {
    written = await download(workerData.bundledFile);
  } catch (e) {
    line = `lookml: no new dictionary, the current one stays: ${e.message}`;
  }
  parentPort.postMessage({ line, written });
}
