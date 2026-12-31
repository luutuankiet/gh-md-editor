// Data for the Map: loads every source, builds the learning graph once all of
// them have settled, and saves what the owner changed (pins, settings,
// corrections). It lives here and not in the tab, so switching tabs keeps it.
//
// The graph is derived from the loaded data and the corrections. Pins, folds
// and the selection are ids beside it, so a rebuild never touches them.

import { untrack } from 'svelte';
import { currentLoad, fleet, home, joinHome, loadFleet, loadHome } from './exercises-home.svelte';
import type { NodeState } from './roadmap-fill';
import { buildLearningGraph, stateOfRow, type EdgeKind, type GraphExercise, type Guesses, type LearningGraphInput } from './learning-graph';
import type { MapOverrides, MapSettings, MapState, Pin } from './map-types';
import type { Roadmap } from './roadmap';

type Removal = { from: string; to: string; kind?: string };
// What `PATCH /api/map/state` takes: single entries, never the whole state, so
// two open windows do not wipe each other's work. null takes an entry away.
export type MapChange = {
  pins?: Record<string, Pin | null>;
  settings?: Partial<Record<keyof MapSettings, MapSettings[keyof MapSettings] | null>>;
  main?: Record<string, string | null>;
  remove?: (Removal & { on: boolean })[];
};
export type MapSource = 'home' | 'hosts' | 'roadmaps' | 'guesses' | 'state';
// `kept`: rows from an earlier load stand in for what could not be loaded now.
export type MapMissing = { source: MapSource; what: string; why: string; kept: boolean };
export type MapSaveError = { message: string; retrying: boolean };
export type MapResult = { ok: true } | { ok: false; why: string };

type UndoStep = { label: string; change: MapChange; stillMine: (o: MapOverrides) => boolean };
type Loaded = { problems: MapMissing[]; commit: () => void };

const SAVE_AFTER = 400;
const RETRY_AFTER = [1000, 2000, 5000, 15000, 30000];
const LOAD_LIMIT = 15000;
const ONE_ROADMAP_LIMIT = 12000;   // under LOAD_LIMIT, so one silent roadmap does not hide the others
const SAVE_LIMIT = 10000;
const KEEPALIVE_BYTES = 60000;   // browsers refuse a keepalive body over 64 KiB
const SOURCE_NAME: Record<MapSource, string> = {
  home: 'Exercises on this host', hosts: 'Exercises on other hosts', roadmaps: 'Roadmaps', guesses: 'Guessed links', state: 'Pins, settings and corrections',
};
const REFUSED = {
  'unknown id': 'One of the two is not on the Map any more.',
  'does not fit': 'An item can only go under something of a higher level.',
  'makes a loop': 'That would put the item below itself.',
  'no such link': 'There is no such link.',
};

class HttpFailure extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new HttpFailure(res.status, data?.error ?? `HTTP ${res.status}`);
  if (data === null) throw new Error('The answer was not readable.');
  return data as T;
}
// Browsers word "no connection" each in their own way; the reader gets one sentence.
const plain = (why: string) => (/^(Failed to fetch|NetworkError|Load failed)/.test(why) ? 'This server could not be reached.' : why);
const messageOf = (e: unknown) => plain(String((e as Error)?.message ?? e));

// ---------- the saved state and changes to it

function asState(s: Partial<MapState> | null | undefined): MapState {
  return {
    version: 1, pins: s?.pins ?? {}, settings: s?.settings ?? {},
    overrides: { version: 1, remove: s?.overrides?.remove ?? [], main: s?.overrides?.main ?? {} },
  };
}
const removalKey = (r: Removal) => JSON.stringify([r.from, r.kind ?? null, r.to]);
const isEmpty = (c: MapChange) => !Object.keys(c.pins ?? {}).length && !Object.keys(c.settings ?? {}).length && !Object.keys(c.main ?? {}).length && !c.remove?.length;

