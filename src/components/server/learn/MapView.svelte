<script lang="ts">
  import { copyItemLink } from '../../../lib/item-link.svelte';
  // The Map tab: the whole learning tree with the reader's place marked, one
  // side panel (roadmaps, one roadmap's steps, skills or settings), the menu
  // and the preview card. Only "Open exercise" leaves it. The address names the
  // item: #skill=, #roadmap=&node=, and #item= for a topic or an exercise.
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import { home, type HomeExercise } from '../../../lib/exercises-home.svelte';
  import { roadmapNodeId } from '../../../lib/learning-graph';
  import { itemHash, itemOfHash, mapFocusOfHash } from '../../../lib/learn-link';
  import { SKILLS_ROADMAP_ID } from '../../../lib/roadmap';
  import { activity } from '../../../lib/activity.svelte';
  import { DEFAULT_SETTINGS } from '../../../lib/map-layout';
  import { endInMap, inMap, listFromMap, retry, search, typeInMap, wordsForMap } from '../../../lib/learner-search.svelte';
  import { PRACTICE_DAYS, practiceOf } from '../../../lib/map-practice';
  import { localPath } from '../../../lib/map-actions';
  import { map } from '../../../lib/map-store.svelte';
  import type { MapFilter, MapLight } from '../../../lib/map-types';
  import { loadList, lookOf, openNode, openRoadmap, rm } from '../../../lib/roadmaps.svelte';
  import PromptButtons from '../roadmaps/PromptButtons.svelte';
  import NodeDrawer from '../roadmaps/NodeDrawer.svelte';
  import RoadmapsView from '../roadmaps/RoadmapsView.svelte';
  import TodayPanel from '../roadmaps/TodayPanel.svelte';
  import SkillMap from '../SkillMap.svelte';
  import MapCanvas from './MapCanvas.svelte';
  import MapCard from './MapCard.svelte';
  import MapForces from './MapForces.svelte';
  import { itemActs, nodeOfRow } from '../../../lib/item-acts.svelte';
  import MapMenu from './MapMenu.svelte';
  import { nodeOf, nodeOfPath as nodeAt, nodeOfSet, place, setPlace } from '../../../lib/learn-place.svelte';
  import PlaceBar from './PlaceBar.svelte';
  import MapPicks from './MapPicks.svelte';
  import PickPanel from './PickPanel.svelte';
  import { PICK_KEY, undoPicks, leavesUnder, outlineOrder, pickedLine, picks, selectMode } from '../../../lib/pick.svelte';
  import WorkingOn from './WorkingOn.svelte';
  import ActionIcon from './ActionIcon.svelte';
  import { hiddenWhenDone, leftTexts, picksInside } from '../../../lib/hide-done';
  import { hideDone, liftHideDone, setHideDone } from '../../../lib/hide-setting.svelte';
  import { focus, rowsOf } from '../../../lib/focus.svelte';
  import { sessionMarks } from '../../../lib/map-session';
  import { focusEntries, focusLine, focusScope } from '../../../lib/map-focus';
  import MapRoute from './MapRoute.svelte';

  let { folder = '', onOpenExercise, onDelete }: {
    folder?: string; onOpenExercise: (i: HomeExercise) => void;
    onDelete: (path: string, answer: (deleted: string[]) => void) => void;  // asks first, then answers with what went
  } = $props();

  type Side = 'none' | 'roadmaps' | 'route' | 'skills' | 'settings';
  const noFilter = (): MapFilter => ({ only: null, hiddenKinds: [], hiddenIds: [], status: 'all' });
  let side = $state<Side>('none');
  let light = $state<MapLight>({ kind: 'none' });
  let filter = $state<MapFilter>(noFilter());
  let leftView = $state(false);  // likewise: the item was outside the exercises shown alone
  let cleared = $state(false);   // said until the next item or filter
  let hovered = $state<string | null>(null);
  let pickBox = $state.raw<{ w: number; h: number } | null>(null);
  let card = $state<string | null>(null);
  let anchor = $state<{ x: number; y: number; r: number } | null>(null);
  let menu = $state<{ id: string; x: number; y: number; start?: 'parent'; opener?: HTMLElement } | null>(null);
  let lost = $state(false);   // the address names an item that is not here, so no other item stands in for it
  let gone = $state('');  // the exercise that was just deleted
  let canvas = $state<ReturnType<typeof MapCanvas>>();
  let stage = $state<HTMLElement>();

  $effect(() => map.open(folder));
  const graph = $derived(map.graph);
  const colours = $derived(map.settings.practiceColours ?? DEFAULT_SETTINGS.practiceColours);
  const practice = $derived.by(() => {
    if (!graph || !colours) return null;
    return activity.data ? practiceOf(graph, activity.data, map.settings.showGuesses ?? DEFAULT_SETTINGS.showGuesses) : new Map();
  });
  $effect(() => { if (colours && !activity.data && !activity.days && !activity.loading && !activity.error) void activity.load(PRACTICE_DAYS); });

  // ---------- what can be done to an item, shared with the search results

  // From the menu, the card opens too: it is where the result and Undo show.
  function openCard(id: string) { select(id); card = id; }
  const acts = itemActs({ graph: () => graph, card: () => card, menu: () => menu?.id ?? null, openCard, onOpenExercise: (i) => onOpenExercise(i) });
  const { mark, doFocus, copyPrompt, keepPlace, moveTo, removeGuess, openExercise, said } = acts;
  function menuFromCard(id: string, from: HTMLElement, start?: 'parent') {
    const box = from.getBoundingClientRect();
    menu = { id, x: box.left, y: box.bottom + 4, start, opener: from };
  }

  // Said on a Map with guesses until it is closed once in this browser.
  const HINT_KEY = 'gh-md-editor:map-guess-hint-closed';
  const hintClosed = () => { try { return localStorage.getItem(HINT_KEY) === '1'; } catch { return false; } };
  let hint = $state(!hintClosed());
  const hasGuess = $derived(hint && !!graph && (map.settings.showGuesses ?? DEFAULT_SETTINGS.showGuesses) && graph.report.used > 0);
  function closeHint() { hint = false; try { localStorage.setItem(HINT_KEY, '1'); } catch { /* private window: closed until the next load */ } }

  // The item being looked at, which any selection moves.
  const itemAt = $derived(nodeOf(graph, place.at));
  // The way back to the reader's own exercise, so a selection does not move it: the one opened
  // last in this window. With none yet: the one opened last on this host, finished or not.
  // An address can ask for another session than the active one: that one is shown, and nothing in it changes.
  let viewed = $state<string | null>(null);
  let focusSwitch = $state<HTMLButtonElement>();   // takes the keyboard when the button beside it goes away
  const session = $derived(focus.sessions[viewed ?? focus.active ?? ''] ?? null);
  const inSession = $derived(graph && session ? sessionMarks(graph, session, rowsOf(session)) : null);
  const here = $derived.by(() => {
    if (!graph) return null;
    const last = nodeOf(graph, place.last);
    if (last) return last;
    const [row] = home.items.filter((i) => i.lastOpenedAt && !i.missing).sort((a, b) => b.lastOpenedAt!.localeCompare(a.lastOpenedAt!));
    return row ? nodeOfPath(row.path) : null;
  });
  function nodeOfPath(path: string): string | null {
    return nodeAt(graph, path);
  }

  // ---------- the home's search box, answered in the Map

  const asking = $derived(inMap.on && search.words.trim() !== '');
  const answered = $derived(asking && search.answered === search.words.trim());
  // Matches by word first, then by meaning; an item both found counts once.
  const rows = $derived(asking ? [...(search.found?.results ?? []), ...(search.meaning?.results ?? [])] : []);
  const places = $derived(new Map(rows.map((r) => [r.id, nodeOfRow(graph, r)])));
  // Only what the Map can draw now: a roadmap is a route, not a place, and a filter may hide an item.
  const found = $derived([...new Set(places.values())].filter((id): id is string => !!id && (canvas?.canShow(id) ?? true)));
  const elsewhere = $derived([...places.values()].filter((id) => !id || !(found.includes(id) || behind.includes(id))).length);
  // Matches only `Hide done` keeps away. Showing them starts at the first.
  const behind = $derived.by(() => (hiding ? [...new Set(places.values())].filter((id): id is string => !!id && !found.includes(id) && !!canvas?.canShow(id, true)) : []));
  function showBehind() {
    const [id] = behind;
    liftHideDone();
    current = id;
    unfoldTo(id);
    void tick().then(() => canvas?.framePath(id));
  }
  let current = $state<string | null>(null);
  const searchLight = $derived<MapLight | null>(asking && search.answered !== null ? { kind: 'matches', ids: found, current } : null);
  // What the reader saw before the search, given back when it ends.
  type Kept = { view: { k: number; x: number; y: number }; opened: string[]; closed: string[]; pages: Record<string, number>; revealed: string[] };
  let kept: Kept | null = null;
  const seenNow = (view: Kept['view']): Kept => ({ view, opened: map.opened, closed: map.closed, pages: map.pages, revealed: map.revealed });
  $effect(() => {
    const on = asking;
    untrack(() => {
      if (on && !kept && canvas) kept = seenNow(canvas.view());
      if (on || !kept) return;
      const back = kept;
      kept = current = null;
      unfoldAsIn(back);
      if (focusOn && frameAfterSearch) return frameFocus();
      if (!focusOn) reopenCard();   // the switch was turned off during the search
      void tick().then(() => canvas?.returnTo(back.view));
    });
  });

  // ---------- the Focus switch: only the active session, or only the picks, and back to the view from before

  let focusOn = $state<'session' | 'picked' | null>(null);
  let beforeFocus: (Kept & { filter: MapFilter }) | null = null;   // apart from the search's own: a search can start and end inside it
  let frameAfterSearch = false;   // switched on during a search, which keeps the view until it is cleared
  let closedCard: string | null = null;   // the card the switch closed
  let unfolded = new Set<string>(), focusedOn = '';
  const sessionIds = $derived(inSession ? [...inSession.flags.keys()] : []);
  const pickedIds = $derived([...picks.ids.keys()].filter((id) => graph?.node(id)));   // a deleted exercise can still be picked
  const focusIds = $derived(focusOn === 'picked' ? pickedIds : sessionIds);
  const focusLight = $derived<MapLight | null>(focusOn === 'picked' ? { kind: 'focus', ids: pickedIds, next: null }
    : focusOn && inSession ? { kind: 'focus', ids: sessionIds, next: inSession.next } : null);
  // `Hide done`. With the switch on, the session's own exercises stay, done or not. They are kept as text,
  // so a session that only ticks on works nothing out again.
  let showEmpty = $state(false);   // `Show` was pressed: topics and skills without exercises stay
  const sessionStays = $derived(focusOn === 'session' ? sessionIds.join('\n') : '');
  const hiding = $derived(graph && hideDone.on ? hiddenWhenDone(graph, [...picks.ids.keys(), ...(sessionStays ? sessionStays.split('\n') : [])], { showEmpty }) : null);
  const lefts = $derived(graph && hideDone.on ? leftTexts(graph) : null);
  const held = $derived(graph && hideDone.on ? picksInside(graph, picks.ids.keys()) : null);
  const leftOf = (id: string) => { const text = lefts?.get(id), n = held?.get(id); return text && n ? `${text}, ${n} picked` : text ?? null; };
  function frameFocus() {
    frameAfterSearch = false;
    if (card) closedCard = card;
    card = null;   // it could cover the next exercise
    focusIds.forEach(unfoldTo);
    void tick().then(() => canvas?.frameAll(focusIds, !!viewed));
  }
  function reopenCard() {
    if (!card && closedCard === map.selected) card = closedCard;
    closedCard = null;
  }
  function startFocus(which: 'session' | 'picked') {
    const ids = which === 'picked' ? pickedIds : sessionIds;
    if (!canvas || focusOn === which || !ids.length) return;
    if (beforeFocus) {
      // From the other one: the way back stays the view from before both, and its branches fold again.
      if (kept) kept = beforeFocus;
      else unfoldAsIn(beforeFocus);
    } else beforeFocus = { ...(kept ?? seenNow(canvas.view())), filter };
    if (which === 'picked') leaveViewed();
    filter = noFilter();
    unfolded = new Set(ids);
    focusedOn = session?.id ?? '';
    focusOn = which;
    if (kept) frameAfterSearch = true;
    else frameFocus();
  }
  function endFocus(goBack = true) {
    const back = beforeFocus;
    focusOn = null;
    leaveViewed();
    frameAfterSearch = false;
    beforeFocus = null;
    if (!back) return;
    filter = back.filter;
    if (kept) { kept = back; return; }   // a search is open: clearing it leads back there
    unfoldAsIn(back);
    if (!goBack) { closedCard = null; return; }
    reopenCard();
    void tick().then(() => canvas?.returnTo(back.view));
  }
  function leaveViewed() {
    if (!viewed) return;
    viewed = null;
    if (mapFocusOfHash(location.hash)) remember(map.selected);   // a newer address is not written over
  }
  // The address can be read before the sessions are, so it waits here for them.
  let wanted = $state<string | null>(null);
  $effect(() => {
    const id = wanted;
    if (!id || !graph || !canvas || !(focus.loaded || focus.error || !focus.available)) return;
    untrack(() => void viewSession(id));
  });
  async function viewSession(id: string) {
    while (canvas && !canvas.measured()) await new Promise(requestAnimationFrame);
    if (wanted !== id || !canvas) return;
    wanted = null;
    const before = viewed;
    viewed = id;
    if (!sessionIds.length) {
      acts.problem = session ? `None of the exercises of "${session.title}" are on the Map.` : 'This focus session is not on this host. It may have been deleted, or sync has not brought it yet.';
      viewed = before;
      if (before) endFocus();
      return;
    }
    if (focusOn !== 'session') return startFocus('session');
    focusedOn = id;
    unfolded = new Set(sessionIds);
    if (kept) frameAfterSearch = true;
    else frameFocus();
  }
  // Follows the session or the picks: new exercises are unfolded where they are, and with nothing left to show it ends.
  $effect(() => {
    const ids = focusIds, searching = asking, ended = !(focusOn === 'picked' ? picks.ids.size : session) || (!!graph && !ids.length);
    untrack(() => {
      if (!focusOn) return;
      if (ended) return endFocus();
      if (focusOn === 'session' && graph && session && session.id !== focusedOn) {
        focusedOn = session.id;
        if (searching) frameAfterSearch = true;
        else frameFocus();
      } else if (searching) return;
      else ids.filter((id) => !unfolded.has(id)).forEach(unfoldTo);
      unfolded = new Set(ids);
    });
  });
  $effect(() => { void search.words; current = null; });
  // Enter pressed before the answer came is taken when it does.
  $effect(() => {
    const steps = inMap.steps;
    if (!answered || !steps) return;
    untrack(() => {
      inMap.steps = 0;
      if (!found.length) return;
      const at = current ? found.indexOf(current) : steps > 0 ? -1 : 0;
      const id = found[(((at + steps) % found.length) + found.length) % found.length];
      current = id;
      unfoldTo(id);
      void tick().then(() => canvas?.framePath(id));
    });
  });
  onDestroy(() => {
    // Leaving in the middle of a search: the branches it unfolded close again.
    const first = beforeFocus ?? kept;   // the switch gives its folding back too
    if (first) unfoldAsIn(first);
    endInMap();
  });

  function unfoldAsIn(was: NonNullable<typeof kept>) {
    ({ opened: map.opened, closed: map.closed, pages: map.pages, revealed: map.revealed } = was);
  }
  function select(id: string | null) {
    cleared = lost = false;
    map.select(id);
    // A step picked on a lit route keeps the route: the reader is still following it.
    const onRoute = light.kind === 'route' && side === 'route' && (!id || graph?.route(rm.openId ?? '')?.steps.some((s) => s.id === id));
    if (!onRoute) light = id ? { kind: 'lineage', id } : { kind: 'none' };
    if (card && id) card = id;
    remember(id);
  }
  function unfoldTo(id: string) {
    for (const step of graph?.pathUp(id).steps.slice(1) ?? []) map.setFold(step.id, true);
    map.reveal(id);
  }
  // Opens the branches above an item and frames its whole path. The reader's own
  // exercise is unfolded with it, so every framed view shows it by name.
  // Asked for by the reader, a hidden item comes back; a plain load leaves `Hide done` as it is.
  async function show(id: string, asked = true) {
    if (!graph?.node(id)) return;
    const alone = !!focusOn && !focusIds.includes(id);
    if (alone) endFocus(false);
    unfoldTo(id);
    if (here) unfoldTo(here);
    const had = narrowed || filter.hiddenKinds.length > 0;
    filter = noFilter();
    if (asked && hiding?.ids.has(graph.node(id)!.id) && canvas?.canShow(id, true)) liftHideDone();
    select(id);
    cleared = had;
    if (alone) leftView = true;
    await tick();
    canvas?.framePath(id);
  }

  const kindOf = (id: string | null) => (id ? graph?.node(id)?.kind : undefined);
  function remember(id: string | null) {
    if (id) setPlace(id);
    if (viewed) return;   // the address names the session shown
    // A step of the open roadmap keeps the roadmap, so a reload shows both again.
    const roadmap = side === 'route' && rm.openId ? rm.openId : undefined;
    const step = !!roadmap && !!rm.open.data?.roadmap.nodes.some((n) => n.id === id);
    const at = id && kindOf(id) !== 'roadmap' ? id : undefined;
    const hash = itemHash('map', at && !step ? { at } : { roadmap, at });
    if (hash !== location.hash) history.replaceState({ gmdHome: 'map', gmdLanded: true }, '', `${location.pathname}${location.search}${hash}`);
  }

  // An address, new or from before the Map, lands on its item. What an earlier
  // address put on screen goes first, so Back shows what it showed then.
  async function readHash(first = false) {
    if (history.state?.gmdExercise) return true;   // Back is opening that exercise, not a Map item
    const h = new URLSearchParams(location.hash.slice(1));
    const { roadmap, at, set } = itemOfHash(location.hash) ?? {};
    // The mark is kept over a reload, so the first read tells a link just opened from the same page loaded again.
    const asked = !first || !history.state?.gmdLanded;
    if (at || set) history.replaceState({ ...history.state, gmdLanded: true }, '');
    card = null; menu = null; acts.problem = ''; lost = false;
    wanted = mapFocusOfHash(location.hash);
    if (wanted) { side = 'none'; return true; }
    leftView = false;
    if (viewed) { endFocus(!at && !set && !roadmap); leftView = !!(at || set); }
    const missing = (what: string) => { map.select(null); light = { kind: 'none' }; lost = true; acts.problem = `The Map has no ${what}. It may have been renamed or removed.`; };
    if (roadmap && roadmap !== SKILLS_ROADMAP_ID && !graph?.node(`roadmap:${roadmap}`)) { side = 'none'; missing(`roadmap "${roadmap}"`); }
    else if (roadmap) {
      const node = at;
      if (rm.openId !== roadmap) await openRoadmap(roadmap);
      await showRoute(roadmap);
      if (node && rm.open.data && !rm.open.data.roadmap.nodes.some((n) => n.id === node)) acts.problem = `This roadmap has no step "${node}". It may have been renamed or removed.`;
      else if (node) { await openNode(node); await show(node, asked); }
      // A roadmap has no spot on the canvas, so its card and the path say which one is open.
      else if (graph?.node(roadmapNodeId(roadmap))) { map.select(null); card = roadmapNodeId(roadmap); setPlace(card); }
    } else if (at || set) {
      side = 'none';   // the panel of the address before does not belong to this item
      const id = at ? graph?.resolve(at) ?? nodeOfPath(at) : nodeOfSet(graph, set!);
      const node = id ? graph?.node(id) : null;
      if (node) { await show(node.id, asked); if (node.kind !== 'exercise') card = node.id;
        // The set stays in the address, so the list opens the set and not only its topic.
        if (!at && set) history.replaceState(history.state, '', `${location.pathname}${location.search}${itemHash('map', { set })}`); }
      else missing(at ? `item "${at.replace(/^skills\./, '')}"` : `exercise set "${set}"`);
    } else if (h.get('view') === 'roadmaps') { if (rm.openId) void openRoadmap(null); side = 'roadmaps'; light = { kind: 'none' }; }
    else if (h.get('view') === 'skills') { side = 'skills'; light = { kind: 'none' }; }
    else if (!started && h.get('view') === 'map' && itemAt) await show(itemAt);   // the page tab opens on the current item
    else { if (started && h.get('view') === 'map') { side = 'none'; map.select(null); light = { kind: 'none' }; } return false; }
    return true;
  }
  let started = false;
  $effect(() => {
    if (!graph || !canvas || started || !home.loaded) return;
    started = true;
    // An address that names no item leaves the Map at domains and areas; "Where am I" opens the reader's own exercise.
    void readHash(true).then(async () => {
      // Back from "Show as a list": the same search is lit again, over the view it would give back.
      while (canvas && !canvas.measured()) await new Promise(requestAnimationFrame);
      const words = canvas ? wordsForMap() : '';
      if (words) typeInMap(words);
    });
  });
  onMount(() => {
    // An address of the list is not the Map's to read, or it would write its own over it.
    const on = () => { if (started && itemOfHash(location.hash)?.view !== 'tree') void readHash(); };
    window.addEventListener('hashchange', on);
    window.addEventListener('popstate', on);
    return () => { window.removeEventListener('hashchange', on); window.removeEventListener('popstate', on); };
  });

  const ROUTE_STEPS = 60;   // a longer roadmap shows its later steps on the branches that hold them
  async function showRoute(id: string) {
    endFocus(false);   // a route is a view of its own
    side = 'route';
    light = { kind: 'route', roadmap: roadmapNodeId(id) };
    const steps = (graph?.route(id)?.steps ?? []).map((s) => s.id);
    for (const step of steps.slice(0, ROUTE_STEPS)) unfoldTo(step);
    if (here) unfoldTo(here);
    await tick();
    canvas?.frameAll(steps);
  }
  // A roadmap opened in the list becomes the lit route.
  $effect(() => { if (side === 'roadmaps' && rm.openId) void showRoute(rm.openId); });
  function backToList() {
    void openRoadmap(null);
    void loadList();
    side = 'roadmaps';
    light = { kind: 'none' };
    remember(null);
  }
  function pickSide(to: Side) {
    if (to === 'roadmaps' && rm.openId) void openRoadmap(null);
    side = side === to ? 'none' : to;
    if (side !== 'route' && light.kind === 'route') light = { kind: 'none' };
  }

  function deleteExercise(id: string) {
    const node = graph?.node(id), path = node && localPath(node);
    if (!path) return;
    gone = '';
    onDelete(path, (deleted) => {
      if (!deleted.length) return;
      gone = `Deleted ${node.title} from disk.`;
      if (card === id) card = null;
      void map.refresh();
      stage?.querySelector('canvas')?.focus();
    });
  }
  const OPEN_AT_ONCE = 600;
  function foldInside(id: string, open: boolean) {
    // Nearest levels first. Opening stops at a size the Map can still show; closing takes everything.
    const inside = new Set([id]), most = open ? OPEN_AT_ONCE : Infinity;
    const branches: string[] = [];
    let cut = false;
    for (const x of inside) {
      const kids = graph?.children(x) ?? [];
      if (!kids.length) continue;
      if (inside.size + Math.min(kids.length, 40) > most) { cut = true; continue; }
      branches.push(x);
      for (const kid of kids) inside.add(kid);
    }
    const all = new Set(branches);
    map.opened = [...map.opened.filter((x) => !all.has(x)), ...(open ? branches : [])];
    map.closed = [...map.closed.filter((x) => !all.has(x)), ...(open ? [] : branches)];
    acts.problem = cut ? `Only part of this branch was opened: the Map opens about ${OPEN_AT_ONCE} items at a time. Open the rest branch by branch.` : '';
  }

  // The card follows its node while the view moves.
  function follow() {
    const p = card ? canvas?.placeOf(card) ?? null : null;
    if (p?.x !== anchor?.x || p?.y !== anchor?.y || p?.r !== anchor?.r) anchor = p;
  }
  $effect(() => { void card; void canvas; untrack(follow); });

  // In the card, but not in something that uses the arrow keys itself. Text fields and selects are out already.
  const OWN_ARROWS = '[role="menu"], [role="listbox"], [role="combobox"], [role="radiogroup"], [role="tablist"], [role="slider"], [role="spinbutton"], [role="tree"]';
  const fromCard = (at: EventTarget | null) => at instanceof Element && !!at.closest('.map-card') && !at.closest(OWN_ARROWS);
  function onkeydown(e: KeyboardEvent) {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable="true"]')) return;
    if (e.key === 'Escape') { if (card) card = null; else if (side !== 'none') pickSide(side); else if (inMap.on) typeInMap(''); else if (picks.on) selectMode(false); else select(null); }
    else if (e.key.toLowerCase() === 'x' && card && focus.available && e.target instanceof Element && e.target.closest('.map-card')) { if (!e.repeat) canvas?.pickItem(card, e.shiftKey); }
    else if (e.key.startsWith('Arrow') && card && fromCard(e.target)) { if (!canvas?.walk(e.key)) return; }
    else if (e.key === 'z') canvas?.zoomOutAndBack();
    else if (e.key === 'h' && here) void show(here);
    else return;
    e.preventDefault();
  }

  // Only when everything loaded: a failed request is not an empty Map.
  const empty = $derived(!!graph && home.loaded && !map.missing.length && !graph.nodes.some((n) => n.kind === 'exercise' || n.kind === 'roadmap'));

  const open = $derived(rm.open.data);
  const learner = $derived(new Map((open?.view.nodes ?? []).map((n) => [n.id, n])));
  const narrowed = $derived(!!filter.only || filter.hiddenIds.length > 0 || filter.status !== 'all');
