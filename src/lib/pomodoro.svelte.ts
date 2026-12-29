// The pomodoro timer as this page sees it: one state for every place that shows it. The server
// decides; this file keeps its last answer, a clock corrected to it, and what only this page
// knows (what is put away, which pop-up is open). When to show itself: timer-ping.ts.
import { STEP_MS, LONGEST_MS, type TimerPlace, type TimerView } from '../components/server/learn/timer-view';
import { fleet, home, loadFleet, loadHome, remoteUrl, titleOf } from './exercises-home.svelte';
import { exerciseNodeId } from './learning-graph';
import { exerciseHref } from './exercise-link';
import { offerFor } from './stand-in.svelte';
import { itemHash } from './learn-link';
import { toClipboard } from './clipboard';
import { error, info } from './toasts.svelte';
import { doneTitle, leftTitle, nudgeFor, readerActed, readerTyping, showFor, takesText, FRESH_MS, NUDGE_LATE_MS, SHOW_MS, type TimerNews } from './timer-ping';

type Item = { kind: string | null; id: string | null; name: string | null };
type ServerTimer = {
  key: string; kind: string; state: 'running' | 'paused' | 'ended'; how: string | null; host: string | null;
  object: Item; start: number; end: number | null; pausedAt: number | null; endsAt: number | null;
  planned: number; left: number; logged: number;
};
type ServerState = {
  now: number; offset: number | null; host: string | null; timer: ServerTimer | null;
  unsent: number | boolean; sync: { state: string; message: string | null };
};
type Message = ServerState & { documents: string[]; news: TimerNews | null; by: string | null };

const NUDGED = 'gmd.timer.nudged', CLOSED = 'gmd.timer.closed', LENGTH = 'gmd.timer.length', POPUP = 'gmd.timer.popup', NOTIFY = 'gmd.timer.notify', OFFERED = 'gmd.timer.offered';
const read = (s: () => Storage, k: string) => { try { return s().getItem(k); } catch { return null; } };
const write = (s: () => Storage, k: string, v: string) => { try { s().setItem(k, v); } catch { /* storage is off */ } };
const tab = () => sessionStorage, kept = () => localStorage;

// Plain http has no crypto.randomUUID.
const newId = () => [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, '0')).join('');

const sameAs = (id: string) => (e: { topic: string; name: string }) => exerciseNodeId(e.topic, e.name) === id;

