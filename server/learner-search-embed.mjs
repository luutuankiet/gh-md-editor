// Embeddings for learner search: an OpenAI-compatible client and its vector
// cache on this host. Upstream error text never leaves this module, because a
// service may echo the key back in it.
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const BUILD_TIMEOUT_MS = 10_000;
const QUERY_TIMEOUT_MS = 4_000;
const RETRY_AFTER_FAILURE_MS = 30_000;
const MAX_WAIT_MS = 60_000;
const RETRIES_LIMITED = 5;
const RETRIES_BROKEN = 2;
const QUERIES_KEPT = 100;
const PRUNE_ABOVE = 2_000;

const hashOf = (text) => createHash('sha256').update(text).digest('hex');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref());

// `retries` is how often an index build may try again; 0 when trying again is
// useless, such as a refused key.
class EmbedError extends Error {
  constructor(reason, retries = 0, waitMs = 0) { super(reason); this.retries = retries; this.waitMs = waitMs; }
}

// What belongs to a model: how its texts are written, the vector size to ask
// for, its cut-off and the most texts per call. The Gemini cut-off was chosen on
// six no-answer queries, for this format and size only.
const MODELS = {
  'gemini-embedding-2': {
    format: 'task-prefix', dimensions: 768, minScore: 0.68, batch: 100,
    document: ({ title, text }) => `title: ${title} | text: ${text}`,
    query: (query) => `task: search result | query: ${query}`,
  },
};
const PLAIN = {
  format: 'plain', dimensions: null, minScore: null, batch: 32,
  document: ({ title, text }) => `${title}\n${text}`.trim(),
  query: (query) => query,
};
export function modelProfile(model) {
  const name = model.replace(/^models\//, '');
  return Object.hasOwn(MODELS, name) ? MODELS[name] : PLAIN;
}

export function endpointProblem(endpoint) {
  let u;
  try { u = new URL(endpoint); } catch { return 'the endpoint is not a URL'; }
  if (u.username || u.password || u.search) return 'put the key in learnerSearch.apiKey, not in the endpoint';
  if (u.protocol === 'https:') return null;
  if (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) return null;
  return 'the endpoint must use https://';
}

function unit(vector) {
  const length = Math.hypot(...vector) || 1;
  return Float32Array.from(vector, (n) => n / length);
}
export const similarity = (a, b) => a.reduce((sum, n, i) => sum + n * b[i], 0);

// → one vector per input, or null when the service returned another number.
async function request(conf, input, timeoutMs) {
  let res;
  let data;
  let refusedKey = false;
  let unknownModel = false;
  try {
    res = await fetch(`${conf.endpoint}/embeddings`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'content-type': 'application/json', ...(conf.apiKey ? { authorization: `Bearer ${conf.apiKey}` } : {}) },
      body: JSON.stringify({ model: conf.model, input, ...(conf.dimensions ? { dimensions: conf.dimensions } : {}) }),
    });
    if (res.ok) ({ data } = await res.json());
    // Gemini answers a bad key with 400, so only its text tells. Read, never shown.
    else if (res.status === 400 || res.status === 404) {
      const said = await res.text();
      refusedKey = res.status === 400 && /api[ _]?key/i.test(said);
      unknownModel = res.status === 404 ? /model/i.test(said) : /model_not_found|(invalid|unknown) model|model\b.{0,80}(not found|not exist|not supported)/i.test(said);
    }
    else await res.body?.cancel();
  } catch (e) {
    throw new EmbedError(e?.name === 'TimeoutError' ? 'the service did not answer in time' : 'the service could not be reached or sent an unreadable answer', RETRIES_BROKEN);
  }
  if (res.status === 429) {
    const seconds = Number(res.headers.get('retry-after') || NaN);
    throw new EmbedError('the service is limiting requests', RETRIES_LIMITED, Number.isFinite(seconds) ? seconds * 1000 : 0);
  }
  if (refusedKey || res.status === 401 || res.status === 403) throw new EmbedError('the service refused the key');
  if (unknownModel) throw new EmbedError('the service does not know this model');
  if (res.status === 404) throw new EmbedError('the service does not know this model or address');
  if (!res.ok) throw new EmbedError(`the service answered with status ${res.status}`, res.status >= 500 ? RETRIES_BROKEN : 0);
  if (!Array.isArray(data) || data.length !== input.length) return null;
  // Gemini leaves `index` out of the first item.
  const vectors = Array(input.length).fill(null);
  data.forEach((d, position) => { vectors[d?.index ?? position] = d?.embedding; });
  if (vectors.length !== input.length || !vectors.every((v) => Array.isArray(v) && v.length && v.every(Number.isFinite))) throw new EmbedError('the service sent something that is not a vector');
  return vectors.map(unit);
}

