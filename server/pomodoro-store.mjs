// Where the pomodoro timer is kept, in <config>/map/:
//   pomodoro-timer.json    open blocks, and closed ones not filed yet
//   pomodoro-<year>.json   closed blocks, by the year in their key
//   pomodoro-items.json    last known name and place of the items with time
//
// Each file is one synced document: {version, account, serviceVersion, entries}, with entries
// {t, v} or {t, gone: true} as the service takes them. pomodoro-timer.json also holds what is
// only this host's: `offset` (service time minus host time, null when never learned) and
// `unsent` ({event id: when saved}), the events no other host has. `dirty` on a document: its
// entries hold something the service has not accepted yet. It is on disk, so a failed upload
// is still known after a restart.
//
// Each sync account has its own folder, so nothing of one account is ever sent to another. The
// first account keeps <config>/map/; any other gets <config>/map/pomodoro-<12 hex>/, and
// pomodoro-account.json {folder} names the one in use. Switching saves only that file.
//
// They are not in DOCS of learner-sync.mjs on purpose: its ledger is one file rewritten whole,
// and its merge keeps one side of an entry, which would lose the other side's events.
//
// A block may be in the timer file and in its year at once (a crash while filing, or an event
// that came late). Every reader joins by key, so it counts once.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { locked, readChecked } from './map-data.mjs';
import { Refused, blockProblem, canon, currentTimer, decide, isBlockKey, joinBlocks, partsOf, sameFacts, shiftClock, startOf } from './pomodoro.mjs';

const TIMER = 'pomodoro-timer';
const ITEMS = 'pomodoro-items';
const POINTER = 'pomodoro-account';
const FILE_AFTER_MS = 10 * 60_000;        // while a page may still show it as done
const FORGET_AFTER_MS = 30 * 86_400_000;  // marks of filed blocks, and ids of unsent events
const LEFTOVER_MS = 60_000;
const CLOCK_JITTER_MS = 2000;

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isText = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;
const isEntry = (e) => isObject(e) && Number.isFinite(e.t) && e.t >= 0 && (e.gone === true ? e.v === undefined : e.v !== undefined);
const yearDoc = (key) => `pomodoro-${key.slice(0, 4)}`;
const isYear = (name) => /^pomodoro-\d{4}$/.test(name);
const folderOf = (account) => `pomodoro-${createHash('sha256').update(canon(account)).digest('hex').slice(0, 12)}`;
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

