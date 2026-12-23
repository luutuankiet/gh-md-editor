// Where the pomodoro timer is kept, in <config>/map/:
//   pomodoro-timer.json    open blocks, and closed ones not filed yet
//   pomodoro-<year>.json   closed blocks, by the year in their key
//   pomodoro-items.json    last known name and place of the items with time
//
// Each file is one synced document: {version, account, serviceVersion, entries}, with entries
// {t, v} or {t, gone: true} as the service takes them. pomodoro-timer.json also holds what is
// only this host's: `offset` (service time minus host time, null when never learned) and
// `unsent` ({event id: when saved}), the events no other host has.
//
// They are not in DOCS of learner-sync.mjs on purpose: its ledger is one file rewritten whole,
// and its merge keeps one side of an entry, which would lose the other side's events.
//
// A block may be in the timer file and in its year at once (a crash while filing, or an event
// that came late). Every reader joins by key, so it counts once.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { locked, readChecked } from './map-data.mjs';
import { Refused, blockProblem, canon, currentTimer, decide, isBlockKey, joinBlocks, partsOf, sameFacts, shiftClock, startOf } from './pomodoro.mjs';

const TIMER = 'pomodoro-timer';
const ITEMS = 'pomodoro-items';
const FILE_AFTER_MS = 10 * 60_000;        // while a page may still show it as done
const FORGET_AFTER_MS = 30 * 86_400_000;  // marks of filed blocks, and ids of unsent events
const LEFTOVER_MS = 60_000;
const CLOCK_JITTER_MS = 2000;

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isText = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;
const isEntry = (e) => isObject(e) && Number.isFinite(e.t) && e.t >= 0 && (e.gone === true ? e.v === undefined : e.v !== undefined);
const yearDoc = (key) => `pomodoro-${key.slice(0, 4)}`;
const isYear = (name) => /^pomodoro-\d{4}$/.test(name);
const usable = (key, e) => !!e && !e.gone && isBlockKey(key) && !blockProblem(e.v);

export const isPomodoroDoc = (name) => name === TIMER || name === ITEMS || isYear(name);

const emptyDoc = () => ({ version: 1, account: null, serviceVersion: 0, entries: {} });

// A single entry this version cannot read is kept and left out of the sums, not an error.
function docProblem(d) {
  if (!isObject(d) || d.version !== 1 || !isObject(d.entries)) return 'is not a timer file this gh-md-editor knows';
  if (!Object.values(d.entries).every(isEntry)) return 'has a bad entry';
  if (d.offset !== undefined && d.offset !== null && !Number.isSafeInteger(d.offset)) return 'has a bad clock correction';
  return d.unsent === undefined || isObject(d.unsent) ? null : 'has a bad list of unsent events';
}

const itemProblem = (v) => (isObject(v) && isText(v.name, 300) && [v.up, v.set, v.to].every((x) => x === null || isText(x, 500))
  && Array.isArray(v.roads) && v.roads.every((r) => isText(r, 500)) ? null : 'an item needs {name, up, set, roads, to}');

// ---------- joining entries

const sameEntry = (a, b) => !!a && !!b && !!a.gone === !!b.gone
  && (a.gone || (!blockProblem(a.v) && !blockProblem(b.v) ? sameFacts(a.v, b.v) : canon(a.v) === canon(b.v)));

const later = (a, b) => (a.t !== b.t ? (a.t > b.t ? a : b) : canon(a) >= canon(b) ? a : b);

function joinBlockEntries(a, b) {
  if (!a || !b) return a ?? b;
  const [goodA, goodB] = [!blockProblem(a.v), !blockProblem(b.v)];
  if (!goodA || !goodB) return goodA ? a : goodB ? b : later(a, b);
  const v = joinBlocks(a.v, b.v);
  const like = [a, b].filter((e) => sameFacts(v, e.v));
  const t = Math.max(a.t, b.t);
  return { t: like.some((e) => e.t === t) ? t : t + 1, v };
}

// ---------- the store