// One endpoint, model, size and format: its saved vectors and the build that fills them.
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

  async function run(conf, texts, live) {
    let waits = 0;
    const queue = [...texts];
    while (queue.length) {
      const batch = queue.slice(0, oneByOne ? 1 : conf.batch);
      try {
        const got = await embedBatch(conf, batch.map(([, text]) => text));
        if (!got) continue;
        await save(batch.map(([h], i) => [h, got[i]]));
        queue.splice(0, batch.length);
        waits = 0;
      } catch (e) {
        if (!(e instanceof EmbedError) || ++waits > e.retries) throw e;
        await sleep(Math.min(MAX_WAIT_MS, e.waitMs || 1000 * 2 ** (waits - 1)));
      }
    }
    await prune(live);
  }

  // → { state, ... }; starts a build in the background when vectors are missing.
  async function ensure(conf, docs) {
    await load();
    const wanted = docs.map((d) => [hashOf(d.text), d.text]);
    const missing = [...new Map(wanted.filter(([h]) => !vectors.has(h)))];
    if (!missing.length) return { state: 'ready' };
    if (failure && failure.key === conf.apiKey && Date.now() < failure.until) return { state: 'unavailable', reason: failure.reason };
    failure = null;
    if (conf.build === false) return { state: 'off', reason: 'its index needs a running server' };
    build ??= run(conf, missing, new Set(wanted.map(([h]) => h)))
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
      return { state: 'ready', vector: wanted, scores: found.map((v) => similarity(wanted, v)) };
    } catch (e) {
      return { state: 'unavailable', reason: e instanceof EmbedError ? e.message : 'the saved vectors could not be read' };
    }
  }

  // One saved vector per doc, after any build that was needed; null when some are
  // missing or sizes differ.
  async function vectorsOf(conf, docs) {
    if ((await ensure(conf, docs)).state === 'building') await build;
    const found = docs.map((d) => vectors.get(hashOf(d.text)));
    return found.every((v) => v && v.length === found[0].length) ? found : null;
  }

  // The state without starting a build: nothing leaves the host.
  async function look(conf, docs) {
    await load();
    const hashes = docs.map((d) => hashOf(d.text));
    const done = hashes.filter((h) => vectors.has(h)).length;
    if (done === hashes.length) return { state: 'ready' };
    if (build) return { state: 'building', done, total: hashes.length };
    if (failure && failure.key === conf.apiKey) return { state: 'unavailable', reason: failure.reason };
    return { state: 'waiting', done, total: hashes.length };
  }

  return { ensure, search, look, vectorsOf, forgetFailure: () => { failure = null; } };
}

// One fixed word, so a test never sends anything of the reader's.
export async function testService(conf) {
  try {
    if (!(await request(conf, ['hello'], QUERY_TIMEOUT_MS))) return { ok: false, reason: 'the service returned the wrong number of vectors' };
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: e instanceof EmbedError ? e.message : 'the test could not run' };
  }
}

export function createEmbedder(folder) {
  const spaces = new Map();
  return (conf) => {
    // Everything that changes a vector; the text itself is hashed per item.
    const id = hashOf([conf.endpoint, conf.model, conf.dimensions, conf.format].join('\n')).slice(0, 16);
    if (!spaces.has(id)) spaces.set(id, createSpace(path.join(folder(), `vectors-${id}.jsonl`)));
    return spaces.get(id);
  };
}
