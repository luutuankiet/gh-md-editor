// Keeps the pomodoro timer and its recorded time the same on every host, through the sync
// service of progress-sync.mjs. Events are joined by id, never overwritten: read a document,
// join it with this host's, and write it back only when this host knows more.
//
// Kinds of pass, each including the one before:
//   look  the timer document, and years another host has just filed into; a page came back,
//         or another host said that something happened
//   ask   also what this host has not uploaded
//   full  also the list of the service, for changes in documents nobody mentioned; that list
//         reads every document, so only at start, after a wake or an outage, and every 15 min
import { isPomodoroDoc } from './pomodoro-store.mjs';

const TIMER = 'pomodoro-timer';
const KINDS = ['look', 'ask', 'full'];
const PUT_TRIES = 5;
const TICK_MS = 1000;
const TOLERANCE_MS = TICK_MS; // the next tick would be too late
// How often this host asks the service, whether a page is open or not. One ask is one request,
// so these set the cost: asking every 20 s all day from every host would pass the service's
// free tier. They are also the longest wait when a look call fails.
const ASK_IN_USE_MS = 20_000; // a timer runs, is paused, or ended less than IN_USE_AFTER_END_MS ago
const ASK_AT_REST_MS = 60_000;
const IN_USE_AFTER_END_MS = 10 * 60_000;
const FULL_MS = 15 * 60_000;
const OLD_SERVICE_MS = 5 * 60_000;
const WAKE_MS = 30_000;
const START_MS = 3000;
const AFTER_SAVE_MS = 50;
const LOOK_GAP_MS = 2000;
const HOUR_MS = 3_600_000;
const LOOKS_PER_HOUR = 120;
const FRESH_MS = 30_000;

const hostsIn = (entries) => new Set(Object.values(entries ?? {}).flatMap((e) => Object.values(e?.v?.events ?? {})).map((e) => e?.host).filter((h) => typeof h === 'string' && h));
const larger = (a, b) => (KINDS.indexOf(a) >= KINDS.indexOf(b) ? a : b);

