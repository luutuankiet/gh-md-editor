// Embeddings for learner search: an OpenAI-compatible client and its vector
// cache on this host. Upstream error text never leaves this module, because a
// service may echo the key back in it.
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const BATCH = 32;
const BUILD_TIMEOUT_MS = 20_000;
const QUERY_TIMEOUT_MS = 4_000;
const RETRY_AFTER_FAILURE_MS = 30_000;
const MAX_WAIT_MS = 60_000;
const MAX_WAITS = 10;
const QUERIES_KEPT = 100;
const PRUNE_ABOVE = 2_000;

const hashOf = (text) => createHash('sha256').update(text).digest('hex');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref());

class EmbedError extends Error {
  constructor(reason, waitMs = null) { super(reason); this.waitMs = waitMs; }
}

export function endpointProblem(endpoint) {
  let u;
  try { u = new URL(endpoint); } catch { return 'the endpoint is not a URL'; }
  if (u.username || u.password || u.search) return 'put the key in learnerSearch.apiKey, not in the endpoint';
  if (u.protocol === 'https:') return null;
  if (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) return null;
  return 'the endpoint must use https://';
}

const usesTaskPrefix = (model) => /(^|\/)gemini-embedding-2/.test(model);
export const documentText = (model, { title, text }) => (usesTaskPrefix(model) ? `title: ${title} | text: ${text}` : `${title}\n${text}`);
export const queryText = (model, query) => (usesTaskPrefix(model) ? `task: search result | query: ${query}` : query);

function unit(vector) {
  const length = Math.hypot(...vector) || 1;
  return Float32Array.from(vector, (n) => n / length);
}
export const similarity = (a, b) => a.reduce((sum, n, i) => sum + n * b[i], 0);

// → one vector per input, or null when the service returned another number.
async function request(conf, input, timeoutMs) {
  let res;
  let data;
  try {
    res = await fetch(`${conf.endpoint}/embeddings`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'content-type': 'application/json', ...(conf.apiKey ? { authorization: `Bearer ${conf.apiKey}` } : {}) },
      body: JSON.stringify({ model: conf.model, input }),
    });
    if (res.ok) ({ data } = await res.json());
    else await res.body?.cancel();
  } catch (e) {
    throw new EmbedError(e?.name === 'TimeoutError' ? 'the service did not answer in time' : 'the service could not be reached or sent an unreadable answer');
  }
  if (res.status === 429) {
    const seconds = Number(res.headers.get('retry-after') || NaN);
    throw new EmbedError('the service is limiting requests', Number.isFinite(seconds) ? seconds * 1000 : 0);
  }
  if (res.status === 401 || res.status === 403) throw new EmbedError('the service refused the key');
  if (!res.ok) throw new EmbedError(`the service answered with status ${res.status}`);
  if (!Array.isArray(data) || data.length !== input.length) return null;
  const vectors = [...data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((d) => d.embedding);
  if (!vectors.every((v) => Array.isArray(v) && v.length && v.every(Number.isFinite))) throw new EmbedError('the service sent something that is not a vector');
  return vectors.map(unit);
}

