// The other synced hosts' exercises as evidence about the learner: which rows
// count, which are copies of one exercise, and what the answer could not know.
// createFleetEvidence() loads the rows; joinFleet() is pure.
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { cleanLesson } from './exercise-lesson.mjs';
import { remoteHref } from './exercise-address.mjs';
import { exerciseTitle } from './exercise-prompt.mjs';
import { hostFacts } from './fleet-hosts.mjs';

const LIMIT_MS = 3_000;     // a command waits this long, then uses the saved copy
const REUSE_MS = 30_000;    // also after a failure, so one request never waits twice
const FILE = 'fleet-evidence.json';

// deps: configHome(), config() → the sync settings or null when sync is off,
// fleet(config) → GET /v1/fleet, leaving() → ids of this host being removed.
// load() → null with sync off, else {host, hosts, rows, savedAt, error}: `rows` is null
// when there is nothing to use, `savedAt` is set when they come from the saved copy.
// `mine` names this host's own live exercises; they are not in `rows`, because
// the callers count this host from its folders.
export function createFleetEvidence({ configHome, config, fleet, leaving = async () => new Set() }) {
  let last = null; // { key, at, answer }

  async function read(c, key) {
    const file = path.join(configHome(), FILE);
    let timer;
    const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${LIMIT_MS / 1000} s`)), LIMIT_MS); });
    try {
      const f = await Promise.race([fleet(c), limit]);
      // Cut off half way: unknown, never an empty list, which would also replace the saved one.
      if (!Array.isArray(f?.exercises)) throw new Error('the answer stopped before the end');
      const gone = await leaving().catch(() => new Set());
      const address = new Map((f?.hosts ?? []).map((h) => [h?.host, h?.openUrl]));
      const rows = (f?.exercises ?? [])
        .filter((e) => e?.host && e.id && (e.host !== c.host || (e.localDeleted === true && !gone.has(e.id))))
        .map((e) => ({
          id: e.id, host: e.host, topic: e.topic, name: e.name, lesson: e.lesson ?? null, state: e.state ?? 'new', attempts: e.attempts ?? 0,
          updatedAt: e.updatedAt ?? null, finishedDates: e.finishedDates ?? [], restoredFrom: e.restoredFrom ?? null, localDeleted: e.localDeleted === true,
          path: e.path ?? null, url: !e.localDeleted && e.path && address.get(e.host) ? remoteHref(e, address.get(e.host)) : null,
          byHand: e.byHand === true, ...(Array.isArray(e.passes) && { passes: e.passes }), ...(typeof e.firstTry === 'boolean' && { firstTry: e.firstTry }),
        }));
      const mine = (f?.exercises ?? []).filter((e) => e?.host === c.host && e.id && e.localDeleted !== true && !gone.has(e.id)).map(({ topic, name }) => ({ topic, name }));
      const hosts = (f?.hosts ?? []).filter((h) => h?.host).map(({ host, lastSeenAt }) => ({ host, lastSeenAt: lastSeenAt ?? null }));
      await fs.writeFile(`${file}.${process.pid}`, JSON.stringify({ key, savedAt: new Date().toISOString(), hosts, rows, mine }), { mode: 0o600 })
        .then(() => fs.rename(`${file}.${process.pid}`, file)).catch(() => {});
      return { host: c.host, hosts, rows, mine, readAt: new Date().toISOString(), savedAt: null, error: null };
    } catch (e) {
      const saved = await fs.readFile(file, 'utf8').then(JSON.parse).catch(() => null);
      const usable = saved?.key === key && Array.isArray(saved.rows);
      return { host: c.host, hosts: usable ? saved.hosts ?? null : null, rows: usable ? saved.rows : null, mine: usable ? saved.mine ?? [] : [], savedAt: usable ? saved.savedAt : null, error: String(e?.message ?? e) };
    } finally {
      clearTimeout(timer);
    }
  }

  return async function load() {
    const c = await config();
    if (!c) return null;
    const key = createHash('sha256').update(JSON.stringify([c.host, c.endpoint, c.username, c.password])).digest('hex');
    if (last?.key !== key || Date.now() > last.until) {
      const entry = { key, until: Infinity, answer: null };
      entry.answer = read(c, key).finally(() => { entry.until = Date.now() + REUSE_MS; });
      last = entry;
    }
    return last.answer;
  };
}

const text = (v) => JSON.stringify(v, (_, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));

// Two lesson cards agree when both are there and every field both have is equal.
function agree(a, b) {
  const [x, y] = [cleanLesson(a), cleanLesson(b)];
  if (!x || !y) return false;
  const both = Object.keys(x).filter((k) => x[k] != null && y[k] != null);
  return both.length > 0 && both.every((k) => text(x[k]) === text(y[k]));
}

// own: this host's rows [{key, ref, lesson, restoredFrom}]; loaded: load()'s answer.
// → {exercises, elsewhere, unknown, clashes}
//   exercises  evidence rows to put before this host's own, grouped by `same`
//   elsewhere  rows to list: on another host only, each exercise once
//   unknown    rows left out because their passes or first try are not known
//   clashes    [{ref, hosts}] one name for different exercises
// A copy counts as the same exercise when one was restored from the other or
// their lesson cards agree. Otherwise `same` differs, so both count.
export function joinFleet(own, loaded) {
  const mine = new Set(own.map((r) => r.key));
  const all = [
    ...own.map((r) => ({ ...r, own: true })),
    ...(loaded?.rows ?? []).map((r) => ({ ...r, key: `${r.host}~${r.id}`, ref: `${r.topic}/${r.name}` })).filter((r) => !mine.has(r.key)),
  ];
  const parent = all.map((_, i) => i);
  const top = (i) => { while (parent[i] !== i) i = parent[i]; return i; };
  const join = (a, b) => { const [x, y] = [top(a), top(b)]; parent[Math.max(x, y)] = Math.min(x, y); }; // own rows come first, so they stay on top
  const at = new Map(all.map((r, i) => [r.key, i]));
  const named = new Map();
  all.forEach((r, i) => {
    if (r.restoredFrom && at.has(r.restoredFrom)) join(i, at.get(r.restoredFrom));
    const others = named.get(r.ref) ?? [];
    for (const j of others) if ((r.own && all[j].own) || agree(r.lesson, all[j].lesson)) join(i, j);
    named.set(r.ref, [...others, i]);
  });

  const sameOf = new Map(); // group → its `same`; a name already taken gets its host added
  const taken = new Set();
  all.forEach((r, i) => {
    const g = top(i);
    if (sameOf.has(g)) return;
    const same = taken.has(r.ref) ? `${r.ref}@${r.key}` : r.ref;
    taken.add(same);
    sameOf.set(g, same);
  });

  const clashes = [];
  for (const [ref, rows] of named) {
    const live = rows.filter((i) => !all[i].localDeleted);
    if (new Set(live.map(top)).size > 1) clashes.push({ ref, hosts: [...new Set(live.map((i) => all[i].host ?? loaded.host))] });
  }
  const shown = new Set(own.map((_, i) => top(i)));
  const elsewhere = [];
  const exercises = [];
  let unknown = 0;
  all.forEach((r, i) => {
    if (r.own) return;
    if (!r.localDeleted && !shown.has(top(i))) { shown.add(top(i)); elsewhere.push(r); }
    if (!Array.isArray(r.passes) || typeof r.firstTry !== 'boolean') { unknown++; return; }
    exercises.push({
      key: r.key, ref: r.ref, same: sameOf.get(top(i)), state: r.state, tries: r.attempts, at: r.updatedAt, lesson: r.lesson,
      finishedDates: r.finishedDates, passes: r.passes, byHand: r.byHand, firstTry: r.firstTry,
    });
  });
  return { exercises, elsewhere, unknown, clashes, sameOf: new Map(own.map((r, i) => [r.key, sameOf.get(top(i))])) };
}

// What the learner commands say about the other hosts; no lines when all is known.
export function fleetNotes(loaded, { unknown, clashes }) {
  if (!loaded) return [];
  return [
    ...(loaded.error ? [`PARTIAL: the sync service did not answer (${loaded.error}); other hosts ${loaded.rows ? `as of ${loaded.savedAt}` : 'are not counted'}`] : []),
    ...(unknown ? [`note: grader passes not known for ${unknown} exercise${unknown === 1 ? '' : 's'} on other hosts (older version there or in the sync service); left out, not counted as zero`] : []),
    ...clashes.map((c) => `note: ${c.ref} is a different exercise on ${c.hosts.join(' and ')}; both are counted`),
  ];
}

// Lesson cards for NEAR, with the fields a row needs.
export const fleetCards = (elsewhere, titleOf) => elsewhere.map((r) => ({
  id: r.id, owner: r.host, ref: r.ref, topic: r.topic, lesson: r.lesson ?? {}, dir: null, host: r.host, readme: null, archived: false, elsewhere: true,
  fields: {
    title: titleOf(r.name), setTitle: titleOf(r.topic), ref: r.ref, state: r.state, difficulty: r.lesson?.difficulty ?? null,
    host: r.host, path: r.path, elsewhere: true, exists: true, ...(r.url ? { url: r.url } : { url: null, urlMissing: `host ${r.host} has not set sync.openUrl` }),
  },
}));

// Passes of other hosts per day, in the shape of buildActivity()'s exercises. The
// snapshot dates passes only, so failed tries elsewhere are not in FOCUS. A pass
// this host's own copy also has is skipped.
export function fleetActivity(joined, { from, to }, ownPasses, dayOf) {
  const seen = new Set(ownPasses);
  return joined.exercises.flatMap((r) => {
    const byDay = {};
    for (const p of r.passes) {
      const id = `${r.same}|${p}`;
      const d = dayOf(p);
      if (seen.has(id) || !d || d < from || d > to) continue;
      seen.add(id);
      byDay[d] = [(byDay[d]?.[0] ?? 0) + 1, (byDay[d]?.[1] ?? 0) + 1];
    }
    if (!Object.keys(byDay).length) return [];
    const l = r.lesson ?? {};
    return [{ key: r.key, topic: r.ref.split('/')[0], tags: l.tags ?? [], nodes: l.nodes ?? [], skills: l.skills ?? [], host: r.key.split('~')[0], elsewhere: true, path: null, readme: null, archived: false, byDay }];
  });
}

// Puts the other hosts into what `brief` shows: cards for NEAR, passes for FOCUS,
// the notes and the host list. Call it after nameCards(): these cards have no folder
// here. `only` names one host: `data.hostCards` then holds its cards, and FOCUS its
// activity; `cards` keeps every host's, because topics are judged on all of them.
export function addFleet({ data, cards, activity }, own, loaded, joined, dayOf, only = '') {
  if (!joined) return;
  data.fleet = hostFacts({ host: loaded.host, hosts: loaded.hosts, rows: loaded.rows, readAt: loaded.savedAt ?? loaded.readAt ?? null, error: loaded.error });
  data.fleetNotes = fleetNotes(loaded, joined);
  if (only) {
    const elsewhere = only !== loaded.host;
    // Work done here for another host is in this host's cards, under its owner's name.
    const made = elsewhere ? cards.filter((k) => k.owner === only) : [...cards];
    const have = new Set(made.map((k) => k.id));
    const theirs = elsewhere ? (loaded.rows ?? []).filter((r) => r.host === only && !r.localDeleted && !have.has(r.id)) : [];
    const there = fleetCards(theirs.map((r) => ({ ...r, ref: `${r.topic}/${r.name}` })), exerciseTitle);
    data.hostCards = [...made, ...there];
    cards.push(...fleetCards(joined.elsewhere, exerciseTitle));
    if (elsewhere) {
      const passed = { exercises: joined.exercises.filter((r) => r.key.startsWith(`${only}~`)) };
      activity.exercises = [...activity.exercises.filter((x) => x.key?.startsWith(`${only}~`)), ...fleetActivity(passed, activity, [], dayOf)];
    }
    return;
  }
  cards.push(...fleetCards(joined.elsewhere, exerciseTitle));
  const ownPasses = own.flatMap((r) => r.passes.map((p) => `${joined.sameOf.get(r.key)}|${p}`));
  activity.exercises = [...activity.exercises, ...fleetActivity(joined, activity, ownPasses, dayOf)];
}

// own: this host's evidence rows. → all rows to judge by, this host's last; the
// same list with sync off. `joined` is joinFleet()'s answer, or null.
export function withFleet(own, loaded) {
  if (!loaded) return { exercises: own, joined: null };
  const joined = joinFleet(own.map((r) => ({ ...r, ref: r.same })), loaded);
  return { exercises: [...joined.exercises, ...own.map((r) => ({ ...r, ref: r.same, same: joined.sameOf.get(r.key) }))], joined };
}