function mergeChanges(older: MapChange, newer: MapChange): MapChange {
  const remove = new Map([...(older.remove ?? []), ...(newer.remove ?? [])].map((r) => [removalKey(r), r]));
  return {
    pins: { ...older.pins, ...newer.pins }, settings: { ...older.settings, ...newer.settings },
    main: { ...older.main, ...newer.main }, remove: [...remove.values()],
  };
}
function applyKeys<V>(to: Record<string, V>, change: Record<string, V | null> | undefined): Record<string, V> {
  if (!change) return to;
  return Object.fromEntries(Object.entries({ ...to, ...change }).filter(([, v]) => v !== null)) as Record<string, V>;
}
function applyChange(s: MapState, c: MapChange): MapState {
  const remove = new Map(s.overrides.remove.map((r) => [removalKey(r), r]));
  for (const { on, ...r } of c.remove ?? []) {
    if (on) remove.set(removalKey(r), r); else remove.delete(removalKey(r));
  }
  return {
    version: 1,
    pins: applyKeys(s.pins, c.pins),
    settings: applyKeys(s.settings as Record<string, unknown>, c.settings) as Partial<MapSettings>,
    overrides: { version: 1, remove: [...remove.values()], main: applyKeys(s.overrides.main, c.main) },
  };
}
const samePin = (a: Pin | undefined, b: Pin | undefined) => a?.parent === b?.parent && a?.dx === b?.dx && a?.dy === b?.dy;

// Only what the graph reads, so a new chat or a second look at a file does not rebuild it.
function graphRow(e: GraphExercise): GraphExercise {
  const { topic, name, byHand, path, dir, clientPath, topicPath, host, id, missing, localDeleted, summary, lesson } = e;
  return $state.snapshot({ topic, name, state: stateOfRow(e), byHand, path, dir, clientPath, topicPath, host, id, missing, localDeleted, summary, lesson }) as GraphExercise;
}
const asOverrides = (o: MapOverrides) => o as LearningGraphInput['overrides'];

class MapStore {
  // ---------- what the screen draws
  loading = $state(false);
  loaded = $state(false);
  waiting = $state.raw<MapSource[]>([]);   // sources that have not settled yet
  opened = $state.raw<string[]>([]);
  closed = $state.raw<string[]>([]);
  pages = $state.raw<Record<string, number>>({});   // long branches: how many times "show more" was asked
  revealed = $state.raw<string[]>([]);              // drawn even when a long branch would hold them back
  selected = $state<string | null>(null);
  saveError = $state.raw<MapSaveError | null>(null);

  #inputs = $state.raw<LearningGraphInput | null>(null);
  #server = $state.raw<MapState>(asState(null));
  #sending = $state.raw<MapChange>({});
  #unsent = $state.raw<MapChange>({});
  #state = $derived(applyChange(applyChange(this.#server, this.#sending), this.#unsent));
  // As text, so a moved pin or slider does not count as a changed correction.
  #overrides = $derived(JSON.stringify(this.#state.overrides));