// `host` names this machine in the events; `now` is replaced in proofs only.
export function createPomodoroStore({ configHome, host, now: hostNow = Date.now }) {
  const dir = () => path.join(configHome(), 'map');
  const fileOf = (name) => path.join(dir(), `${name}.json`);
  const cache = new Map(); // name → {sign, doc, problem}; documents in it are never changed
  let queue = Promise.resolve(); // this process's own saves wait here, not on the lock file

  async function readDoc(name) {
    const file = fileOf(name);
    const st = await fs.stat(file).catch(() => null);
    const sign = st && `${st.ino} ${st.size} ${st.mtimeMs}`;
    const known = cache.get(name);
    if (known && sign !== null && known.sign === sign) return known;
    const { value, problem } = await readChecked(file, docProblem);
    const got = { sign, doc: value ?? emptyDoc(), problem };
    cache.set(name, got);
    return got;
  }

  // The timer before the years: filing writes the year first, so a block that moves
  // meanwhile is seen twice and never missed.
  async function readAll() {
    const docs = new Map([[TIMER, await readDoc(TIMER)]]);
    const names = await fs.readdir(dir()).catch(() => []);
    for (const name of names.map((n) => n.replace(/\.json$/, '')).filter(isYear).sort()) docs.set(name, await readDoc(name));
    return docs;
  }

  const correctedNow = (docs) => hostNow() + (docs.get(TIMER).doc.offset ?? 0);

  function joined(docs) {
    const all = {};
    for (const doc of docs) {
      for (const [key, e] of Object.entries(doc.entries)) {
        if (usable(key, e)) all[key] = all[key] ? joinBlocks(all[key], e.v) : e.v;
      }
    }
    return all;
  }

  // Filed years hold nearly all blocks and hardly ever change, so their result is kept.
  let filed = { docs: [], blocks: {}, last: null };
  function filedBlocks(docs, now) {
    if (docs.length === filed.docs.length && docs.every((d, i) => d === filed.docs[i])) return filed;
    const all = joined(docs);
    let last = null;
    for (const [key, v] of Object.entries(all)) {
      if (startOf(v) !== null && (last === null || startOf(v) >= startOf(last.v))) last = { key, v };
    }
    filed = { docs, blocks: partsOf(all, now), last };
    return filed;
  }

  // → {blocks, timer}. Blocks of the timer file that start after all filed ones can only
  // change the last of those; anything else is worked out in full.
  function solve(docs, now) {
    const old = filedBlocks([...docs].filter(([name]) => isYear(name)).map(([, d]) => d.doc), now);
    const open = joined([docs.get(TIMER).doc]);
    const after = Object.entries(open).every(([key, v]) => !Object.hasOwn(old.blocks, key) && startOf(v) !== null && (!old.last || startOf(v) > startOf(old.last.v)));
    if (!after) {
      const blocks = partsOf(joined([...docs].filter(([name]) => name !== ITEMS).map(([, d]) => d.doc)), now);
      return { blocks, timer: currentTimer(blocks, now) };
    }
    const recent = partsOf({ ...(old.last && { [old.last.key]: old.last.v }), ...open }, now);
    return { blocks: { ...old.blocks, ...recent }, timer: currentTimer(recent, now) };
  }

  function shown(docs) {
    const now = correctedNow(docs);
    const { blocks, timer } = solve(docs, now);
    const { offset = null, unsent = {} } = docs.get(TIMER).doc;
    return {
      now, offset, blocks, timer, unsent: Object.keys(unsent).length,
      problems: [...docs.values()].map((d) => d.problem).filter(Boolean),
    };
  }

  // → {now, offset, blocks, timer, unsent, problems}: `now` is the corrected time, `blocks`
  // every block with its parts, `timer` the one started last (see currentTimer).
  const read = async () => shown(await readAll());

  // ---------- writing

  async function dropLeftovers() {
    for (const name of await fs.readdir(dir())) {
      if (!/^pomodoro-.+\.json\..+\.tmp$/.test(name)) continue;
      const st = await fs.stat(path.join(dir(), name)).catch(() => null);
      if (st && Date.now() - st.mtimeMs > LEFTOVER_MS) await fs.unlink(path.join(dir(), name)).catch(() => {});
    }
  }

  // Runs `work(draft)` as the only writer, on this host, of all timer files. It returns after
  // everything is on disk. Work may run again from a fresh read, so it must not keep state.
  function change(work) {
    const run = queue.then(() => locked(fileOf(TIMER), async (save) => {
      await dropLeftovers();
      const docs = await readAll();
      docs.set(ITEMS, await readDoc(ITEMS));
      const before = new Map([...docs].map(([name, d]) => [name, d.doc]));
      const draft = {
        docs,
        doc(name) {
          const d = docs.get(name);
          if (d?.problem) throw new Refused(409, `${d.problem}. Nothing was saved; repair or move the file.`);
          return d?.doc ?? emptyDoc();
        },
        put(name, fields) { docs.set(name, { doc: { ...draft.doc(name), ...fields }, problem: null }); },
        entry(name, key, entry) { draft.put(name, { entries: { ...draft.doc(name).entries, [key]: entry } }); },
      };
      draft.doc(TIMER);
      const result = await work(draft);
      tidy(draft);
      // Years before the timer: see readAll. `cache` learns the new files on the next read.
      const changed = [...docs.keys()].filter((name) => docs.get(name).doc !== before.get(name) && !docs.get(name).problem);
      for (const name of changed.sort((a, b) => (a === TIMER) - (b === TIMER))) await save(fileOf(name), JSON.stringify(docs.get(name).doc) + '\n');
      return typeof result === 'function' ? result(new Set(changed)) : result;
    }));
    queue = run.catch(() => {});
    return run;
  }

  // Files what ended a while ago, forgets old marks, and brings stored parts up to date.
  function tidy(draft) {
    const now = correctedNow(draft.docs);
    const { blocks } = solve(draft.docs, now);
    const timer = { ...draft.doc(TIMER).entries };
    let moved = false;
    for (const [key, e] of Object.entries(timer)) {
      const block = blocks[key];
      if (e.gone && e.t < now - FORGET_AFTER_MS) { delete timer[key]; moved = true; }
      if (!usable(key, e) || block.end === null || block.end > now - FILE_AFTER_MS || draft.docs.get(yearDoc(key))?.problem) continue;
      draft.entry(yearDoc(key), key, joinBlockEntries(draft.doc(yearDoc(key)).entries[key], e));
      timer[key] = { t: Math.max(now, e.t + 1), gone: true };
      moved = true;
    }
    const { unsent = {} } = draft.doc(TIMER);
    const young = Object.entries(unsent).filter(([, at]) => at > hostNow() - FORGET_AFTER_MS);
    if (moved) draft.put(TIMER, { entries: timer });
    if (young.length < Object.keys(unsent).length) draft.put(TIMER, { unsent: Object.fromEntries(young) });

    for (const [name, { doc, problem }] of [...draft.docs]) {
      if (name === ITEMS || problem) continue;
      const stale = Object.entries(doc.entries).filter(([key, e]) => usable(key, e) && e.v !== blocks[key] && sameFacts(e.v, blocks[key]));
      if (stale.length > 0) draft.put(name, { entries: { ...doc.entries, ...Object.fromEntries(stale.map(([key, e]) => [key, { ...e, v: blocks[key] }])) } });
    }
  }

  // One action of a reader (see `decide`) → {changed, key, ...read()}. It is on disk when
  // this resolves. `id`: the page's own id for the press, so that a repeat counts once.
  function act(action, { id = randomBytes(8).toString('hex') } = {}) {
    return change((draft) => {
      const { now, offset, blocks } = shown(draft.docs);
      const { key, block, event } = decide(blocks, action, { now, host, clock: offset, id, newKey: randomBytes(8).toString('hex') });
      if (event) {
        const timer = draft.doc(TIMER);
        // A block that was filed, or reopened by a late event, goes on in its year.
        const name = usable(key, timer.entries[key]) || action.do === 'start' ? TIMER : yearDoc(key);
        const had = draft.doc(name).entries[key];
        draft.entry(name, key, { t: Math.max(now, (had?.t ?? 0) + 1), v: block });
        draft.put(TIMER, { unsent: { ...timer.unsent, [event.id]: hostNow() } });
      }
      return () => ({ changed: event !== null, key, ...shown(draft.docs) });
    });
  }

  // Files what is due without an action; safe to call at any time.
  const fileClosed = () => change(() => {});

  // ---------- the seam for sync

  // Names of the documents this host has. The service may list more years.
  const documents = async () => [...new Set([TIMER, ITEMS, ...(await readAll()).keys()])];

  // Joins the service's entries of one document into this host's.
  // → {entries, send, changed}: PUT `entries` with the version just read when `send` is true;
  // `changed` when pages should look again. Do pomodoro-timer first: a block that another
  // host has filed moves its events to the year, which must be sent after.
  function absorb(name, theirs, { account, serviceVersion } = {}) {
    if (!isPomodoroDoc(name)) throw new Error(`${name} is not a timer document`);
    const remote = Object.fromEntries(Object.entries(isObject(theirs) ? theirs : {}).filter(([key, e]) => key !== '__proto__' && isEntry(e)));
    return change((draft) => {
      const entries = { ...draft.doc(name).entries };
      let learned = false;
      const years = () => [...draft.docs].filter(([n]) => isYear(n)).map(([, d]) => d.doc);
      const yearsBefore = years();
      for (const [key, e] of Object.entries(remote)) {
        const mine = entries[key];
        if (sameEntry(mine, e)) continue;
        const next = name === ITEMS ? (mine ? later(mine, e) : e) : name === TIMER && (mine?.gone || e.gone) ? marked(draft, key, mine, e) : joinBlockEntries(mine, e);
        if (next === null || next === mine) continue;
        entries[key] = next;
        learned = true;
      }
      if (learned) draft.put(name, { entries });
      const moved = name === TIMER && years().some((doc, i) => doc !== yearsBefore[i]);
      const link = { ...(account !== undefined && { account }), ...(serviceVersion !== undefined && { serviceVersion }) };
      if (Object.entries(link).some(([k, v]) => canon(draft.doc(name)[k]) !== canon(v))) draft.put(name, link);
      if (name !== ITEMS) forgetUnsent(draft, remote);
      return () => {
        const mine = draft.doc(name).entries;
        return { entries: mine, send: !Object.entries(mine).every(([key, e]) => sameEntry(remote[key], e)), changed: learned || moved };
      };
    });
  }

  // One side has filed the block: the mark stays, and what the other side knows joins the year.
  function marked(draft, key, mine, theirs) {
    const live = [mine, theirs].find((e) => e && !e.gone);
    const mark = [mine, theirs].filter((e) => e?.gone).reduce(later);
    if (live && isBlockKey(key)) {
      const year = draft.doc(yearDoc(key)).entries[key];
      const joined = joinBlockEntries(year, live);
      if (!sameEntry(year, joined)) draft.entry(yearDoc(key), key, joined);
    } else if (!mine && mark.t < correctedNow(draft.docs) - FORGET_AFTER_MS) return null;
    return mine?.gone ? mine : mark;
  }

  function forgetUnsent(draft, entries) {
    const { unsent = {} } = draft.doc(TIMER);
    const known = new Set(Object.values(entries).flatMap((e) => (e.gone || blockProblem(e.v) ? [] : e.v.events.map((x) => x.id))));
    const left = Object.entries(unsent).filter(([id]) => !known.has(id));
    if (left.length < Object.keys(unsent).length) draft.put(TIMER, { unsent: Object.fromEntries(left) });
  }

  // After a PUT was accepted: `entries` as they were sent.
  const markSent = (name, entries, serviceVersion) => change((draft) => {
    draft.put(name, { serviceVersion });
    if (name !== ITEMS) forgetUnsent(draft, entries);
  });

  // The service's time minus this host's, in ms. Call it before `absorb` and before sending:
  // events made while the correction was unknown or old move to the new one.
  async function setOffset(offset) {
    if (!Number.isSafeInteger(offset)) throw new Error('the clock correction must be whole milliseconds');
    const known = (await readDoc(TIMER)).doc.offset ?? null;
    if (known !== null && Math.abs(known - offset) < CLOCK_JITTER_MS) return;
    await change((draft) => {
      const ids = new Set(Object.keys(draft.doc(TIMER).unsent ?? {}));
      for (const [name, { doc, problem }] of [...draft.docs]) {
        if (name === ITEMS || problem) continue;
        for (const [key, e] of Object.entries(doc.entries)) {
          const v = usable(key, e) ? shiftClock(e.v, ids, offset) : e.v;
          if (v !== e.v) draft.entry(name, key, { t: e.t + 1, v });
        }
      }
      draft.put(TIMER, { offset });
    });
  }

  // ---------- items

  // → {`<kind>|<id>`: {name, up, set, roads, to}}
  const readItems = async () => Object.fromEntries(Object.entries((await readDoc(ITEMS)).doc.entries)
    .filter(([, e]) => !e.gone && !itemProblem(e.v)).map(([key, e]) => [key, e.v]));

  const saveItems = (items) => change((draft) => {
    const now = correctedNow(draft.docs);
    for (const [key, v] of Object.entries(items)) {
      const wrong = /^[a-z]+\|./.test(key) ? itemProblem(v) : 'an item key must be <kind>|<id>';
      if (wrong) throw new Refused(400, wrong);
      const had = draft.doc(ITEMS).entries[key];
      if (!had || had.gone || canon(had.v) !== canon(v)) draft.entry(ITEMS, key, { t: Math.max(now, (had?.t ?? 0) + 1), v });
    }
  });

  return { read, act, fileClosed, documents, absorb, markSent, setOffset, readItems, saveItems };
}
