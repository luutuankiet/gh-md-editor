// The pomodoro timer of this server: its routes, the moment a timer ends, and the messages to
// open pages. The rules and files are in pomodoro.mjs and pomodoro-store.mjs.
//
//   GET  /api/pomodoro                    the state, see `view`
//   POST /api/pomodoro/action             {id, do, ...} as in `decide` → the state, `changed`, `key`
//   GET  /api/pomodoro/hours?month=2026-12 → {rows, days}: one row per item with recorded time, and the ms of each day
//   GET  /api/pomodoro/hours?kind=&id=    → {item}, or {item: null}
//   POST /api/pomodoro/check              a page came back: ask the service soon
//   POST /api/pomodoro/look               another host calls; index.mjs lets it in without sign-in
//
// Pages get {t: 'pomodoro', ...state, documents, news, by} when something changed.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Refused, canon } from './pomodoro.mjs';
import { createPomodoroStore } from './pomodoro-store.mjs';
import { createPomodoroSync } from './pomodoro-sync.mjs';
import { createTotals } from './pomodoro-totals.mjs';

const ACTIONS = ['start', 'pause', 'continue', 'length', 'end', 'delete'];
const OBJECT_KINDS = [null, 'exercise']; // the others have no way to be chosen yet
const NAP_MS = 5000; // a timeout stands still while the machine sleeps, so wake up often
const OTHER_SERVER_MS = 2000;
const FRESH_MS = 30_000;