  graph = $derived(this.#inputs && buildLearningGraph({ ...this.#inputs, overrides: asOverrides(JSON.parse(this.#overrides)) }));
  pins = $derived(this.#state.pins);
  settings = $derived(this.#state.settings);   // only what was changed; the screen adds the defaults
  overrides = $derived(this.#state.overrides);
  unsaved = $derived(!isEmpty(this.#sending) || !isEmpty(this.#unsent));

  #problems = $state.raw<Partial<Record<MapSource, MapMissing[]>>>({});
  #late = $state.raw<Partial<Record<MapSource, MapMissing[]>>>({});
  missing = $derived((Object.keys(SOURCE_NAME) as MapSource[]).flatMap((s) => this.#late[s] ?? this.#problems[s] ?? []));

  #undo = $state.raw<UndoStep[]>([]);
  lastCorrection = $derived(this.#undo.at(-1)?.label ?? null);
  corrections = $derived(this.#undo.length);   // how many can be undone here

  // ---------- loading

  #folder = '';
  #seq = 0;
  #inputsKey = '';
  #hostRows: GraphExercise[] = [];
  #roadmaps = new Map<string, Roadmap>();
  #progress = new Map<string, Record<string, NodeState>>();   // by roadmap: the state of each item
  #guesses: Guesses | null = null;
  #stateKnown = false;
  #answers = 0;      // saves the server has answered
  #watching = false;

  // For the screen: `$effect(() => map.open(folder))`. Loads, and loads again
  // whenever the window comes back into view, until the returned function runs.
  open(folder: string): () => void {
    const onVisible = () => { if (document.visibilityState === 'visible') void this.refresh(folder); };
    document.addEventListener('visibilitychange', onVisible);
    untrack(() => void this.refresh(folder));
    return () => document.removeEventListener('visibilitychange', onVisible);
  }

  // `keepLists`: exercises and hosts that are already loaded are used as they are, because
  // loading them again can reorder the rows of the list the reader is on.
  async refresh(folder: string = this.#folder, keepLists = false): Promise<void> {
    const haveHome = keepLists && home.loaded && !home.loading && !home.error;
    const haveHosts = keepLists && fleet.loaded && !fleet.failed;
    const mine = ++this.#seq;
    this.#folder = folder;
    this.#watch();
    this.loading = true;
    this.waiting = Object.keys(SOURCE_NAME) as MapSource[];
    await Promise.all([
      this.#load(mine, ['home'], async () => { if (!haveHome) await (this.loaded ? loadHome : joinHome)(folder); return this.#readHome(); }),
      this.#load(mine, ['hosts'], async () => { if (!haveHosts) await loadFleet(); return this.#readHosts(); }),
      this.#load(mine, ['roadmaps'], () => this.#loadRoadmaps()),
      this.#load(mine, ['guesses', 'state'], () => this.#loadMap()),
    ]);
    if (mine !== this.#seq) return;
    this.#accept();
    this.loading = false;
    this.loaded = true;
    if (this.saveError && !isEmpty(this.#unsent)) void this.#save();
  }

  // Runs one source. It settles at the latest after LOAD_LIMIT; an answer that
  // comes after that is still used.
  async #load(mine: number, sources: MapSource[], run: () => Promise<Loaded>): Promise<void> {
    let late = false;
    const work = run().catch((e): Loaded => ({
      problems: sources.map((s) => this.#problem(s, messageOf(e))), commit: () => {},
    })).then(({ problems, commit }) => {
      if (mine !== this.#seq) return;
      commit();
      this.#report(sources, problems);
      this.#late = { ...this.#late, ...Object.fromEntries(sources.map((s) => [s, undefined])) };
      if (late && this.loaded && !this.loading) this.#accept();
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>((done) => {
      timer = setTimeout(() => {
        late = true;
        if (mine === this.#seq) this.#late = { ...this.#late, ...Object.fromEntries(sources.map((s) => [s, [this.#problem(s, `No answer after ${LOAD_LIMIT / 1000} seconds.`)]])) };
        done();
      }, LOAD_LIMIT);
    });
    await Promise.race([work, limit]);
    clearTimeout(timer);
    if (mine === this.#seq) this.waiting = this.waiting.filter((s) => !sources.includes(s));
  }
  waitingFor = $derived(this.waiting.map((s) => SOURCE_NAME[s]).join(', '));

  #problem(source: MapSource, why: string, what = SOURCE_NAME[source]): MapMissing {
    const kept = { home: home.items.length > 0, hosts: this.#hostRows.length > 0, roadmaps: this.#roadmaps.size > 0, guesses: this.#guesses !== null, state: this.#stateKnown }[source];
    return { source, what, why, kept };
  }
  #report(sources: MapSource[], problems: MapMissing[]) {
    this.#problems = { ...this.#problems, ...Object.fromEntries(sources.map((s) => [s, problems.filter((p) => p.source === s)])) };
  }

  #readHome(): Loaded {
    return { problems: home.error ? [this.#problem('home', plain(home.error))] : [], commit: () => {} };
  }

  // A sync service that is down still answers with an empty list, plus an
  // error. loadFleet() turns a failed request into `enabled: false`, which is
  // also what "sync is off" looks like; the settings tell them apart.
  #readHosts(): Loaded {
    const off = !fleet.enabled && fleet.settings !== null && !fleet.settings.enabled;
    const why = off ? null : !fleet.enabled ? 'This server did not answer the request for other hosts.' : fleet.error;
    const rows = off ? [] : fleet.enabled ? fleet.exercises.map(graphRow) : [];
    const keep = why !== null && !rows.length;
    const names = [...new Set((keep ? this.#hostRows : rows).map((r) => r.host).filter(Boolean))].sort();
    const what = names.length ? `${SOURCE_NAME.hosts} (${names.join(', ')})` : SOURCE_NAME.hosts;
    return {
      problems: why === null ? [] : [this.#problem('hosts', why, what)],
      commit: () => { if (!keep) this.#hostRows = rows; },
    };
  }

  async #loadRoadmaps(): Promise<Loaded> {
    const load = currentLoad();
    const { roadmaps: list } = await call<{ roadmaps: { id: string; title: string }[] }>('/api/roadmaps');
    const next = new Map<string, Roadmap>();
    const problems: MapMissing[] = [];
    await Promise.all(list.map(async ({ id, title }) => {
      try {
        const got = await call<{ roadmap: Roadmap; nodes?: { id: string; state: NodeState }[] }>(`/api/roadmaps/${encodeURIComponent(id)}?load=${load}`, { signal: AbortSignal.timeout(ONE_ROADMAP_LIMIT) });
        next.set(id, got.roadmap);
        this.#progress.set(id, Object.fromEntries((got.nodes ?? []).map((n) => [n.id, n.state])));
      } catch (e) {
        const silent = (e as Error)?.name === 'TimeoutError';
        const old = this.#roadmaps.get(id);
        if (old) next.set(id, old);
        problems.push({ ...this.#problem('roadmaps', silent ? `No answer after ${ONE_ROADMAP_LIMIT / 1000} seconds.` : messageOf(e), `Roadmap "${title}"`), kept: !!old });
      }
    }));
    // In the list's order, not in the order the answers came.
    return { problems, commit: () => { this.#roadmaps = new Map(list.flatMap(({ id }) => (next.has(id) ? [[id, next.get(id)!]] : []))); } };
  }

  async #loadMap(): Promise<Loaded> {
    const answersBefore = this.#answers;
    const body = await call<{ guesses: Guesses | null; guessesProblem?: string | null; state: MapState | null; stateProblem?: string | null }>('/api/map');
    const problems: MapMissing[] = [];
    if (body.guessesProblem) problems.push(this.#problem('guesses', body.guessesProblem));
    if (body.stateProblem) problems.push(this.#problem('state', body.stateProblem));
    return {
      problems,
      commit: () => {
        if (!body.guessesProblem) this.#guesses = body.guesses ?? null;
        // A save answered in the meantime is newer than this answer.
        if (!body.stateProblem && answersBefore === this.#answers) { this.#server = asState(body.state); this.#stateKnown = true; }
      },
    };
  }

  // Takes the loaded data as the graph's input; the same data changes nothing.
  #accept() {
    const exercises = [...home.items.map(graphRow), ...this.#hostRows];
    const inputs: LearningGraphInput = {
      exercises, roadmaps: [...this.#roadmaps.values()], progress: Object.assign({}, ...[...this.#roadmaps.keys()].map((id) => this.#progress.get(id))), topicMeta: $state.snapshot(home.topicMeta) as LearningGraphInput['topicMeta'], guesses: this.#guesses,
    };
    const key = JSON.stringify(inputs);
    if (key === this.#inputsKey) return;
    this.#inputsKey = key;
    this.#inputs = inputs;
  }

  // The home tab loads the same rows; follow it without a request of our own.
  #watch() {
    if (this.#watching) return;
    this.#watching = true;
    $effect.root(() => {
      $effect(() => {
        // Copying every row is slow with many exercises; refresh() reads them itself.
        if (!this.loaded || this.loading) return;
        home.items.forEach(graphRow);
        $state.snapshot(home.topicMeta);
        const read = [this.#readHome(), this.#readHosts()];
        untrack(() => {
          for (const { commit } of read) commit();
          this.#report(['home', 'hosts'], read.flatMap((r) => r.problems));
          this.#accept();
        });
      });
    });
    // Another program or host changed the Map files.
    window.addEventListener('gmd:map', () => {
      if (!this.loaded || this.loading) return;
      const mine = this.#seq;
      void this.#load(mine, ['guesses', 'state'], () => this.#loadMap()).then(() => { if (mine === this.#seq) this.#accept(); });
    });
    window.addEventListener('online', () => { if (this.saveError?.retrying) void this.#save(); });
    window.addEventListener('pagehide', () => void this.#save(true));
    // Changes that could not be saved: let the browser ask before they are lost.
    window.addEventListener('beforeunload', (e) => { if (this.saveError && this.unsaved) e.preventDefault(); });
  }

  // ---------- saving

  #timer: ReturnType<typeof setTimeout> | undefined;
  #request: AbortController | null = null;
  #tries = 0;

  #change(change: MapChange) {
    if (isEmpty(change)) return;
    this.#unsent = mergeChanges(this.#unsent, change);
    this.#saveIn(SAVE_AFTER);
  }
  #saveIn(ms: number) {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.#save(), ms);
  }

  // One request at a time, so an older value never lands after a newer one.
  // When the page is going away the open request is dropped and sent again with
  // the rest, in a request that outlives the page.
  async #save(leaving = false): Promise<void> {
    if (this.#request && !leaving) return;
    clearTimeout(this.#timer);
    this.#request?.abort();
    this.#request = null;
    const change = mergeChanges(this.#sending, this.#unsent);
    if (isEmpty(change)) return;
    this.#sending = change;
    this.#unsent = {};
    const request = (this.#request = new AbortController());
    const limit = setTimeout(() => request.abort(new Error(`No answer after ${SAVE_LIMIT / 1000} seconds.`)), SAVE_LIMIT);
    const body = JSON.stringify(change);
    try {
      const answer = await call<{ state: MapState }>('/api/map/state', {
        method: 'PATCH', headers: { 'content-type': 'application/json' }, body, signal: request.signal,
        keepalive: leaving && new TextEncoder().encode(body).length < KEEPALIVE_BYTES,
      });
      if (this.#request !== request) return;
      this.#server = asState(answer.state);
      this.#stateKnown = true;
      this.#answers += 1;
      this.#sending = {};
      this.#request = null;
      this.#tries = 0;
      this.saveError = null;
      if (!isEmpty(this.#unsent)) this.#saveIn(SAVE_AFTER);
    } catch (e) {
      if (this.#request !== request) return;
      this.#unsent = mergeChanges(change, this.#unsent);
      this.#sending = {};
      this.#request = null;
      // The server refused it (a broken file, a bad value): asking again by
      // itself would not help. Everything else passes, so it is tried again.
      const status = e instanceof HttpFailure ? e.status : 0;
      const retrying = status < 400 || status >= 500 || status === 408 || status === 429;
      this.saveError = { message: messageOf(e), retrying };
      if (retrying) this.#saveIn(RETRY_AFTER[Math.min(this.#tries++, RETRY_AFTER.length - 1)]);
    } finally {
      clearTimeout(limit);
    }
  }

  // The "Try again" and "Discard" buttons beside `saveError`.
  retrySave(): Promise<void> { return this.#save(); }
  // A try may be on its way: it is dropped too. The server may already have
  // taken it, so what is really saved is read again.
  discardUnsaved() {
    const open = this.#request;
    this.#request = null;
    open?.abort();
    clearTimeout(this.#timer);
    this.#sending = {};
    this.#unsent = {};
    this.#tries = 0;
    this.saveError = null;
    if (open) void this.refresh();
  }

  // ---------- actions

  select(id: string | null) { this.selected = id; }
  setFold(id: string, open: boolean) {
    this.opened = [...this.opened.filter((o) => o !== id), ...(open ? [id] : [])];
    this.closed = [...this.closed.filter((o) => o !== id), ...(open ? [] : [id])];
  }

  showMore(id: string) { this.pages = { ...this.pages, [id]: (this.pages[id] ?? 0) + 1 }; }
  reveal(id: string) { if (!this.revealed.includes(id)) this.revealed = [...this.revealed, id]; }

  setPin(id: string, pin: Pin) { if (!samePin(this.pins[id], pin)) this.#change({ pins: { [id]: { ...pin } } }); }
  clearPin(id: string) { if (this.pins[id]) this.#change({ pins: { [id]: null } }); }
  unpinAll() { this.setPins({}); }
  // Takes the full set, as the canvas reports it, and saves only the differences.
  setPins(all: Record<string, Pin>) {
    const pins: Record<string, Pin | null> = {};
    for (const [id, pin] of Object.entries(all)) if (!samePin(this.pins[id], pin)) pins[id] = { ...pin };
    for (const id of Object.keys(this.pins)) if (!all[id]) pins[id] = null;
    this.#change({ pins });
  }

  changeSettings(some: Partial<MapSettings>) {
    const now = this.settings as Record<string, unknown>;
    this.#change({ settings: Object.fromEntries(Object.entries(some).filter(([k, v]) => v !== undefined && now[k] !== v)) });
  }
  // Settings back to the defaults, and the pins too when asked. Corrections stay.
  restore({ pins = false }: { pins?: boolean } = {}) {
    this.#change({
      settings: Object.fromEntries(Object.keys(this.settings).map((k) => [k, null])),
      pins: pins ? Object.fromEntries(Object.keys(this.pins).map((id) => [id, null])) : {},
    });
  }

  // The parent a guess already gave is a choice too: the link becomes the owner's own.
  setMainParent(item: string, parent: string): MapResult {
    const graph = this.graph;
    const id = graph?.resolve(item), to = graph?.resolve(parent);
    if (!graph || !id || !to) return { ok: false, why: REFUSED['unknown id'] };
    const before = this.overrides.main[id] ?? null;
    if (before === to) return { ok: true };
    // Tried first, so a place the graph refuses is never saved.
    const main = { ...this.overrides.main, [id]: to };
    const trial = buildLearningGraph({ ...this.#inputs!, overrides: asOverrides({ ...this.overrides, main }) });
    const refused = trial.report.ignored.find((i) => i.what === 'override' && i.from === id && i.to === to);
    if (refused) return { ok: false, why: REFUSED[refused.why] };
    const was = graph.links(id).find((e) => e.from === id && e.main);
    const stays = was?.to === to;
    // A move answers the guess it moves away from, so that guess goes too, and Undo brings back both.
    const answered = was && !stays && was.by === 'suggested' ? { from: was.from, to: was.to, kind: was.kind as EdgeKind } : null;
    this.#correct({
      label: stays ? `Kept "${graph.node(id)!.title}" under "${graph.node(to)!.title}"` : `Moved "${graph.node(id)!.title}" to "${graph.node(to)!.title}"`,
      change: { main: { [id]: before }, ...(answered && { remove: [{ ...answered, on: false }] }) }, stillMine: (o) => o.main[id] === to,
    }, { main: { [id]: to }, ...(answered && { remove: [{ ...answered, on: true }] }) });
    return { ok: true };
  }

  // Takes the id of a guessed edge; a link the owner wrote is not removed here.
  removeGuess(edgeId: string): MapResult {
    const graph = this.graph, edge = graph?.edge(edgeId);
    if (!graph || !edge) return { ok: false, why: REFUSED['no such link'] };
    if (edge.by !== 'suggested') return { ok: false, why: 'This link is not a guess.' };
    const link = { from: edge.from, to: edge.to, kind: edge.kind as EdgeKind };
    const key = removalKey(link);
    this.#correct({
      label: `Removed the guess from "${graph.node(edge.from)?.title}" to "${graph.node(edge.to)?.title}"`,
      change: { remove: [{ ...link, on: false }] }, stillMine: (o) => o.remove.some((r) => removalKey(r) === key),
    }, { remove: [{ ...link, on: true }] });
    return { ok: true };
  }

  #correct(undo: UndoStep, change: MapChange) {
    this.#undo = [...this.#undo, undo];
    this.#change(change);
  }
  // Takes back the last correction made in this window since it was loaded.
  undoCorrection(): MapResult {
    const step = this.#undo.at(-1);
    if (!step) return { ok: false, why: 'There is no correction to undo.' };
    this.#undo = this.#undo.slice(0, -1);
    if (!step.stillMine(this.overrides)) return { ok: false, why: 'Another window has changed this since.' };
    this.#change(step.change);
    return { ok: true };
  }
}

export const map = new MapStore();
