// Search by meaning on the other synced hosts (learnerSearch.otherHosts, off by
// default). Each host sends the sync service the vectors of its own exercises,
// never their text; this host compares them with the query on its own machine.
//
// A stored hash is keyed with the sync login, which the service does not keep in
// readable form, so it confirms no guess of a text. A vector still can, for
// anyone who reads it and has the same model.
import { createHash, createHmac } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const FIRST_LOAD_WAIT_MS = 1_000; // inside the 1.5 s that askBoth gives a search by meaning
const MARKER = 'vectors-sent-';

const sha = (text) => createHash('sha256').update(text).digest('hex');
const modelName = (model) => model.replace(/^models\//, '');
const routeOf = (host) => `/v1/vectors/${encodeURIComponent(host)}`;

export const otherHostsOn = (s) => s['learnerSearch.otherHosts'] === true;

// One signed byte per number; only the direction of a vector matters.
function pack(vector) {
  const largest = vector.reduce((most, n) => Math.max(most, Math.abs(n)), 0);
  return largest ? Buffer.from(Int8Array.from(vector, (n) => Math.round((n / largest) * 127)).buffer).toString('base64') : null;
}

function unpack(text) {
  const bytes = Buffer.from(text, 'base64');
  const numbers = new Int8Array(bytes.buffer, bytes.byteOffset, bytes.length);
  const length = Math.hypot(...numbers) || 1;
  return Float32Array.from(numbers, (n) => n / length);
}

// deps: folder() of the search cache, settings, service (progress-sync),
// spaceFor(s) → { conf, space, docs } or { stop }, syncedCopy.
export function createFleetMeaning({ folder, settings, service, spaceFor, syncedCopy }) {
  const sent = new Map(); // marker file → what this process sent last
  const refused = new Map(); // marker file → what the service will not take
  const unpacked = new WeakMap();
  let working = null;
  let again = null;
  let lastNote = '';

  function note(line) {
    if (line === lastNote) return;
    lastNote = line;
    console.log(`[learner-search] ${line}`);
  }

  // `call` gives null for an answer that stopped half way: that is no answer, not an empty one.
  async function ask(c, method, route, whole, body) {
    const answer = await service.call(c, method, route, body);
    if (!whole(answer)) throw new Error('the sync service sent an incomplete answer');
    return answer;
  }
  const listOf = (c) => ask(c, 'GET', '/v1/vectors', (a) => Array.isArray(a?.hosts));
  const done = (a) => a?.ok === true;

  // --- sending this host's vectors -------------------------------------------

  const accountOf = (c) => sha(`${c.endpoint}|${c.username}`).slice(0, 16);
  const markerOf = (c) => path.join(folder(), `${MARKER}${accountOf(c)}-${c.host}.json`);

  async function writeMarker(file, value) {
    await fs.mkdir(folder(), { recursive: true });
    await fs.writeFile(`${file}.${process.pid}`, JSON.stringify(value), { mode: 0o600 });
    await fs.rename(`${file}.${process.pid}`, file);
  }

  // Every host name this machine sent vectors under, so a rename leaves none
  // behind. Without a marker nothing was sent, and nothing is asked.
  async function takeBack(c) {
    const start = `${MARKER}${accountOf(c)}-`;
    const names = (await fs.readdir(folder()).catch(() => [])).filter((name) => name.startsWith(start) && name.endsWith('.json'));
    for (const name of names) {
      const host = name.slice(start.length, -'.json'.length);
      try { await ask(c, 'DELETE', routeOf(host), done); } catch (e) { if (e?.status !== 404) throw e; }
      await fs.rm(path.join(folder(), name), { force: true });
      sent.delete(path.join(folder(), name));
      note(`removed the exercise vectors of ${host} from the sync service`);
    }
  }

  // → the upload body, or null while vectors are still missing.
  async function bodyOf(c, s) {
    const { conf, space, docs } = await spaceFor(s);
    if (!conf) return null;
    let vectors = await space.vectorsOf(conf, docs);
    if (!vectors) return null;
    const key = sha(`${c.endpoint}\n${c.username}\n${c.password}`);
    const items = docs.flatMap(({ item, text }, i) => {
      if (!item.syncId || item.standIn) return [];
      const v = pack(vectors[i]);
      return v ? [{ id: item.syncId, hash: createHmac('sha256', key).update(text).digest('hex').slice(0, 32), v }] : [];
    }).sort((a, b) => a.id.localeCompare(b.id));
    return { model: modelName(conf.model), size: vectors[0]?.length ?? 0, format: conf.format, items };
  }

  async function send(c, { epoch, stillOn }) {
    const wanted = (s) => otherHostsOn(s) && s['learnerSearch.enabled'] !== false && !!String(s['learnerSearch.endpoint'] ?? '').trim();
    const s = await settings();
    if (!wanted(s)) return takeBack(c);
    const body = await bodyOf(c, s);
    if (!body) return;
    if (!body.items.length) return takeBack(c);
    const file = markerOf(c);
    // `epoch` changes when this host's data is removed from the service.
    const content = sha(JSON.stringify([epoch, body]));
    const marker = await fs.readFile(file, 'utf8').then(JSON.parse).catch(() => null);
    // Two servers on one host may clean a text differently: each sends once, not in turns.
    if (marker?.content && (marker.content === content || sent.get(file) === content)) return;
    if (refused.get(file) === content) return;
    try {
      await listOf(c);
    } catch (e) {
      if (e?.status !== 404) throw e;
      return note('the sync service has no vector routes (older version); search by meaning stays on this host');
    }
    // Everything above takes time, and both can be switched off meanwhile.
    if (!wanted(await settings()) || !await stillOn()) return;
    // Before the upload, so a crash in between still leaves a trace to clean up.
    await writeMarker(file, { host: c.host, content: null });
    try {
      await ask(c, 'PUT', routeOf(c.host), done, body);
    } catch (e) {
      if ([400, 413].includes(e?.status)) refused.set(file, content);
      throw e;
    }
    await writeMarker(file, { host: c.host, content });
    sent.set(file, content);
    note(`sent the vectors of ${body.items.length} exercises of ${c.host}, without their text`);
    if (!wanted(await settings())) await takeBack(c);
  }

  // After each good snapshot push. Not waited for by the push.
  function pushed(c, about) {
    if (working) { again = [c, about]; return working; }
    working = send(c, about).catch((e) => note(`exercise vectors: ${e?.message ?? e}`)).finally(() => {
      working = null;
      if (again) { const next = again; again = null; void pushed(...next); }
    });
    return working;
  }

  // --- searching the other hosts' vectors ------------------------------------

  // The list first, then only the hosts that changed. A host that does not
  // answer keeps what was read before.
  async function load(c, conf, before) {
    let listed;
    try { listed = (await listOf(c)).hosts; } catch (e) {
      if (e?.status === 404) return []; // an older service
      throw e;
    }
    const fits = (h) => h?.host && h.host !== c.host && h.model === modelName(conf.model) && h.format === conf.format && (!conf.dimensions || h.size === conf.dimensions);
    const out = [];
    let silent = false;
    for (const { host, rev, model, size, format } of listed.filter((h) => h?.host && h.host !== c.host)) {
      if (!fits({ host, model, size, format })) { out.push({ host, otherModel: true }); continue; }
      const had = before?.find((h) => h.host === host && h.items);
      if (had?.rev === rev) { out.push({ ...had, late: false }); continue; }
      try {
        if (silent) throw new Error('not asked');
        const got = await ask(c, 'GET', routeOf(host), (a) => Array.isArray(a?.items));
        if (fits(got)) out.push({ host, rev: got.rev, size: got.size, items: got.items.map(({ id, v }) => [id, v]) });
      } catch (e) {
        if (e?.status === 404) continue;
        if (!e?.status) silent = true;
        out.push(had ? { ...had, late: true } : { host, late: true });
      }
    }
    return out;
  }

  // The saved copy at hand, a newer one loading behind it. Null with the
  // setting or sync off. Waits only when there is no copy yet.
  async function copyFor(s, conf) {
    if (!otherHostsOn(s)) return null;
    const c = await service.config();
    if (!c.enabled || c.problem) return null;
    const key = ['vectors', c.host, c.endpoint, c.username, c.password, modelName(conf.model), conf.format, conf.dimensions].join('|');
    const copy = await syncedCopy('other-hosts-vectors', { key, load: (before) => load(c, conf, before) });
    const until = Date.now() + FIRST_LOAD_WAIT_MS;
    while (!copy.views && copy.loading && Date.now() < until) await new Promise((done) => { setTimeout(done, 25); });
    return copy;
  }

  function vectorsIn(held) {
    if (!unpacked.has(held)) unpacked.set(held, new Map(held.items.map(([id, v]) => [id, unpack(v)])));
    return unpacked.get(held);
  }

  // `items`: the exercises the sync service lists on other hosts now, so a
  // deleted one is never found by an old vector.
  function match(copy, items, size) {
    const held = new Map((copy.views ?? []).map((h) => [h.host, h]));
    const found = [];
    const uncovered = new Map();
    for (const item of items) {
      const host = held.get(item.owner);
      if (!host?.items || host.size !== size) {
        uncovered.set(item.owner, host?.otherModel || (host?.items && host.size !== size) ? 'it uses another model or vector size'
          : host?.late || copy.failed ? 'its vectors could not be read' : !copy.views ? 'its vectors are still loading' : 'it has sent no vectors');
        continue;
      }
      const vector = vectorsIn(host).get(item.open.id);
      if (vector) found.push({ item, vector });
    }
    const old = copy.views && (copy.failed || copy.views.some((h) => h.items && h.late)) && copy.savedAt;
    return {
      found,
      about: {
        notCovering: [...uncovered].map(([host, reason]) => ({ host, reason })).sort((a, b) => a.host.localeCompare(b.host)),
        readAt: copy.savedAt ? new Date(copy.savedAt).toISOString() : null,
        ...(old && { old: true }), ...(copy.loading && !copy.views && { loading: true }),
      },
    };
  }

  return { pushed, copyFor, match };
}