export function createPomodoroServer({ configHome, settings, offReason, sendJson, readBody, service, broadcastEvent, pages, hostNudge }) {
  const startedAt = Date.now();
  const totals = createTotals();
  let host = 'host'; // set from the sync settings before every use
  let finishTimer = null;
  let lastSent = null;
  let lastFinish = null;
  let folderSign = null;
  let queue = Promise.resolve();

  const store = createPomodoroStore({ configHome, host: () => host });
  const sync = createPomodoroSync({
    store, settings: async () => { const conf = await settings(); await learnHost(); return conf; },
    service, host: () => host,
    onChange: ({ documents, news }) => void publish({ documents, news }),
    onSent: () => void hostNudge.nudge(),
    onHosts: (names) => void hostNudge.meet(names),
  });

  async function learnHost() { host = (await service.config()).host || host; }
  const isOn = async () => (await settings())['exercises.enabled'] === true;

  // `now` and all times are in corrected time: this host's clock plus `offset`.
  const view = ({ now, offset, timer, unsent, problems }) => ({
    now, offset, host, timer, unsent, problems, sync: { state: sync.status().state, message: sync.status().message },
  });

  // What pages must hear about. Values that only follow the clock are left out.
  function factsOf({ timer, unsent, problems, sync: { state, message }, host: name }) {
    const { left, ran, canShorten, canLengthen, ...still } = timer ?? {};
    return canon([still, unsent, problems, state, message, name]);
  }

  // ---------- the end of a timer

  function arm({ timer, offset }) {
    clearTimeout(finishTimer);
    finishTimer = null;
    if (timer?.nextChange == null) return;
    const due = timer.nextChange - (offset ?? 0);
    const wait = () => {
      const left = due - Date.now();
      finishTimer = left <= 0 ? null : setTimeout(wait, Math.min(left + 1, NAP_MS));
      finishTimer?.unref();
      // The files decide: it may have been paused, made longer or ended since.
      if (left <= 0) void publish().then(() => store.fileClosed()).catch(() => {});
    };
    finishTimer = setTimeout(wait, Math.min(Math.max(due - Date.now(), 0) + 1, NAP_MS));
    finishTimer.unref();
  }

  // The finish of a timer, once per end, unless it happened before this server ran.
  function finishOf({ timer, now, offset }) {
    if (timer?.how !== 'finished' || timer.kind !== 'focus' || timer.end - (offset ?? 0) < startedAt) return null;
    const age = now - timer.end;
    return { what: 'finish', key: timer.key, at: timer.end, host: timer.host, age, fresh: age < FRESH_MS };
  }

  // ---------- telling pages

  // One at a time, so that pages never get an older state after a newer one.
  function publish({ documents = [], news = null, by = null } = {}) {
    const work = queue.then(async () => {
      const got = await store.read();
      arm(got);
      const finish = news?.what === 'finish' ? news : news === null ? finishOf(got) : null;
      const mark = finish && `${finish.key} ${finish.at}`;
      const tell = finish === null ? news : mark === lastFinish ? null : finish;
      if (finish) lastFinish = mark;
      const state = view(got);
      const facts = factsOf(state);
      if (facts === lastSent && documents.length === 0 && tell === null) return;
      lastSent = facts;
      broadcastEvent({ t: 'pomodoro', ...state, documents, news: tell, by });
    });
    queue = work.catch(() => {});
    return work;
  }

  // Two servers of one machine share the files. Every save touches the folder, so one look at
  // its time is enough to notice the other server.
  async function lookAtFolder() {
    if (pages() === 0 && finishTimer === null) return;
    const sign = await fs.stat(path.join(configHome(), 'map')).then((st) => st.mtimeMs, () => null);
    if (sign === folderSign) return;
    folderSign = sign;
    if (await isOn()) await publish();
  }

  // ---------- routes

  async function readAction(req) {
    if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) throw new Refused(415, 'content-type must be application/json');
    let body;
    try { body = JSON.parse(String(await readBody(req))); } catch { throw new Refused(400, 'invalid JSON body'); }
    const { id, ...action } = body ?? {};
    if (!ACTIONS.includes(action.do)) throw new Refused(400, 'unknown timer action');
    if (action.do === 'start' && !OBJECT_KINDS.includes(action.object?.kind ?? null)) throw new Refused(400, 'a timer runs on an exercise or on nothing');
    return { id, action };
  }

  async function act(req) {
    const { id, action } = await readAction(req);
    await learnHost();
    const { changed, key, ...got } = await store.act(action, { id });
    if (changed) {
      sync.changed();
      const started = action.do === 'start' && got.timer?.key === key;
      const news = started ? { what: 'start', key, at: got.timer.start, host, age: 0, fresh: true } : null;
      await publish({ news, by: id ?? null });
    }
    return { ...view(got), changed, key };
  }

  async function state() {
    await learnHost();
    const got = await store.read();
    arm(got);
    return view(got);
  }

  async function hours(query) {
    totals.update((await store.read()).blocks);
    if (!query.has('kind')) return { rows: totals.rows(query.get('month') ?? ''), days: Object.fromEntries(totals.total().days) };
    const kind = query.get('kind') || null;
    const found = totals.item(kind, kind === null ? null : query.get('id'));
    return { item: found && { ...found, days: Object.fromEntries(found.days), months: Object.fromEntries(found.months) } };
  }

  // → true when the request was one of the routes above.
  async function route(req, res, url) {
    const handler = {
      'GET /api/pomodoro': state,
      'POST /api/pomodoro/action': () => act(req),
      'GET /api/pomodoro/hours': () => hours(url.searchParams),
      'POST /api/pomodoro/check': async () => { void sync.checkNow(); return { ok: true }; },
    }[`${req.method} ${url.pathname}`];
    if (!handler) return false;
    try {
      const conf = await settings();
      if (!conf['exercises.enabled']) throw new Refused(403, offReason(conf, 'exercises.enabled'));
      sendJson(res, 200, await handler());
    } catch (e) {
      sendJson(res, Number.isInteger(e?.code) ? e.code : 500, { error: String(e?.message ?? e) });
    }
    return true;
  }

  // Anyone may call this, so it reads nothing from the caller and always answers the same.
  // It never makes this server call other hosts: only events made here do.
  function look(res) {
    res.writeHead(204, { connection: 'close' });
    res.end();
    void sync.checkNow();
  }

  function start() {
    sync.start(); // its first pass, some seconds later, is the first read; it also arms the end
    setInterval(() => void lookAtFolder().catch(() => {}), OTHER_SERVER_MS).unref();
  }

  return { route, look, start, changed: sync.changed, pageConnected: () => void sync.checkNow() };
}