// `host` (text, or a function when it can change) names this machine in the events; `now` is replaced in proofs only.
export function createPomodoroStore({ configHome, host, now: hostNow = Date.now }) {
  const hostName = typeof host === 'function' ? host : () => host;
  const root = () => path.join(configHome(), 'map');
  const fileOf = (folder, name) => path.join(root(), folder, `${name}.json`);
  const cache = new Map(); // file → {sign, doc, problem}; documents in it are never changed
  let queue = Promise.resolve(); // this process's own saves wait here, not on the lock file

  // Read it once per piece of work and pass it on: a second look could be another account's.
  // Missing or damaged means the first account's; the next `useAccount` puts it right.
  async function currentFolder() {
    const text = await fs.readFile(fileOf('', POINTER), 'utf8').catch(() => '{}');
    try {
      const folder = JSON.parse(text)?.folder;
      return /^pomodoro-[0-9a-f]{12}$/.test(folder) ? folder : '';
    } catch { return ''; }
  }

  async function signOf(file) {
    const st = await fs.stat(file).catch(() => null);
    return st && `${st.ino} ${st.size} ${st.mtimeMs}`;
  }

  async function readDoc(folder, name) {
    const file = fileOf(folder, name);
    const sign = await signOf(file);
    const known = cache.get(file);
    if (known && sign !== null && known.sign === sign) return known;
    const { value, problem } = await readChecked(file, docProblem);
    const got = { sign, doc: value ?? emptyDoc(), problem };
    cache.set(file, got);
    return got;
  }

  // The timer before the years: filing writes the year first, so a block that moves
  // meanwhile is seen twice and never missed.
  async function readAll(folder) {
    const docs = new Map([[TIMER, await readDoc(folder, TIMER)]]);
    const names = await fs.readdir(path.join(root(), folder)).catch(() => []);
    for (const name of names.map((n) => n.replace(/\.json$/, '')).filter(isYear).sort()) docs.set(name, await readDoc(folder, name));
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
  const read = async () => shown(await readAll(await currentFolder()));

  // ---------- writing

  async function dropLeftovers(folder) {
    const dir = path.join(root(), folder);
    for (const name of await fs.readdir(dir).catch(() => [])) {
      if (!/^pomodoro-.+\.json\..+\.tmp$/.test(name)) continue;
      const st = await fs.stat(path.join(dir, name)).catch(() => null);
      if (st && Date.now() - st.mtimeMs > LEFTOVER_MS) await fs.unlink(path.join(dir, name)).catch(() => {});
    }
  }

  // The only writer, on this host, of all timer files. One lock for all folders, so that an
  // account switch waits for a save and the other way round.
  function alone(work) {
    const run = queue.then(() => locked(fileOf('', TIMER), async (save) => work(await currentFolder(), save)));
    queue = run.catch(() => {});
    return run;
  }

  async function saveDoc(save, folder, name, doc) {
    const file = fileOf(folder, name);
    await save(file, JSON.stringify(doc) + '\n');
    cache.set(file, { sign: await signOf(file), doc, problem: null });
  }

  // Runs `work(draft)` as the only writer, on this host, of all timer files. It returns after
  // everything is on disk. Work may run again from a fresh read, so it must not keep state.
  function change(work) {
    return alone(async (folder, save) => {
      await dropLeftovers(folder);
      const docs = await readAll(folder);
      docs.set(ITEMS, await readDoc(folder, ITEMS));
      const before = new Map([...docs].map(([name, d]) => [name, d.doc]));
      const draft = {
        docs,
        doc(name) {
          const d = docs.get(name);
          if (d?.problem) throw new Refused(409, `${d.problem}. Nothing was saved; repair or move the file.`);
          return d?.doc ?? emptyDoc();
        },
        put(name, fields) { docs.set(name, { doc: { ...draft.doc(name), ...(fields.entries && { dirty: true }), ...fields }, problem: null }); },
        entry(name, key, entry) { draft.put(name, { entries: { ...draft.doc(name).entries, [key]: entry } }); },
      };
      draft.doc(TIMER);
      const result = await work(draft);
      tidy(draft);
      // Years before the timer: see readAll.
      const changed = [...docs.keys()].filter((name) => docs.get(name).doc !== before.get(name) && !docs.get(name).problem);
      for (const name of changed.sort((a, b) => (a === TIMER) - (b === TIMER))) await saveDoc(save, folder, name, docs.get(name).doc);
      return typeof result === 'function' ? result() : result;
    });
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
      // The parts are worked out by every host, so they are no reason to send.
      if (stale.length > 0) draft.put(name, { dirty: doc.dirty === true, entries: { ...doc.entries, ...Object.fromEntries(stale.map(([key, e]) => [key, { ...e, v: blocks[key] }])) } });
    }
  }

  // One action of a reader (see `decide`) → {changed, key, ...read()}. It is on disk when
  // this resolves. `id`: the page's own id for the press, so that a repeat counts once.
  function act(action, { id = randomBytes(8).toString('hex') } = {}) {
    return change((draft) => {
      const { now, offset, blocks } = shown(draft.docs);
      const { key, block, event } = decide(blocks, action, { now, host: hostName(), clock: offset, id, newKey: randomBytes(8).toString('hex') });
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
  const documents = async () => [...new Set([TIMER, ITEMS, ...(await readAll(await currentFolder())).keys()])];

  // → {name: {serviceVersion, dirty}} for each of them.
  async function links() {
    const folder = await currentFolder();
    const docs = (await readAll(folder)).set(ITEMS, await readDoc(folder, ITEMS));
    return Object.fromEntries([...docs].map(([name, { doc }]) => [name, { serviceVersion: doc.serviceVersion ?? 0, dirty: doc.dirty === true }]));
  }

  // Shows and saves the timer of `account` ([endpoint, username]) from now on → whether that
  // is another one than before. Time recorded before sync was ever used goes to the first
  // account. The owner is on disk before the switch, and both before anything is sent.
  const useAccount = (account) => alone(async (folder, save) => {
    const timerOf = async (f) => {
      const { doc, problem } = await readDoc(f, TIMER);
      if (problem) throw new Refused(409, `${problem}. Nothing was synced; repair or move the file.`);
      return doc;
    };
    const isMine = (doc) => canon(doc.account ?? null) === canon(account);
    if (isMine(await timerOf(folder))) return false;
    const first = await timerOf('');
    const next = isMine(first) || (first.account ?? null) === null ? '' : folderOf(account);
    const doc = next === '' ? first : await timerOf(next);
    if (!isMine(doc)) {
      await fs.mkdir(path.join(root(), next), { recursive: true, mode: 0o700 });
      await saveDoc(save, next, TIMER, { ...doc, account });
    }
    if (next !== folder) await save(fileOf('', POINTER), JSON.stringify({ folder: next }) + '\n');
    return next !== folder;
  });

  // An answer that comes after a switch must not land in the other account's files.
  function mustBe(draft, account) {
    if (account !== undefined && canon(draft.doc(TIMER).account ?? null) !== canon(account)) throw new Error('the sync account changed meanwhile');
  }

  // Joins the service's entries of one document into this host's.
  // → {entries, send, changed, own, filedYears}: PUT `entries` with the version just read when
  // `send` is true; `changed` when pages should look again; `own`: how many of this host's
  // unsent events the service turns out to have; `filedYears`: year documents to read next,
  // because another host has filed a block there. After pomodoro-timer, look at `links` again:
  // events of a block that another host has filed move to the year, which must then be sent.
  function absorb(name, theirs, { account, serviceVersion } = {}) {
    if (!isPomodoroDoc(name)) throw new Error(`${name} is not a timer document`);
    const remote = Object.fromEntries(Object.entries(isObject(theirs) ? theirs : {}).filter(([key, e]) => key !== '__proto__' && isEntry(e)));
    return change((draft) => {
      mustBe(draft, account);
      const entries = { ...draft.doc(name).entries };
      const filedYears = new Set();
      let learned = false;
      const years = () => [...draft.docs].filter(([n]) => isYear(n)).map(([, d]) => d.doc);
      const yearsBefore = years();
      for (const [key, e] of Object.entries(remote)) {
        const mine = entries[key];
        if (sameEntry(mine, e)) continue;
        const next = name === ITEMS ? (mine ? later(mine, e) : e) : name === TIMER && (mine?.gone || e.gone) ? marked(draft, key, mine, e) : joinBlockEntries(mine, e);
        if (next === null || next === mine) continue;
        if (name === TIMER && next.gone && isBlockKey(key)) filedYears.add(yearDoc(key));
        entries[key] = next;
        learned = true;
      }
      if (learned) draft.put(name, { entries });
      const moved = name === TIMER && years().some((doc, i) => doc !== yearsBefore[i]);
      const link = { ...(account !== undefined && { account }), ...(serviceVersion !== undefined && { serviceVersion }) };
      if (Object.entries(link).some(([k, v]) => canon(draft.doc(name)[k]) !== canon(v))) draft.put(name, link);
      const own = name === ITEMS ? 0 : forgetUnsent(draft, remote);
      tidy(draft); // it may file blocks, which changes what there is to send
      setDirty(draft, name, remote);
      return () => ({ entries: draft.doc(name).entries, send: draft.doc(name).dirty === true, changed: learned || moved, own, filedYears: [...filedYears] });
    });
  }

  function setDirty(draft, name, atService) {
    const doc = draft.doc(name);
    const dirty = !Object.entries(doc.entries).every(([key, e]) => sameEntry(atService[key], e));
    if (dirty !== (doc.dirty === true)) draft.put(name, { dirty });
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

  // → how many of this host's events are now known to be in `entries` of the service.
  function forgetUnsent(draft, entries) {
    const { unsent = {} } = draft.doc(TIMER);
    const known = new Set(Object.values(entries).flatMap((e) => (e.gone || blockProblem(e.v) ? [] : e.v.events.map((x) => x.id))));
    const left = Object.entries(unsent).filter(([id]) => !known.has(id));
    const own = Object.keys(unsent).length - left.length;
    if (own > 0) draft.put(TIMER, { unsent: Object.fromEntries(left) });
    return own;
  }

  // After a PUT was accepted: `entries` as they were sent → {own}, as in `absorb`.
  const markSent = (name, entries, serviceVersion, { account } = {}) => change((draft) => {
    mustBe(draft, account);
    draft.put(name, { serviceVersion });
    setDirty(draft, name, entries); // something may have been added while it was on its way
    return { own: name === ITEMS ? 0 : forgetUnsent(draft, entries) };
  });

  // The service's time minus this host's, in ms. Call it before `absorb` and before sending:
  // events made while the correction was unknown or old move to the new one. `error`: how far
  // off the measurement can be; a difference inside it says nothing.
  async function setOffset(offset, error = 0) {
    if (!Number.isSafeInteger(offset)) throw new Error('the clock correction must be whole milliseconds');
    const known = (await readDoc(await currentFolder(), TIMER)).doc.offset ?? null;
    if (known !== null && Math.abs(known - offset) < Math.max(CLOCK_JITTER_MS, error)) return;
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
  const readItems = async () => Object.fromEntries(Object.entries((await readDoc(await currentFolder(), ITEMS)).doc.entries)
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

  return { read, act, fileClosed, documents, links, useAccount, absorb, markSent, setOffset, readItems, saveItems };
}