</script>

<svelte:window {onkeydown} />

<div class="map">
  <div class="bar">
    <button type="button" aria-pressed={side === 'roadmaps' || side === 'route'} onclick={() => pickSide(side === 'route' ? 'route' : 'roadmaps')}><i class="codicon codicon-milestone" aria-hidden="true"></i> Roadmaps</button>
    <button type="button" aria-pressed={side === 'skills'} onclick={() => pickSide('skills')}><i class="codicon codicon-list-tree" aria-hidden="true"></i> Skills list</button>
    <span class="tally">
      {#if focus.available && picks.ids.size}<span class="count">{picks.ids.size.toLocaleString('en')} picked</span>{/if}
      {#if focus.available && picks.canUndo}<button type="button" aria-label="Undo" title="Undo the last change to the picks ({PICK_KEY}+Z)" onclick={undoPicks}><ActionIcon name="clear" /><span class="word">Undo</span></button>{/if}
    </span>
    {#if hideDone.lifted}<span role="status">Hide done turned off to show this item.</span>{/if}
    {#if leftView && !focusOn}<span role="status">Focus view turned off to show this item.</span>{/if}
    {#if cleared && !narrowed}<span role="status">Filter cleared to show this item.</span>{/if}
    {#if hiding?.noExercises}<span class="empties">{hiding.noExercises} no exercises yet. <button type="button" aria-label="{showEmpty ? 'Hide' : 'Show'} topics and skills without exercises" onclick={() => (showEmpty = !showEmpty)}>{showEmpty ? 'Hide' : 'Show'}</button></span>{/if}
    {#if narrowed}<button type="button" onclick={() => (filter = noFilter())}>Show everything again</button>{/if}
    <button type="button" disabled={!here} title={here ? 'Your current or last exercise (h)' : 'No exercise opened yet'} onclick={() => here && void show(here)}><i class="codicon codicon-location" aria-hidden="true"></i> Where am I{here ? '' : ': no exercise opened yet'}</button>
    {#if focus.available}<MapPicks />{/if}
    {#if session}<button type="button" bind:this={focusSwitch} aria-pressed={focusOn === 'session'} disabled={!sessionIds.length}
      title={!sessionIds.length ? 'Your focus session has no exercises on the Map' : focusOn === 'session' ? 'Back to the view from before' : 'Show only your focus session: the rest fades, and a ring marks the next exercise'}
      onclick={() => (focusOn === 'session' ? endFocus() : startFocus('session'))}><ActionIcon name="focus" /> Focus</button>
      {#if focusOn === 'session'}<span class="shown" role="status" title={session.title}>Showing {session.title}{session.id === focus.active ? '' : session.endedAt ? ' (finished)' : ' (not the active session)'}</span>{#if viewed}<button type="button" title="Stops showing only this session. Nothing in the session changes." onclick={() => { focusSwitch?.focus(); endFocus(); }}>Back to the full map</button>{/if}{/if}{/if}
    <button type="button" class:picking={hideDone.on} aria-pressed={hideDone.on} title="Hides what is done, skipped or archived. What you picked stays. Select mode remembers its own choice." onclick={() => setHideDone(!hideDone.on)}><i class="codicon codicon-eye-closed" aria-hidden="true"></i> Hide done</button>
    <button type="button" title="Out to the whole tree, and back (z)" onclick={() => canvas?.zoomOutAndBack()}>Whole tree</button>
    <button type="button" aria-pressed={side === 'settings'} onclick={() => pickSide('settings')}><i class="codicon codicon-settings" aria-hidden="true"></i> Settings</button>
  </div>
  {#if graph}<PlaceBar view="map" {folder} id={lost ? null : card ?? map.selected ?? itemAt ?? here} onselect={(id) => void show(id)} />{:else}<WorkingOn />{/if}

  {#if asking}
    <p class="note" role="status">
      {#if search.error && answered}Search failed: {search.error} <button type="button" onclick={retry}>Try again</button>
      {:else if !answered}Searching…
      {:else if found.length}{current ? `${found.indexOf(current) + 1} of ${found.length}` : `${found.length} ${found.length === 1 ? 'match' : 'matches'}`}
        <button type="button" aria-label="Previous match" title="Previous match (Shift+Enter)" onclick={() => (inMap.steps -= 1)}>Previous</button>
        <button type="button" aria-label="Next match" title="Next match (Enter)" onclick={() => (inMap.steps += 1)}>Next</button>
      {:else if search.found?.loading}Still loading roadmaps and skills…
      {:else if !behind.length}Nothing on the Map matches "{search.words.trim()}".{/if}
      {#if answered && behind.length}<span>{behind.length} {behind.length === 1 ? 'match is' : 'matches are'} hidden by Hide done.</span> <button type="button" onclick={showBehind}>Show</button>{/if}
      {#if answered && !search.found?.loading && search.found?.missing.length}<span>Not everything could be searched.</span> <button type="button" onclick={retry}>Search again</button>{/if}
      {#if answered && elsewhere}<span>{elsewhere} {elsewhere === 1 ? "match is" : "matches are"} not shown on the Map.</span>{/if}
      <button type="button" onclick={listFromMap}>Show as a list</button>
      <button type="button" title="Back to the view from before the search (Esc)" onclick={() => typeInMap('')}>Clear search</button>
    </p>
  {/if}
  {#each map.missing as m (m.source + m.what)}
    <p class="note" role="status">{m.what} could not be loaded: {m.why.replace(/\.$/, '')}.{m.kept ? ' Showing what was loaded earlier.' : ''} <button type="button" onclick={() => void map.refresh()}>Try again</button></p>
  {/each}
  {#if empty}<p class="note" role="status">Your Map is empty: there are no exercises and no roadmaps yet. They show here as soon as you have one.</p>{/if}
  {#if map.saveError}
    <p class="note bad" role="alert">Your change to the Map is not saved: {map.saveError.message}{map.saveError.retrying ? ' Trying again by itself.' : ''}
      <button type="button" onclick={() => map.retrySave()}>Try again</button> <button type="button" onclick={() => map.discardUnsaved()}>Discard</button></p>
  {/if}
  {#if hasGuess}<p class="note hint">Dashed means a guess: an agent placed that item. Click it to tell the Map if it is right. <button type="button" onclick={closeHint}>Got it</button></p>{/if}
  {#if map.lastCorrection && !acts.cardNote?.step}<p class="note" role="status">{map.lastCorrection} <button type="button" onclick={() => said(map.undoCorrection())}>Undo</button></p>{/if}
  {#if gone}<p class="note" role="status">{gone} <button type="button" onclick={() => (gone = '')}>Close</button></p>{/if}
  {#if acts.problem}<p class="note bad" role="alert">{acts.problem} <button type="button" onclick={() => (acts.problem = '')}>Close</button></p>{/if}

  <div class="body">
    <div class="stage" bind:this={stage}>
      {#if graph}
        <MapCanvas bind:this={canvas} {graph} opened={map.opened} closed={map.closed} pages={map.pages} revealed={map.revealed} onmore={(id) => map.showMore(id)} onframe={follow} light={searchLight ?? focusLight ?? light} {filter} hidden={hiding?.ids ?? null} left={lefts} {held} settings={map.settings} pins={map.pins} {practice} session={inSession} picking={focus.available}
          selected={map.selected} {hovered} {here} onhere={() => here && void show(here)} onselect={select} ondetails={(id) => { select(id); card = id; }}
          onmenu={(id, x, y) => (menu = id ? { id, x, y } : null)} onfold={(id, isOpen) => map.setFold(id, isOpen)}
          onpins={(pins) => map.setPins(pins)} onhover={(id) => (hovered = id)} />
        {#if card && graph.node(card)}
          <MapCard {graph} id={card} left={leftOf(card)} {anchor} keepOff={pickBox} practised={activity.data ? practice : null} own={acts.own?.id === card ? acts.own.entry : null} said={acts.cardNote} onmark={mark} ondelete={deleteExercise}
            onkeep={keepPlace} onmove={(id, from) => menuFromCard(id, from, 'parent')} onunguess={removeGuess} onmore={(id, from) => menuFromCard(id, from)} onselect={(id) => void show(id)} onopen={openExercise} onclose={() => (card = null)}>
            {#snippet main(node)}
              {@const scope = focusScope(graph, node)}
              {#each focusEntries(scope, node) as f (f.act)}
                <button type="button" class="fact" class:lead={f.lead} title={f.title} onclick={() => void doFocus(node.id, f.act)}><ActionIcon name={f.act === 'start' ? 'focus' : f.act} />{f.label}</button>
              {/each}
              {@const offer = focus.available ? canvas?.pickOffer(node.id) : null}
              {#if offer && !offer.off}
                <button type="button" class="fact" title={offer.title} onclick={() => canvas?.pickItem(node.id, false)}><i class="codicon codicon-{offer.out ? 'close' : 'check'}" aria-hidden="true"></i>{offer.label}</button>
                {#if node.kind !== 'exercise' && picks.ids.size && !hideDone.on}<span class="fline">{pickedLine(leavesUnder(graph!, node.id))}</span>{/if}
              {/if}
              {#if focusLine(scope, node)}<span class="fline">{focusLine(scope, node)}</span>{/if}
            {/snippet}
          </MapCard>
        {/if}
        {#if focus.available}<PickPanel onMap only={focusOn === 'picked'} ononly={pickedIds.length ? () => (focusOn === 'picked' ? endFocus() : startFocus('picked')) : undefined} order={() => outlineOrder(graph!)} filterOn={narrowed || filter.hiddenKinds.length > 0} hiddenByFilter={(ids) => ids.filter((id) => canvas?.filterHides(id)).length}
          hideDone={hiding ? { hidden: (ids) => ids.filter((id) => hiding.ids.has(id) && !canvas?.filterHides(id)).length, show: () => setHideDone(false) } : undefined} onrow={(id) => (hovered = id)} onshow={(id) => void show(id)} onbox={(box) => (pickBox = box)} />{/if}
      {:else}<p class="note">Loading the Map…{map.waitingFor ? ` Waiting for: ${map.waitingFor}.` : ''}</p>{/if}
    </div>
    {#if side !== 'none' && graph}
      <aside class="side {side}" aria-label="Map panel">
        {#if side === 'settings'}
          <MapForces settings={map.settings} defaults={DEFAULT_SETTINGS} pins={Object.keys(map.pins).length} onchange={(c) => map.changeSettings(c)}
            onrestore={(o) => map.restore(o)} onunpinall={() => map.unpinAll()} onclose={() => (side = 'none')} />
        {:else if side === 'skills'}
          <SkillMap embedded onpick={(id) => id && void show(`skills.${id}`)} />
        {:else if side === 'roadmaps'}
          <RoadmapsView embedded {onOpenExercise} practice={activity.data ? practice : null} dark={canvas?.isDark() ?? true} />
        {:else if rm.open.error?.startsWith('no roadmap ')}<p class="note bad" role="alert">This roadmap no longer exists; it may have been renamed or deleted. <button type="button" onclick={backToList}>Back to all roadmaps</button></p>
        {:else if open}
          <MapRoute {graph} roadmap={open.roadmap} view={open.view} {hovered} selected={map.selected} openId={rm.nodeId}
            onhover={(id) => (hovered = id)} onselect={(id) => void show(id)} ondetails={(id) => void openNode(id)}
            onnext={(id) => void show(id).then(() => (card = id))}
            onback={backToList} onrefresh={() => void openRoadmap(rm.openId)}
            onclose={() => { pickSide('route'); void openRoadmap(null); }}>
            {#snippet prompts()}<PromptButtons node={null} coach={{ id: open.roadmap.id, title: open.roadmap.title, roadmap: { id: open.roadmap.id, title: open.roadmap.title } }} />{/snippet}
            {#snippet checkin()}<TodayPanel onPick={(s) => void openRoadmap(s.roadmap).then(() => openNode(s.id)).then(() => show(s.id))} />{/snippet}
            {#snippet details(id: string)}
              {@const node = open.roadmap.nodes.find((n) => n.id === id)}
              {#if node}<NodeDrawer {node} learner={learner.get(id)} look={lookOf(learner.get(id), new Set(open.view.frontier ?? []), !open.roadmap.nodes.some((x) => x.parent === id))} nodeTitle={(n) => open.roadmap.nodes.find((x) => x.id === n)?.title ?? n} {onOpenExercise} onClose={() => void openNode(null)} />{/if}
            {/snippet}
          </MapRoute>
        {:else if rm.open.error}<p class="note bad" role="alert">Could not load this roadmap: {rm.open.error} <button type="button" onclick={() => void openRoadmap(rm.openId)}>Try again</button></p>
        {:else}<p class="note">Loading the roadmap…</p>{/if}
      </aside>
    {/if}
  </div>
</div>

{#if menu && graph}
  {@const id = menu.id}
  <MapMenu {graph} {id} own={acts.menuOwn} x={menu.x} y={menu.y} start={menu.start} opener={menu.opener ?? stage?.querySelector('canvas') ?? null} onclose={() => (menu = null)}
    view={{ pinned: !!map.pins[id], pins: Object.keys(map.pins).length, canOpen: graph.children(id).length > 0, canFold: graph.children(id).length > 0, only: filter.only, light, pick: focus.available ? canvas?.pickOffer(id) ?? null : null }}
    actions={{
      details: openCard, openExercise, copy: (i, text, what) => void copyPrompt(i, text, what), deleteExercise,
      link: (i) => void copyItemLink('map', i, graph!.node(i)?.title ?? i),
      focus: (i, act) => void doFocus(i, act), pick: (i) => canvas?.pickItem(i, false),
      mark: (i, to) => { openCard(i); mark(i, to); }, light: (l) => { light = l; },
      only: (i) => { filter = { ...filter, only: i }; }, hide: (i) => { filter = { ...filter, hiddenIds: [...filter.hiddenIds, i] }; },
      openAll: (i) => foldInside(i, true), foldAll: (i) => foldInside(i, false),
      unpin: (i) => map.clearPin(i), unpinAll: () => map.unpinAll(),
      moveTo, removeGuess,
    }} />
{/if}

<style>
  .fact { display: inline-flex; align-items: center; gap: 5px; padding: 4px 9px; font: inherit; color: var(--fg, #d0d0d0); background: none; border: 1px solid var(--edge, #757a80); border-radius: 4px; cursor: pointer; }
  .fact.lead { color: var(--bg, #1e1e1e); font-weight: 600; background: var(--accent, #58a6ff); border-color: transparent; }
  .fact:hover { border-color: var(--accent, #58a6ff); }
  .shown { max-width: 360px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .fact:focus-visible { outline: 2px solid var(--accent, #58a6ff); outline-offset: 1px; }
  .fline { color: var(--dim, #a0a0a0); }
  .map { display: flex; flex-direction: column; gap: 6px; flex: 1 0 auto; }
  .bar { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  /* Only the room the bar has to spare, whatever is in it: a pick moves no button and adds no row. The pick panel has both too. */
  .tally { flex: 1 1 0; min-width: 0; container-type: inline-size; height: 26px; display: flex; gap: 6px; align-items: center; justify-content: flex-end; white-space: nowrap; }
  @container (max-width: 160px) { .tally .word { display: none; } }
  @container (max-width: 110px) { .tally .count { display: none; } }
  @container (max-width: 34px) { .tally button { display: none; } }
  .bar button, .note button { display: inline-flex; align-items: center; gap: 5px; padding: 3px 9px; border: 1px solid var(--line); border-radius: 4px; background: transparent; color: inherit; font: inherit; font-size: 12px; cursor: pointer; }
  .bar button:hover:not(:disabled), .note button:hover { background: var(--hover, rgba(128, 128, 128, 0.15)); }
  .bar button[aria-pressed='true'] { border-color: var(--accent, #58a6ff); }
  .bar button.picking { background: var(--sel, #37414d); }   /* as in the exercise list */
  .bar button:disabled { opacity: 0.5; cursor: default; }
  /* Its height comes from the room left on the page, never from a long side panel. */
  .body { flex: 1 0 280px; min-height: 280px; contain: size; display: flex; border: 1px solid var(--line); border-radius: 6px; overflow: hidden; }
  .stage { flex: 1; min-width: 0; position: relative; }
  .side { overflow: auto; border-left: 1px solid var(--line); width: 340px; max-width: 100%; box-sizing: border-box; flex: none; }
  .side.skills, .side.roadmaps { width: 440px; padding: 10px; box-sizing: border-box; }
  /* The skills list picks its layout by this panel's width, not the page's. */
  .side.skills { container-type: inline-size; }
  .note { margin: 0; padding: 4px 8px; }
  .bad { color: var(--danger, #e5534b); }
</style>