class Pomodoro {
  loaded = $state(false);
  now = $state(Date.now());                    // the server's corrected time
  popUp = $state(false);                       // the brief box is open
  wide = $state(false);                        // the compact form is wide
  nudge = $state<string | null>(null);         // the finish to play now: mount FinishNudge
  /** `Done: <name>` until the reader acts in this tab: whoever sets document.title puts this first. */
  title = $state<string | null>(null);
  /** `24 min` or `Paused 24 min` while a timer counts: goes before the tab's own title. */
  titleLeft = $derived.by(() => {
    const t = this.current;
    if (t?.state === 'running') return leftTitle('running', (t.endsAt ?? this.now) - this.now);
    return t?.state === 'paused' ? leftTitle('paused', t.left) : null;
  });
  hoursChanged = $state(0);                    // goes up when recorded time may have changed
  planned = $state(25 * 60_000);
  switches = $state({ popUp: true, notify: false, notifyOff: null as string | null });
  #answered = $state(true);                    // the notification offer had its answer
  /** Offer system notifications: once, while a timer runs, and only where they can work. */
  offer = $derived.by(() => !this.#answered && !this.switches.notify && !this.switches.notifyOff && this.current?.state === 'running');
  /** The exercise open in this page, or null. The id is the Map's: `ex:<folder>/<name>`. */
  open = $state<{ id: string; name: string } | null>(null);
  /** Set by the placer: what else is on screen, and the colour of an exercise's domain. */
  page: () => { overlayOpen: boolean } = () => ({ overlayOpen: false });
  colorOf: (exerciseId: string) => string | null = () => null;
  /** The folder this page shows, for the first look at the exercises of this host. */
  folder: () => string = () => '';

  #state = $state.raw<ServerState | null>(null);
  #connected = $state(true);
  #closed = $state<string | null>(null);
  #endedHere = $state<string | null>(null);
  #skew = 0;
  #newest = 0;
  #mine = new Set<string>();
  #sawRun = new Set<string>();
  #waiting: TimerNews | null = null;
  #tick: ReturnType<typeof setInterval> | undefined;
  #wideEnd: ReturnType<typeof setTimeout> | undefined;
  #doneEnd: ReturnType<typeof setTimeout> | undefined;
  #endCheck: ReturnType<typeof setTimeout> | undefined;
  #starting = false;
  #askedFleetFor: string | null = null;
  #stop: (() => void) | null = null;

  /** The timer to show: an ended one only while its Done stays. */
  current = $derived.by(() => {
    const t = this.#state?.timer ?? null;
    if (!t || t.kind !== 'focus') return null;
    if (t.state !== 'ended') return t;
    const shown = (t.how === 'finished' || t.key === this.#endedHere) && t.key !== this.#closed;
    return shown && this.now - (t.end ?? 0) <= NUDGE_LATE_MS ? t : null;
  });
  counting = $derived(this.current?.state === 'running' || this.current?.state === 'paused');
  suggested = $derived.by((): Item => {
    if (this.open) return { kind: 'exercise', id: this.open.id, name: this.open.name };
    return this.#state?.timer?.object ?? { kind: null, id: null, name: null };
  });
  view = $derived.by((): TimerView => {
    const t = this.current, s = this.#state;
    const item = t ? t.object : this.suggested;
    const away = !!t && t.host !== (s?.host ?? null);
    return {
      state: !t ? 'ready' : t.state === 'ended' ? 'finished' : t.state,
      item: item.id === null ? null : {
        icon: 'exercise', name: this.nameOf(item), color: this.colorOf(item.id), place: this.#placeOf(item.id, away ? t!.host ?? '' : null),
      },
      planned: t?.planned ?? this.planned, left: t?.left ?? this.planned,
      start: t?.start ?? null, endsAt: t ? t.endsAt ?? t.end : null, pausedAt: t?.pausedAt ?? null, logged: t?.logged ?? 0,
      startedOn: away ? t!.host ?? '' : null,
      synced: !t || !s?.unsent || s.sync.state === 'off',
      connected: this.#connected,
    };
  });

  /** An exercise by its title, as the lists show it: `Count`, never the folder name `01-count`. */
  nameOf(item: { id: string | null; name: string | null }): string {
    if (item.id?.startsWith('ex:')) return titleOf(item.id.split('/').pop() || item.id);
    return item.name ?? item.id ?? '';
  }
  get #shownName(): string | null {
    const item = this.#state?.timer?.object;
    return item ? this.nameOf(item) || null : null;
  }

  /** The timer's exercise on this host, or null. */
  get pathHere(): string | null {
    const id = this.current ? this.current.object.id : this.suggested.id;
    return id === null ? null : this.#here(id)?.path ?? null;
  }
  #here(id: string) {
    // The sync rows carry an id of their own, one per host; the timer uses the Map's. The home list
    // is the one that also exists while sync is off.
    const same = sameAs(id);
    return home.items.find((e) => !e.missing && same(e)) ?? fleet.local.find((e) => !e.localDeleted && same(e));
  }