// One endpoint and model: its saved vectors and the build that fills them.
function createSpace(file) {
  const vectors = new Map();
  const queries = new Map();
  let loaded = null;
  let build = null;
  let failure = null;
  let oneByOne = false;

  const load = () => (loaded ??= (async () => {
    const text = await fs.readFile(file, 'utf8').catch(() => '');
    for (const line of text.split('\n')) {
      // A line cut off by a crash is sent again, nothing more.
      try {
        const { h, v } = JSON.parse(line);
        vectors.set(h, new Float32Array(new Uint8Array(Buffer.from(v, 'base64')).buffer));
      } catch {}
    }
  })());

  const lines = (entries) => entries.map(([h, v]) => `${JSON.stringify({ h, v: Buffer.from(v.buffer).toString('base64') })}\n`).join('');

  async function save(entries) {
    const size = entries[0][1].length;
    const resized = [...vectors.values()].some((v) => v.length !== size);
    if (resized) vectors.clear();
    for (const [h, v] of entries) vectors.set(h, v);
    await fs.mkdir(path.dirname(file), { recursive: true });
    if (resized) await fs.writeFile(file, lines(entries), { mode: 0o600 });
    else await fs.appendFile(file, lines(entries), { mode: 0o600 });
  }

  // Other servers on this host share the file, so dead entries go only when many.
  async function prune(live) {
    if (vectors.size < PRUNE_ABOVE || vectors.size < live.size * 4) return;
    for (const h of vectors.keys()) if (!live.has(h)) vectors.delete(h);
    await fs.writeFile(file, lines([...vectors]), { mode: 0o600 });
  }

  async function embedBatch(conf, texts) {
    if (!oneByOne || texts.length === 1) {
      const got = await request(conf, texts, BUILD_TIMEOUT_MS);
      if (got) return got;
      if (texts.length === 1) throw new EmbedError('the service returned the wrong number of vectors');
      oneByOne = true;
    }
    return null;
  }

  async function run(conf, texts) {
    let waits = 0;
    const queue = [...texts];
    while (queue.length) {
      const batch = queue.slice(0, oneByOne ? 1 : BATCH);
      try {
        const got = await embedBatch(conf, batch.map(([, text]) => text));
        if (!got) continue;
        await save(batch.map(([h], i) => [h, got[i]]));
        queue.splice(0, batch.length);
        waits = 0;
      } catch (e) {
        if (!(e instanceof EmbedError) || e.waitMs === null || ++waits > MAX_WAITS) throw e;
        await sleep(Math.min(MAX_WAIT_MS, e.waitMs || 1000 * 2 ** (waits - 1)));
      }
    }
    await prune(new Set(texts.map(([h]) => h)));
  }

  // → { state, ... }; starts a build in the background when vectors are missing.
  async function ensure(conf, docs) {
    await load();
    const wanted = docs.map((d) => [hashOf(d.text), d.text]);
    const missing = [...new Map(wanted.filter(([h]) => !vectors.has(h)))];
    if (!missing.length) return { state: 'ready' };
    if (failure && failure.key === conf.apiKey && Date.now() < failure.until) return { state: 'unavailable', reason: failure.reason };
    failure = null;
    build ??= run(conf, missing)
      .catch((e) => { failure = { key: conf.apiKey, reason: e instanceof EmbedError ? e.message : 'the vectors could not be saved', until: Date.now() + RETRY_AFTER_FAILURE_MS }; })
      .finally(() => { build = null; });
    return { state: 'building', done: wanted.length - wanted.filter(([h]) => !vectors.has(h)).length, total: wanted.length };
  }

  async function embedQuery(conf, text) {
    if (queries.has(text)) return queries.get(text);
    const got = await request(conf, [text], QUERY_TIMEOUT_MS);
    if (!got) throw new EmbedError('the service returned the wrong number of vectors');
    queries.set(text, got[0]);
    if (queries.size > QUERIES_KEPT) queries.delete(queries.keys().next().value);
    return got[0];
  }

  // → { state: 'ready', scores } with one score per doc, or why there is none.
  async function search(conf, docs, query) {
    const status = await ensure(conf, docs);
    if (status.state !== 'ready') return status;
    try {
      const wanted = await embedQuery(conf, query);
      const found = docs.map((d) => vectors.get(hashOf(d.text)));
      if (found.some((v) => v?.length !== wanted.length)) {
        // The model now returns another size: every saved vector is useless.
        vectors.clear();
        queries.clear();
        await fs.rm(file, { force: true });
        return ensure(conf, docs);
      }
      return { state: 'ready', scores: found.map((v) => similarity(wanted, v)) };
    } catch (e) {
      return { state: 'unavailable', reason: e instanceof EmbedError ? e.message : 'the saved vectors could not be read' };
    }
  }

  return { ensure, search };
}

export function createEmbedder(folder) {
  const spaces = new Map();
  return (conf) => {
    const id = hashOf(`${conf.endpoint}\n${conf.model}`).slice(0, 16);
    if (!spaces.has(id)) spaces.set(id, createSpace(path.join(folder(), `vectors-${id}.jsonl`)));
    return spaces.get(id);
  };
}