// `host`: as given to the store.
// `onChange({now, timer, documents, news})`: pages should look again. `onSent()`: the service
// took events made here, so the other hosts should look. `onHosts(names)`: hosts that the
// service's timer document names.
export function createPomodoroSync({ store, settings, service, host, now = Date.now, onChange, onSent, onHosts }) {
  const hostName = typeof host === 'function' ? host : () => host;
  let status = { state: 'waiting', message: null, at: null };
  let running = null;
  let next = null; // {kind, promise, go}: the one pass that waits for the running one
  let needFull = true; // until the service's list was seen since the start, a switch or an outage
  let lastPass = now();
  let lastFull = now();
  let lastTick = now();
  let looks = []; // times of the look passes of the last hour
  let lookWaits = null;
  let inUse = false; // as of the last pass
  let saveTimer = null;
  const wanted = new Set(); // year documents to read, until that worked

  // The Date header has whole seconds: the service's time was somewhere in that second, and
  // at some moment between sending and the answer. Take the middle of both.
  async function learnClock(date, sent, got) {
    const at = Date.parse(date ?? '');
    if (!Number.isFinite(at) || got < sent) return;
    await store.setOffset(Math.round(at + 500 - (sent + got) / 2), 500 + (got - sent) / 2);
  }

  async function syncDoc(c, account, name, seen) {
    const route = `/v1/learner/${name}`;
    for (let tries = 0; tries < PUT_TRIES; tries++) {
      const sentAt = now();
      let clock = null;
      const remote = await service.call(c, 'GET', route, undefined, true, undefined, (date) => { clock = [date, sentAt, now()]; });
      if (clock) await learnClock(...clock);
      if (name === TIMER) onHosts?.(hostsIn(remote?.entries));
      const mine = await store.absorb(name, remote?.entries, { account, serviceVersion: remote?.version ?? 0 });
      if (mine.changed) seen.documents.add(name);
      seen.own += mine.own;
      for (const year of mine.filedYears) wanted.add(year);
      wanted.delete(name);
      if (!mine.send) return;
      try {
        const saved = await service.call(c, 'PUT', route, { version: remote?.version ?? 0, entries: mine.entries });
        seen.own += (await store.markSent(name, mine.entries, saved.version, { account })).own;
        return;
      } catch (e) {
        if (e?.status !== 409) throw e; // 409: another host saved in between, so join again
      }
    }
    throw new Error('other hosts keep saving; trying again later');
  }

  async function syncAll(c, account, kind, seen) {
    const failed = [];
    const each = async (names) => {
      for (const name of names) {
        try { await syncDoc(c, account, name, seen); } catch (e) {
          if (!e?.status || e.status === 401 || e.status === 404) throw e; // nothing else will work either
          failed.push(String(e.message));
        }
      }
    };
    const unsentDocs = async () => Object.entries(await store.links()).filter(([name, d]) => d.dirty && name !== TIMER).map(([name]) => name);
    // A filed block leaves the timer document, so its year must be at the service before.
    const early = (await unsentDocs()).filter((name) => isPomodoroDoc(name) && /\d{4}$/.test(name));
    await each(early);
    await syncDoc(c, account, TIMER, seen);
    if (kind === 'look') {
      await each([...wanted]);
      return failed[0] ?? null;
    }
    if (kind === 'full') {
      const listed = (await service.call(c, 'GET', '/v1/learner'))?.docs ?? [];
      const known = await store.links();
      const versions = new Map([...Object.keys(known).map((name) => [name, 0]), ...listed.map((d) => [d.name, d.version])]);
      for (const [name, version] of versions) if (name !== TIMER && isPomodoroDoc(name) && version !== (known[name]?.serviceVersion ?? 0)) wanted.add(name);
      needFull = false;
      lastFull = now();
    }
    await each(new Set([...wanted, ...await unsentDocs()]));
    return failed[0] ?? null;
  }

  const isInUse = ({ timer, now: at }) => !!timer && (timer.state !== 'ended' || at - timer.end < IN_USE_AFTER_END_MS);

  function newsOf(before, after) {
    const t = after.timer;
    if (!t) return null;
    const isNew = before.timer?.key !== t.key;
    const what = isNew && t.state !== 'ended' ? 'start' : t.how === 'finished' && (isNew || before.timer.state !== 'ended') ? 'finish' : null;
    if (what === null || (what === 'start' && t.host === hostName())) return null;
    const at = what === 'start' ? t.start : t.end;
    const age = after.now - at;
    return { what, key: t.key, at, host: t.host, age, fresh: age < FRESH_MS };
  }

  async function pass(asked) {
    lastPass = now();
    const conf = await settings();
    if (!conf['exercises.enabled']) return;
    const c = await service.config();
    const was = status.state;
    const seen = { documents: new Set(), own: 0 };
    const set = (state, message = null) => { status = { state, message, at: now() }; };
    const before = await store.read();
    inUse = isInUse(before);
    let switched = false;
    if (!c.enabled || c.problem) {
      needFull = true;
      await store.fileClosed();
      set(c.enabled ? 'error' : 'off', c.enabled ? c.problem : null);
    } else {
      try {
        const account = [c.endpoint ?? '', c.username ?? ''];
        switched = await store.useAccount(account);
        if (switched) { wanted.clear(); needFull = true; }
        const problem = await syncAll(c, account, needFull ? 'full' : asked, seen);
        set(problem ? 'error' : 'ok', problem);
      } catch (e) {
        needFull = true;
        if (e?.status === 404) set('old-service', 'The sync service needs an update (1.5.0 or newer) before the timer reaches your other hosts. It is saved on this host.');
        else set('error', String(e?.message ?? e));
      }
    }
    if (seen.own > 0) onSent?.();
    if (!switched && seen.documents.size === 0 && seen.own === 0 && status.state === was) return;
    const after = await store.read();
    inUse = isInUse(after);
    const news = seen.documents.size > 0 && !switched ? newsOf(before, after) : null;
    onChange?.({ now: after.now, timer: after.timer, documents: [...seen.documents], news });
  }

  // Never rejects and never overlaps. Requests during a pass share one more, of the largest kind.
  function run(kind) {
    if (running) {
      if (!next) { next = { kind }; next.promise = new Promise((go) => { next.go = go; }); }
      next.kind = larger(next.kind, kind);
      return next.promise;
    }
    running = pass(kind).catch((e) => { needFull = true; status = { state: 'error', message: String(e?.message ?? e), at: now() }; }).finally(() => {
      running = null;
      if (!next) return;
      const waiting = next;
      next = null;
      void run(waiting.kind).then(waiting.go);
    });
    return running;
  }

  const syncNow = () => run('full');

  // Call it after every action here, and when the sync settings were saved.
  function changed() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => void run('ask'), AFTER_SAVE_MS);
    saveTimer.unref?.();
  }

  // Another host says that something happened, or a page came back. Resolves to whether a
  // pass ran; over the hourly limit it does not, since asking by the clock covers it.
  function checkNow() {
    if (lookWaits) return lookWaits;
    const at = now();
    looks = looks.filter((t) => t <= at && t > at - HOUR_MS);
    if (looks.length >= LOOKS_PER_HOUR) return Promise.resolve(false);
    looks.push(at);
    const since = at - lastPass;
    const wait = looks.length > 1 && since >= 0 && since < LOOK_GAP_MS ? LOOK_GAP_MS - since : 0;
    lookWaits = new Promise((done) => { setTimeout(done, wait); }).then(() => { lookWaits = null; return run('look'); }).then(() => true);
    return lookWaits;
  }

  function tick() {
    const at = now();
    const step = at - lastTick;
    lastTick = at;
    if (step < 0 || step > TICK_MS + WAKE_MS) return void syncNow();
    const every = status.state === 'old-service' ? OLD_SERVICE_MS : inUse ? ASK_IN_USE_MS : ASK_AT_REST_MS;
    if (at - lastPass < every - TOLERANCE_MS) return;
    void run(at - lastFull >= FULL_MS ? 'full' : 'ask');
  }

  function start() {
    lastPass = lastTick = now();
    setTimeout(() => void syncNow(), START_MS).unref();
    setInterval(tick, TICK_MS).unref();
  }

  return { start, changed, checkNow, syncNow, tick, status: () => status };
}