  #placeOf(id: string, startedOn: string | null): TimerPlace {
    const same = sameAs(id), here = this.#here(id);
    const href = here && exerciseHref(here.path, { item: here });
    if (href) return { at: 'here', href };
    if (!home.loaded || !fleet.loaded) return { at: 'looking' };
    const copies = fleet.exercises.filter(same);
    const live = copies.filter((e) => !e.localDeleted);
    const best = live.find((e) => e.host === startedOn) ?? live[0];
    if (best) {
      if (offerFor(best)?.main) return { at: 'down', href: itemHash('tree', { at: exerciseNodeId(best.topic, best.name) }), host: best.host ?? '' };
      const url = remoteUrl(best);
      return url ? { at: 'host', href: url, host: best.host ?? '' } : { at: 'no-address', host: best.host ?? '' };
    }
    if (copies.length || startedOn === null) return { at: 'gone' };
    return fleet.hosts.some((h) => h.host === startedOn) ? { at: 'coming' } : { at: 'no-address', host: startedOn };
  }

  /** Starts listening; call once the exercises setting is on. Returns the way to stop. */
  start(): () => void {
    if (this.#stop) return this.#stop;
    const length = Number(read(kept, LENGTH));
    if (length >= STEP_MS && length <= LONGEST_MS) this.planned = length;
    this.#closed = read(tab, CLOSED);
    this.switches.popUp = read(kept, POPUP) !== 'off';
    const canNotify = typeof Notification !== 'undefined' && isSecureContext;
    this.switches.notifyOff = canNotify ? (Notification.permission === 'denied' ? 'Blocked in this browser' : null) : 'Needs an https address';
    this.switches.notify = canNotify && Notification.permission === 'granted' && read(kept, NOTIFY) === 'on';

    this.#answered = read(kept, OFFERED) !== null;

    const off = new AbortController();
    const on = { signal: off.signal, capture: true };
    window.addEventListener('gmd:pomodoro', (e) => this.#hear((e as CustomEvent<Message>).detail), on);
    window.addEventListener('gmd:events', (e) => {
      if ((e as CustomEvent<{ open: boolean }>).detail.open) { this.#newest = 0; this.hoursChanged++; void this.refresh(); }
      else this.#connected = false;
    }, on);
    window.addEventListener('gmd:exercises', () => void loadFleet(), on);
    const back = () => { if (!document.hidden) void this.#cameBack(); };
    window.addEventListener('focus', (e) => { if (e.target === window) back(); }, on);
    document.addEventListener('visibilitychange', back, on);
    // The Done title goes with the green frame, or on its own when the finish is too old for a frame.
    const seen = (e: Event) => { if (this.title && !document.hidden && !this.nudge && readerActed(e)) this.title = null; };
    window.addEventListener('pointermove', seen, on);
    window.addEventListener('pointerdown', seen, on);
    window.addEventListener('keydown', seen, on);
    const typed = (e: Event) => { if (this.popUp && takesText(e.target as Element)) this.popUp = false; };
    window.addEventListener('keydown', typed, on);
    document.addEventListener('focusin', typed, on);
    // Focus going into an embedded page is only seen as this window losing it.
    window.addEventListener('blur', () => setTimeout(() => { if (takesText(document.activeElement)) this.popUp = false; }), on);
    void this.refresh();
    return (this.#stop = () => {
      off.abort();
      clearInterval(this.#tick); clearTimeout(this.#wideEnd); clearTimeout(this.#doneEnd); clearTimeout(this.#endCheck);
      this.#tick = undefined; this.#stop = null;
    });
  }

  async refresh() {
    const sent = Date.now();
    try {
      const res = await fetch('/api/pomodoro');
      if (!res.ok) throw new Error(String(res.status));
      this.#take(await res.json(), (sent + Date.now()) / 2);
    } catch { this.#connected = false; }
  }

  async #cameBack() {
    this.touch();
    await this.refresh();
    void fetch('/api/pomodoro/check', { method: 'POST' }).catch(() => {});
    const news = this.#waiting;
    this.#waiting = null;
    if (news) this.#announce(news, false);
  }

  /** Brings `now` up to date; nothing ticks while no timer runs. */
  touch = () => { this.now = Date.now() + this.#skew; };

  #take(s: ServerState, at = Date.now()) {
    this.#connected = true;
    const hostTime = s.now - (s.offset ?? 0);
    if (hostTime < this.#newest) return;       // an answer overtaken by a later message
    this.#newest = hostTime;
    this.#skew = s.now - at;
    this.#state = s;
    this.loaded = true;
    this.touch();
    const t = s.timer;
    clearTimeout(this.#doneEnd); clearTimeout(this.#endCheck);
    // Ask at the end too: the event socket may be waiting up to 30 s for its next try, and a hidden tab
    // has nothing else that would tell it.
    if (t?.state === 'running' && t.endsAt !== null) this.#endCheck = setTimeout(() => void this.refresh(), Math.max(0, t.endsAt - this.now) + 1000);
    if (t && t.state !== 'ended') {
      this.#sawRun.add(t.key);
      if (this.#waiting?.key !== t.key) { this.#waiting = null; this.title = null; this.nudge = null; }
    } else if (t?.end) {
      this.#doneEnd = setTimeout(this.touch, Math.max(0, t.end + NUDGE_LATE_MS + 50 - this.now));
      // Seen running, and now finished: also when the message itself was missed.
      if (t.how === 'finished') this.#announce({ what: 'finish', key: t.key, at: t.end, host: t.host }, false);
    }
    if (t?.object.id && this.#askedFleetFor !== t.object.id) {
      this.#askedFleetFor = t.object.id;
      void loadFleet();
      if (!home.loaded && !home.loading) void loadHome(this.folder());
    }
    if (t?.state === 'running') this.#tick ??= setInterval(this.touch, 1000);
    else { clearInterval(this.#tick); this.#tick = undefined; }
  }

  #hear(m: Message) {
    const { documents, news, by, ...state } = m;
    this.#take(state);
    if (documents.length || this.current?.state !== 'running') this.hoursChanged++;
    if (news?.what === 'start') this.#announce(news, by !== null && this.#mine.has(by));
  }

  #announce(news: TimerNews, own: boolean) {
    if (news.what === 'finish') {
      const verdict = nudgeFor({ key: news.key, at: news.at, natural: true }, this.now, {
        hidden: document.hidden, sawItRun: this.#sawRun.has(news.key), lastNudged: read(tab, NUDGED), current: this.#state?.timer?.key ?? null,
      });
      if (verdict === 'none') return;
      if (verdict === 'wait') {
        if (this.#waiting?.key === news.key && this.#waiting.what === 'finish') return;
        this.#waiting = news;
        this.title = doneTitle(this.#shownName);
        this.#notify(news);
        return;
      }
      write(tab, NUDGED, news.key);
      this.title = doneTitle(this.#shownName);
      this.nudge = news.key;
    } else if (document.hidden) {
      if (own) return;
      this.#waiting = news;
      this.#notify(news);
      return;
    }
    const how = showFor(news, this.now, { ...this.page(), typing: readerTyping(document) }, { own, popUp: this.switches.popUp });
    this.popUp = how === 'box';
    if (how !== 'wide') return;
    this.wide = true;
    clearTimeout(this.#wideEnd);
    this.#wideEnd = setTimeout(() => { this.wide = false; }, SHOW_MS);
  }

  #notify(news: TimerNews) {
    if (!this.switches.notify || this.now - news.at > FRESH_MS) return;
    const name = this.#shownName;
    try { new Notification(news.what === 'finish' ? doneTitle(name) : `Timer started${name ? `: ${name}` : ''}`, { tag: news.key, silent: true }); } catch { /* not allowed here */ }
  }

  async #act(body: Record<string, unknown>): Promise<string | null> {
    const id = newId();
    this.#mine.add(id);
    try {
      const res = await fetch('/api/pomodoro/action', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, ...body }),
      });
      const got = await res.json().catch(() => ({}));
      if (res.ok) { this.#take(got); return got.key ?? null; }
      error(`Timer: ${got.error ?? `the server answered ${res.status}`}`, [], { key: 'timer' });
    } catch {
      this.#connected = false;
      error('Timer: could not reach the server', [], { key: 'timer' });
    }
    void this.refresh();                       // show what is true, not what was asked for
    return null;
  }
  #onCurrent(what: string, more = {}) {
    const key = this.current?.key;
    return key ? this.#act({ do: what, key, ...more }) : Promise.resolve(null);
  }

  // ---------- the buttons of TimerFull
  onstart = () => this.#startOn(this.current?.object ?? this.suggested);
  /** The left panel's button: always the open exercise, also while Done still shows. */
  onstartopen = () => this.#startOn(this.suggested);
  #startOn = async (object: Item) => {
    if (this.#starting) return;
    this.#starting = true;
    await this.#act({ do: 'start', planned: this.planned, tz: -new Date().getTimezoneOffset(), object });
    this.#starting = false;
  };
  onpause = () => void this.#onCurrent('pause');
  oncontinue = () => void this.#onCurrent('continue');
  // Named before the answer: the message can come first, and Done would flash through ready.
  onend = () => { this.#endedHere = this.current?.key ?? null; void this.#onCurrent('end'); };
  onlength = (by: number) => {
    if (this.current && this.current.state !== 'ended') return void this.#onCurrent('length', { by });
    this.planned = Math.min(LONGEST_MS, Math.max(STEP_MS, this.planned + by));
    write(kept, LENGTH, String(this.planned));
  };
  onclear = () => {
    this.#closed = this.current?.key ?? null;
    if (this.#closed) write(tab, CLOSED, this.#closed);
    this.popUp = false;
  };
  onfold = () => { this.popUp = false; };
  onnudged = () => { this.nudge = null; this.title = null; };
  onsync = () => { void fetch('/api/pomodoro/check', { method: 'POST' }).catch(() => {}); void loadFleet(); };
  oncopylink = async () => {
    const place = this.view.item?.place;
    if (place?.at !== 'here' && place?.at !== 'host') return;
    if (await toClipboard(new URL(place.href, location.href).href)) info('Link copied');
    else error('Could not copy the link');
  };
  onoffer = (yes: boolean) => {
    this.#answered = true;
    write(kept, OFFERED, yes ? 'yes' : 'no');
    if (yes) void this.onswitch('notify', true);
  };
  onswitch = async (name: 'popUp' | 'notify', on: boolean) => {
    if (name === 'popUp') { this.switches.popUp = on; write(kept, POPUP, on ? 'on' : 'off'); return; }
    const allowed = on && !this.switches.notifyOff && (await Notification.requestPermission()) === 'granted';
    this.switches.notify = allowed;
    write(kept, NOTIFY, allowed ? 'on' : 'off');
  };
}

export const pomodoro = new Pomodoro();
