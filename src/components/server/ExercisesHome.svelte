<script module lang="ts">
  // The list row an exercise was opened from, and how far below the top edge it was.
  let left: { path: string; top: number } | null = null;
  // A day picked on Progress limits the Exercises list to what was practised that day.
  let day = $state<string | null>(null);
</script>

<script lang="ts">
  // Home tab: a menu of pages over every exercise on this server, whichever
  // workspace holds it.
  // Nothing polls. The list loads when the tab is shown, when the server says
  // exercises changed, and on Refresh.
  import { SET_MEANS, STATE_WORDS, doneKind } from '../../lib/learn-words';
  import { tip } from '../../lib/tip';
  import { onDestroy, onMount, setContext, tick, untrack } from 'svelte';
  import ResultActions from './learn/ResultActions.svelte';
  import { looseItem, looseRemote } from '../../lib/item-acts.svelte';
  import { ROW_MENU, type RowMenu } from '../../lib/row-menu';
  import { type HomePage, home, goPage, chooseGroup, viewOf, openFromHome, pageOfHash, exercisesOfNode, setCardDetail, joinHome, loadHome, groupOf, exerciseUrl, twinOf, ago, byDate, clock, dateGroups, dateOf, topicsOf, titleOf, progress, type Topic, forgetExercise, fleet, loadFleet, freshenFleet, remoteCounts, type FleetRow, markExerciseComplete, reopenExercise, type HomeExercise } from '../../lib/exercises-home.svelte';
  import { syncedCopy } from '../../lib/map-actions';
  import DeleteExercisesDialog, { type DeleteRequest } from './DeleteExercisesDialog.svelte';
  import ExerciseProgress from './ExerciseProgress.svelte';
  import ExerciseRowMenu from './ExerciseRowMenu.svelte';
  import LessonCard, { type PrereqLink } from './LessonCard.svelte';
  import TodayPanel from './roadmaps/TodayPanel.svelte';
  import SyncSettings from './SyncSettings.svelte';
  import HostDataSettings from './HostDataSettings.svelte';
  import { hostAsk, HOST_ENTRIES } from '../../lib/host-data.svelte';
  import ArchivedExercises from './ArchivedExercises.svelte';
  import { copyExerciseLink } from '../../lib/exercise-link';
  import { canBeNext, finished, focus, loadFocus, openNext, pausedLast, rowsOf, todayNext, unfinished } from '../../lib/focus.svelte';
  import HomeOthers, { type Other } from './learn/HomeOthers.svelte';
  import HomeProgress from './learn/HomeProgress.svelte';
  import SessionToday from './learn/SessionToday.svelte';
  import { focusHash, itemOfHash } from '../../lib/learn-link';
  import FocusPage from './learn/FocusPage.svelte';
  import SessionPage from './learn/SessionPage.svelte';
  import { emptyFilter, isFiltering, matches, tagCounts, toggleTag, type LearnFilter } from '../../lib/learn-filter';
  import FilterBar from './learn/FilterBar.svelte';
  import Lineage from './learn/Lineage.svelte';
  import { exerciseItem, refreshMaps, topicIdOf } from '../../lib/leads-to.svelte';
  import PlaceBar from './learn/PlaceBar.svelte';
  import ExerciseTree from './learn/ExerciseTree.svelte';
  import PickPanel from './learn/PickPanel.svelte';
  import PickBox from './learn/PickBox.svelte';
  import { finishedIds, leavesUnder, outlineOrder, pickGestures, pickId, picks, selectMode, PICK_KEY } from '../../lib/pick.svelte';
  import { doneHides, hideDone, liftHideDone, setHideDone, unliftHideDone } from '../../lib/hide-setting.svelte';
  import { map } from '../../lib/map-store.svelte';
  import { copiesOf, fleetRowOf, landing, nodeOfSet, place, setPlace } from '../../lib/learn-place.svelte';
  import type { GraphNode } from '../../lib/learning-graph';
  import { goMap, isAway, isRevealed, places, reveal } from '../../lib/reveal-item.svelte';
  import { foldOf, setAllFolds, setFold } from '../../lib/group-folds.svelte';
  import Bounded from './learn/Bounded.svelte';
  import { error as toastError } from '../../lib/toasts.svelte';
  import InfoTip from './learn/InfoTip.svelte';
  import { exerciseRef, lessonText, topicFallback, type TopicMeta } from '../../lib/lesson';
  import ExerciseRow from './learn/ExerciseRow.svelte';
  import { logged, loggedText } from '../../lib/logged-time.svelte';
  import ActivityHeatmap from './learn/ActivityHeatmap.svelte';
  import FocusReport from './learn/FocusReport.svelte';
  import SearchResults from './learn/SearchResults.svelte';
  import SearchStart from './learn/SearchStart.svelte';
  import { search, inMap, typeInMap, typeWords, followAddress, leaveSearch, hashOf, hashOfRow, itemOf, type SearchRow } from '../../lib/learner-search.svelte';
  import AskAgent from './learn/AskAgent.svelte';
  import { activity, learnStreak, type ActivityDay } from '../../lib/activity.svelte';
  import { rm, loadToday, refreshOpen, nodeName, roadmapName, type TodaySuggestion } from '../../lib/roadmaps.svelte';

  import InlineCode from './learn/InlineCode.svelte';

  let { folder, dirtyPaths, onDeleted, onOpenSettings }: {
    folder: string;
    dirtyPaths: string[];
    // This window confirmed the delete, so its unsaved tabs may go too.
    onDeleted: (paths: string[]) => void;
    onOpenSettings: (query?: string) => void;
  } = $props();

  let root = $state<HTMLElement | null>(null);
  const PAGE_TIPS: Partial<Record<HomePage, string>> = {
    home: 'What to do next, and how far you got.', exercises: 'Every exercise, grouped the way you choose.',
    sessions: 'Short lists of exercises you picked to do together.',
  };
  const PAGES: [HomePage, string][] = [['home', 'Home'], ['exercises', 'Exercises'], ['map', 'Map'], ['sessions', 'Focus']];
  let box = $state<HTMLInputElement | null>(null);
  let topH = $state(0);
  // Enter came before the answer to the words in the box: open its first row when it is there.
  let enterWaits = $state(false);
  // The empty box offers a start after a click or `/`, not when the page itself focused it.
  let starting = $state(false);
  function offerStart() {
    starting = true;
    if (!rm.today.data) void loadToday();
  }
  // The reader is editing the words in the box, so `/` is a character. Until then it is the shortcut.
  let editing = false;
  const firstHit = () => root?.querySelector<HTMLElement>('.results .hit');
  $effect(() => {
    if (!enterWaits || home.page !== 'search' || search.answered !== search.words.trim()) return;
    enterWaits = false;
    void tick().then(() => firstHit()?.click());
  });
  function typed() {
    enterWaits = false;
    editing = true;
    if (home.page === 'map') return typeInMap(box!.value);
    places.search = 0;
    typeWords(box!.value);
    if (root) root.scrollTop = 0;
  }
  function searchKeys(e: KeyboardEvent) {
    if (home.page === 'map' && inMap.on && e.target === box && !e.isComposing && (e.key === 'Enter' || e.key === 'Escape')) {
      if (e.key === 'Escape') typeInMap('');
      else inMap.steps += e.shiftKey ? -1 : 1;
      e.preventDefault();
      return;
    }
    if ((home.page !== 'search' && !offer) || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    const inBox = e.target === box;
    const hits = [...(root?.querySelectorAll<HTMLElement>(offer ? '.find .pick' : '.results :is(.hit, .next)') ?? [])];
    const at = hits.indexOf(document.activeElement as HTMLElement);
    if (e.key === 'Escape') {
      if (!offer) { if (search.words) typeWords(''); else leaveSearch(); }
      box?.focus();
      starting = false;
    } else if (e.key === 'ArrowDown' && (inBox || at >= 0)) hits[at + 1]?.focus();
    else if (e.key === 'ArrowUp' && at >= 0) (hits[at - 1] ?? box)?.focus();
    else if (e.key === 'Enter' && inBox && home.page === 'search' && search.words.trim()) enterWaits = true;
    else return;
    e.preventDefault();
  }
  // Runs before the page's own keys. A key meant for a field, a dialog or another pane passes.
  function slash(e: KeyboardEvent) {
    const t = e.target as Element;
    // Shift alone does not count: some keyboards need it to type `/`.
    if (t === box && !['/', 'Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) editing = true;
    const ready = t === box && !e.isComposing && (!box?.value || !editing);
    if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || (t !== document.body && !root?.contains(t))) return;
    if ((!ready && t.closest('input, textarea, select, [contenteditable="true"]')) || document.querySelector('dialog[open], [aria-modal="true"]')) return;
    e.preventDefault();
    e.stopPropagation();
    box?.focus();
    box?.select();
    offerStart();
  }
  function openHit(row: Pick<SearchRow, 'id' | 'open'>, e: MouseEvent) {
    if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    search.opened = row.id;
    search.touched = true;
    const item = itemOf(row);
    // Another workspace: the link itself opens the new tab.
    if (item && !item.inWorkspace) return;
    if (row.open.type === 'remote' && row.open.url) return; // so does one on another host
    e.preventDefault();
    if (row.open.type === 'exercise') { openFromHome(item?.path ?? row.open.path); return; }
    // The page that mounts reads this address.
    const hash = hashOfRow(row);
    history.pushState(null, '', `${location.pathname}${location.search}${hash}`);
    places.map = 0;
    const to = pageOfHash(hash)!;
    home.page = to.page;
    if (to.group) home.group = to.group;
    void focusPage();
  }
  // Without sync there are no other hosts to group by.
  const group = $derived(home.group === 'host' && !fleet.enabled ? 'topic' : home.group);

  // Each page keeps its scroll place. A skill link scrolls to its own panel, so it starts from the top.
  $effect(() => {
    // Read first: an effect that skipped home.page would not run again on Back from a skill.
    const place = places[home.page] ?? 0;
    const y = /[#&]skill=/.test(location.hash) ? 0 : place;
    if (root) root.scrollTop = y;
    untrack(backToRow);
  });
  // An open exercise can narrow the home and moves its row up the list, so the old
  // scroll shows other rows. The row itself goes back to its place on screen.
  const rowTop = (path: string) => {
    const row = root?.querySelector(`.row[data-path="${CSS.escape(path)}"]`);
    return root && row ? row.getBoundingClientRect().top - root.getBoundingClientRect().top : null;
  };
  function backToRow() {
    const now = left && home.page === 'exercises' ? rowTop(left.path) : null;
    if (root && left && now !== null) root.scrollTop += now - left.top;
  }
  // Marks made on a roadmap count as soon as these pages show; the old answer stays up while it loads.
  // The suggestions follow the active session, so a change of it asks again too.
  $effect(() => {
    void (focus.active && focus.sessions[focus.active]?.updatedAt);
    if (home.page === 'home') untrack(() => void loadToday());
  });

  // The old address of Progress: Home with the history open and in view, once its rows are there.
  async function showHistory() {
    home.history = true;
    for (let n = 0; n < 40 && !document.getElementById('home-progress'); n++) await new Promise((r) => setTimeout(r, 100));
    await tick();
    root?.querySelector('#home-progress')?.scrollIntoView({ block: 'start' });
  }

  onMount(() => {
    // A grader run changes the rows, the squares and the open topic's numbers together.
    // A check-in or a mark made elsewhere sends `gmd:map`.
    const todayAgain = () => { if (home.page === 'home' || home.page === 'map') void loadToday(); };
    const on = () => { todayAgain(); void loadHome(folder); void loadFleet(); void activity.load(84); void refreshOpen(); refreshMaps(); };
    void loadFleet();
    void activity.load(84);
    if (rm.openId) void refreshOpen();
    // The address names the page; an empty one reached by Back is Today.
    const fromHash = (ev?: Event) => {
      const item = itemOfHash(location.hash);
      const link = item?.view === 'tree' ? item : null;
      if (link) endOnlyPicks(false);
      else if (parked) parked.linked = null;
      linked = link;
      const to = pageOfHash(location.hash);
      if (to) { home.page = to.page; if (to.group) home.group = to.group; if (to.focus) home.focusId = to.focus; if (to.history) void showHistory(); if (to.at) { setPlace(to.at); if (!history.state?.gmdLanded && !to.at.startsWith('roadmap:')) landing.n++; } if (to.page === 'search') followAddress(); }
      else if (!location.hash && ev) home.page = 'home';
    };
    fromHash();
    // Closing the home cleared its address; Back and a reload need it again.
    if (!location.hash && home.page !== 'home') history.replaceState(history.state, '', home.page === 'search' ? hashOf(search.words) : home.page === 'focus' ? focusHash(home.focusId) : `#view=${viewOf(home.page)}`);
    window.addEventListener('keydown', slash, true);
    window.addEventListener('hashchange', fromHash);
    window.addEventListener('gmd:exercises', on);
    window.addEventListener('gmd:map', todayAgain);
    // Another server or host sends no event here, so a page that comes back in sight asks again.
    const seenAgain = () => { if (document.visibilityState === 'visible') todayAgain(); };
    document.addEventListener('visibilitychange', seenAgain);
    const leaving = (e: Event) => {
      const path = (e as CustomEvent<{ path: string }>).detail.path;
      const top = home.page === 'exercises' ? rowTop(path) : null;
      left = top === null ? null : { path, top };
    };
    window.addEventListener('gmd:open-exercise', leaving);
    // Once the reader moves the page, a late answer must not move it back.
    const moved = () => { left = null; };
    const moves = ['wheel', 'pointerdown', 'keydown'];
    for (const m of moves) root?.addEventListener(m, moved, { passive: true });
    void joinHome(folder).then(tick).then(() => {
      backToRow();
      if (!root || (document.activeElement && document.activeElement !== document.body)) return;
      // Not the search box on the Map: its one-letter keys would be typed there.
      (home.page === 'search' ? box : root.querySelector<HTMLElement>(home.page === 'map' ? 'h1' : '.nextup .go, main input[type=search], h1'))?.focus({ preventScroll: true });
    });
    return () => { window.removeEventListener('keydown', slash, true); window.removeEventListener('gmd:open-exercise', leaving); window.removeEventListener('gmd:exercises', on); window.removeEventListener('gmd:map', todayAgain); document.removeEventListener('visibilitychange', seenAgain); window.removeEventListener('hashchange', fromHash); };
  });

  const counts = $derived.by(() => {
    const n = { progress: 0, new: 0, done: 0, missing: 0 };
    for (const i of home.items) n[groupOf(i)]++;
    return n;
  });
  const remote = $derived(remoteCounts());
  // The server sends newest activity first.
  const resume = $derived(home.items.find((i) => groupOf(i) === 'progress'));
  // With only a few rows the tools are noise, unless something already narrows the list.
  const needTools = $derived(home.items.length > 8 || fleet.enabled || isFiltering(home.filter) || !!day);
  // Once shown they stay until the page changes, so emptying the search box does not remove it.
  let keepTools = $state(false);
  $effect(() => { if (home.page !== 'exercises') keepTools = false; else if (needTools) keepTools = true; });
  const tools = $derived(needTools || keepTools);
  const mixed = $derived(home.items.some((i) => i.inWorkspace) && home.items.some((i) => !i.inWorkspace));
  // What the filters let through; `shown` is that without what `Hide done` hides.
  const passing = $derived.by(() => {
    const own = listedIds ? home.items.filter((i) => listedIds.has(`ex:${i.topic}/${i.name}`)) : home.items;
    const onDay = dayPaths ? own.filter((i) => dayPaths.has(i.dir ?? i.path)) : own;
    if (!tools) return onDay;
    const rows = onDay.filter((i) => (!home.hereOnly || !mixed || i.inWorkspace) && matches(home.filter, learnItem(i)));
    if (home.sort === 'created') return byDate(rows, 'created');
    return home.sort === 'name' ? rows.sort((a, b) => a.name.localeCompare(b.name) || a.topic.localeCompare(b.topic)) : rows;
  });
  const hides = $derived(doneHides());
  let onlyPicks = $state(false);   // `Show only picked` is on
  const shown = $derived(onlyPicks ? passing.filter((i) => picks.ids.has(pickId(i))) : hides ? passing.filter((i) => !hides(pickId(i))) : passing);
  let cleared = $state(false);   // a filter was dropped to bring an item on screen
  const filtered = () => !!day || !!listed || home.hereOnly || JSON.stringify(home.filter) !== JSON.stringify(emptyFilter());
  const clear = () => { home.filter = emptyFilter(); home.hereOnly = false; day = null; listSession = ''; };
  // By map: the filter as a test on the graph's exercises.
  const shownPaths = $derived(new Set(passing.map((i) => i.path)));
  // A link to a roadmap keeps the list to the exercises of its steps; a link to a set opens and marks it.
  let linked = $state<{ roadmap?: string; set?: string } | null>(null);
  // `Show only picked`: the filter is put aside, so nothing else has to know, and comes back when it ends.
  let parked: { filter: LearnFilter; hereOnly: boolean; day: string | null; listSession: string; linked: typeof linked } | null = null;
  function startOnlyPicks() {
    parked = { filter: home.filter, hereOnly: home.hereOnly, day, listSession, linked };
    clear();
    linked = null;
    cleared = false;
    onlyPicks = true;
  }
  // Without `giveBack` where another filter is asked for: the old one would come back over it.
  function endOnlyPicks(giveBack = true) {
    const back = parked;
    parked = null;
    onlyPicks = false;
    if (back && giveBack) ({ filter: home.filter, hereOnly: home.hereOnly, day, listSession, linked } = back);
  }
  $effect(() => { if (onlyPicks && (!picks.ids.size || home.page !== 'exercises')) untrack(() => endOnlyPicks()); });
  onDestroy(() => endOnlyPicks());
  const route = $derived(linked?.roadmap && home.page === 'exercises' && group === 'tree' ? map.graph?.node(`roadmap:${linked.roadmap}`) ?? null : null);
  const routeIds = $derived(route ? new Set(map.graph!.nodes.filter((n) => n.kind === 'exercise' && map.graph!.routesOf(n.id).some((r) => r.roadmap === route.id || r.roadmap === linked?.roadmap)).map((n) => n.id)) : null);
  const linkedSet = $derived(home.page === 'exercises' && group === 'topic' ? linked?.set : undefined);
  $effect(() => {
    if (!linkedSet) return;
    if (!map.graph) { untrack(() => { if (!map.loaded && !map.loading) void map.refresh(folder); }); return; }
    const own = nodeOfSet(map.graph, linkedSet);
    if (own) untrack(() => setPlace(own));
  });
  const clearRoute = () => { linked = null; history.replaceState(history.state, '', `${location.pathname}${location.search}#view=tree`); };
  const keepNode = (n: GraphNode) => {
    if (routeIds && !routeIds.has(n.id)) return false;
    if (!filtered()) return true;
    if (n.copies?.some((c) => !c.host && c.path && shownPaths.has(c.path))) return true;
    const { here, away } = copiesOf(n);
    const row = !here && away && !day && !home.hereOnly ? fleetRowOf(away) : undefined;
    return !!row && matches(home.filter, fleetItem(row));
  };
  // For a typed rule: how many of these the list does not show, and which of the two hides them.
  const keepsId = (id: string) => { const n = map.graph?.node(id); return !n || keepNode(n); };
  const dated = $derived(group === 'created' || group === 'updated' ? group : null);
  const elsewhere = (ids: readonly string[]) => ids.filter(isElsewhere).length;
  const hiddenByFilter = (ids: readonly string[]) => (filtered() || routeIds ? ids.filter((id) => !isElsewhere(id) && !keepsId(id)).length : 0);
  const ruleHideDone = $derived(hides ? { hidden: (ids: readonly string[]) => ids.filter((id) => hides(id) && !isElsewhere(id) && keepsId(id)).length, show: () => setHideDone(false) } : undefined);
  const routeCount = $derived(routeIds ? map.graph!.nodes.filter((n) => routeIds.has(n.id) && keepNode(n) && !hides?.(n.id)).length : 0);
  // The rows read the skill map on their own, so both are asked again.
  const retry = () => { void map.refresh(folder); refreshMaps(); };
  // With the sync service down there is no skill to place anything under.
  const noSkillMap = $derived(!!map.graph && map.missing.length > 0 && !map.graph.nodes.some((n) => n.kind === 'skill'));
  // The tree also lists what only another host has.
  const treeCount = $derived(group === 'tree' && map.graph ? map.graph.nodes.filter((n) => n.kind === 'exercise' && (onlyPicks ? onlyPicked(n) : keepNode(n) && !hides?.(n.id))).length : null);
  const treeHasAny = $derived(group === 'tree' && (map.loading || !!map.graph?.nodes.some((n) => n.kind === 'exercise')));
  const treeEmpty = $derived(group === 'tree' && !!map.graph && filtered() && !map.graph.nodes.some((n) => n.kind === 'exercise' && keepNode(n)));
  $effect(() => { if (home.page === 'exercises' && (group === 'tree' || picks.showing || hideDone.on)) untrack(() => { if (!map.loaded && !map.loading) void map.refresh(folder); }); });
  // Exercises have no due review: progress maps to `learning`.
  const LEARN_STATE = { progress: 'learning', new: 'new', done: 'done', missing: 'missing' } as const;
  const learnItem = (i: HomeExercise) => ({
    text: `${i.name} ${i.topic} ${home.topicMeta[i.topicPath]?.title ?? ''} ${i.projectName} ${i.project} ${i.task ?? ''} ${lessonText(i.lesson)}`,
    tags: i.lesson?.tags ?? [], state: LEARN_STATE[groupOf(i)],
  });
  // The topic's own meta from the server, else what its lessons say.
  function metaOf(t: Topic): TopicMeta {
    const own = home.topicMeta[t.path];
    const fb = topicFallback(t.rows.map((r) => r.lesson));
    return { title: own?.title, about: own?.about, tags: own?.tags?.length ? own.tags : fb.tags, origin: own?.origin ?? fb.origin };
  }
  const pickTag = (t: string) => (home.filter = { ...home.filter, tags: toggleTag(home.filter.tags, t) });
  // The pressed control went away with its page: the focus moves to the new heading.
  async function focusPage() {
    await tick();
    if (!document.activeElement || document.activeElement === document.body) root?.querySelector<HTMLElement>('h1')?.focus({ preventScroll: true });
  }
  // A pick on Progress replaces every other filter, so nothing hides rows unseen.
  function showPicked(filter: LearnFilter, onDay: string | null = null) {
    endOnlyPicks(false);
    listSession = pickedSession?.id ?? '';
    home.filter = filter;
    home.hereOnly = false;
    day = onDay;
    places.exercises = 0;
    goPage('exercises', 'topic');
    if (shown.length < passing.length) liftHideDone();
    said = `${shown.length + away.length} ${shown.length + away.length === 1 ? 'exercise' : 'exercises'}${onDay ? ` practised on ${onDay}` : ' listed'}`;
    void focusPage();
  }
  const RECENT_MS = 14 * 86_400_000;
  const historyOn = $derived(home.page === 'home' && home.history);
  const openSessions = $derived(historyOn ? unfinished() : []);
  const lateSessions = $derived(historyOn ? finished().filter((s) => Date.now() - Date.parse(s.endedAt!) < RECENT_MS) : []);
  // The session Progress is narrowed to, and the one the Exercises list came with from there. Neither is stored.
  let onlySession = $state('');
  let listSession = $state('');
  const pickedSession = $derived([...openSessions, ...lateSessions].find((s) => s.id === onlySession) ?? null);
  const listed = $derived(listSession ? focus.sessions[listSession] ?? null : null);
  const listedIds = $derived(listed ? new Set(listed.items) : null);
  const idOfPath = (path: string) => `ex:${path.split('/').slice(-2).join('/')}`;
  // Study minutes belong to a day, not to an exercise, so one session's squares have none.
  const practice = $derived.by(() => {
    const data = activity.data;
    if (!data || !pickedSession) return data;
    const ids = new Set(pickedSession.items);
    const exercises = data.exercises.filter((e) => ids.has(idOfPath(e.path)));
    const days = new Map<string, ActivityDay>();
    for (const e of exercises) {
      for (const [d, [tries, passes]] of Object.entries(e.byDay)) {
        const sum = days.get(d) ?? { d, tries: 0, passes: 0, minutes: 0 };
        days.set(d, { ...sum, tries: sum.tries + tries, passes: sum.passes + passes });
      }
    }
    return { ...data, exercises, days: [...days.values()] };
  });
  const pathsOn = (d: string) => new Set((activity.data?.exercises ?? []).filter((e) => e.byDay[d] && (!listedIds || listedIds.has(idOfPath(e.path)))).map((e) => e.path));
  // The day picked on Progress that the list has nothing for.
  let emptyDay = $state<string | null>(null);
  // The topic or tag picked there that no listed exercise matches.
  let emptyPick = $state('');
  $effect(() => { if (historyOn) logged.follow(); });
  const timeInWeeks = $derived.by(() => {
    const from = new Date(); from.setDate(from.getDate() - ((from.getDay() + 6) % 7) - 77); // the heatmap's first Monday
    const first = from.toLocaleDateString('sv');
    return Object.entries(logged.days).reduce((sum, [d, ms]) => (d >= first ? sum + ms : sum), 0);
  });
  $effect(() => { if (!historyOn) { emptyDay = null; emptyPick = ''; } });
  function pickName(name: string, filter: LearnFilter) {
    emptyDay = null; emptyPick = '';
    if (home.items.some((i) => (!pickedSession || pickedSession.items.includes(`ex:${i.topic}/${i.name}`)) && matches(filter, learnItem(i)))) showPicked(filter);
    else emptyPick = name;
  }
  function pickDay(d: string) {
    emptyPick = '';
    const paths = new Set((practice?.exercises ?? []).filter((e) => e.byDay[d]).map((e) => e.path));
    if (home.items.some((i) => paths.has(i.dir ?? i.path))) showPicked(emptyFilter(), d);
    else emptyDay = d;
  }
  const GROUPS = [['progress', STATE_WORDS.progress.word], ['new', STATE_WORDS.new.word], ['done', STATE_WORDS.done.word], ['missing', STATE_WORDS.missing.word]] as const;
  const stateWord = (i: HomeExercise) => STATE_WORDS[i.state === 'done' && !i.missing ? doneKind(i.byHand) : groupOf(i)].word;
  const setTitle = (path: string, name: string) => home.topicMeta[path]?.title ?? titleOf(name);
  // The streak is the Today panel's (check-in saved or exercise passed), once /api/today answered.
  const prog = $derived.by(() => {
    const p = progress();
    if (!rm.today.data) return p;
    const s = learnStreak(rm.today.data, activity.data);
    return { ...p, streak: s.streak, keptToday: s.keptToday, best: Math.max(p.best, s.streak) };
  });
  // A suggested topic counts only with an exercise to open: a review opens one that is done, the rest one that is not.
  const offers = $derived((rm.today.data?.suggested ?? []).map((s) => ({ s, item: exercisesOfNode(s.id).find((i) => i.state !== 'done' || s.why.startsWith('review')) }))
    .flatMap(({ s, item }) => (item ? [{ s, item }] : [])));
  const next = $derived(offers[0]?.s ?? null);
  $effect(() => { if (['home', 'search', 'exercises'].includes(home.page) && !focus.loaded) untrack(() => void loadFocus()); });
  const activeSession = $derived(focus.active && !focus.deleting[focus.active] ? focus.sessions[focus.active] ?? null : null);
  const onHome = $derived(home.page === 'home' && focus.loaded);
  const todaySession = $derived(onHome ? activeSession : null);
  const paused = $derived(onHome && !activeSession && home.loaded ? pausedLast() : null);
  const todayRows = $derived(todaySession ? rowsOf(todaySession) : []);
  // Resume makes the paused session active and opens its next exercise; the browser can refuse the new tab.
  let resumeBlocked = $state<{ url: string; title: string } | null>(null);
  async function resumePaused(id: string) { resumeBlocked = await openNext(id, () => home.page === 'home'); }
  const sessionNext = $derived(todaySession ? todayNext(todaySession.id, todayRows) : null);
  const nextExercise = $derived(offers[0]?.item);
  const isNew = $derived(!home.items.some((i) => i.state === 'done' || groupOf(i) === 'progress'));
  // Without an active session: the last unfinished exercise, else the top topic's, else a first one for a new learner.
  const main = $derived.by((): { item: HomeExercise; reason: string } | null => {
    if (todaySession) return null;
    if (resume) return { item: resume, reason: resume.lastActivity ? `You last worked on it ${ago(resume.lastActivity)}.` : 'You started it and have not passed it yet.' };
    if (offers.length) return { item: offers[0].item, reason: reasonOf(offers[0]) };
    // The list has the newest files first, so the first of a set is found by its number.
    const first = isNew ? home.items.filter((i) => i.inWorkspace && groupOf(i) === 'new').sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }))[0] : undefined;
    return first ? { item: first, reason: 'A first exercise to start with.' } : null;
  });
  // The server's reason speaks of a topic. Here the row is an exercise, so the reason names the topic instead.
  function reasonOf({ s, item }: { s: TodaySuggestion; item: HomeExercise }): string {
    const topic = nodeName(s.roadmap, s.id);
    if (s.why.startsWith('review')) return `You passed it before, and a review of ${topic} is due.`;
    if (rm.today.data?.checkin?.plan?.includes(s.id)) return `${topic} is in your plan for today.`;
    const state = groupOf(item) === 'progress' ? 'You started it and have not passed it yet.' : 'Not started yet.';
    return topic.toLowerCase() === titleOf(item.name).toLowerCase() ? state : `${state} It trains ${topic}.`;
  }
  // At most two, never the main card's exercise, and none without a reason.
  const others = $derived.by(() => {
    const ids = new Set(todaySession?.items);
    const idOf = (i: HomeExercise) => `ex:${i.topic}/${i.name}`;
    const seen = new Set([main?.item ? idOf(main.item) : sessionNext?.id ?? '']);
    const list: Other[] = offers.map(({ s, item }) => ({ item, reason: reasonOf({ s, item }), outside: !!todaySession && (s.outsideFocus ?? !ids.has(idOf(item))) }));
    // Everything in the session that can be opened comes before anything outside it.
    const inSession: Other[] = todayRows.filter((r) => r.here && canBeNext(r)).map((r) => ({ item: r.here!, outside: false,
      reason: r.state !== 'progress' ? 'Also in this session, not started yet.' : r.here!.lastActivity ? `Also in this session. You last worked on it ${ago(r.here!.lastActivity)}.` : 'Also in this session, started and not passed yet.' }));
    const firstOutside = list.findIndex((o) => o.outside);
    list.splice(firstOutside < 0 ? list.length : firstOutside, 0, ...inSession);
    if (resume?.lastActivity) list.push({ item: resume, reason: `You last worked on it ${ago(resume.lastActivity)}.`, outside: !!todaySession && !ids.has(idOf(resume)) });
    return list.filter(({ item }) => !seen.has(idOf(item)) && seen.add(idOf(item))).slice(0, 2);
  });
  const recent = $derived(home.items.filter((i) => i.lastActivity && groupOf(i) !== 'missing' && i !== nextExercise)
    .sort((a, b) => b.lastActivity!.localeCompare(a.lastActivity!)).slice(0, 3));
  const offer = $derived(starting && !inMap.on && (home.page !== 'search' || !search.words) && !!(next || recent.length));
  async function openStep(s: TodaySuggestion) {
    places.map = 0;
    goMap({ roadmap: s.roadmap, node: s.id });
    void focusPage();
  }
  // Something asked for one exercise or topic: show the list that holds it, then scroll to it and mark it.
  // Declared after the scroll-restore effect, so this scroll is the one that stays.
  $effect(() => {
    const want = reveal.waiting;
    if (want && root && home.page === 'exercises' && home.loaded) untrack(() => void land(want));
  });
  async function land(want: { kind: 'exercise' | 'topic'; id: string }) {
    const away = isAway(want.id);
    const find = () => home.items.find((i) => (want.kind === 'topic' ? i.topicPath : i.path) === want.id || (want.kind === 'exercise' && i.dir === want.id));
    // A new exercise may not be in the list yet.
    if (!away && !find()) await loadHome(folder, true);
    if (reveal.waiting !== want) return;
    const item = away ? undefined : find();
    endOnlyPicks();
    cleared = filtered();
    clear();
    left = null;
    const holder = groupHolding(want.id, item);
    if (holder) setFold(group, holder, true);
    const id = item && want.kind === 'exercise' ? item.path : want.id;
    reveal.at = { kind: want.kind, id };
    reveal.waiting = null;
    await tick();
    const q = CSS.escape(id);
    const onScreen = () => root?.querySelector<HTMLElement>(want.kind === 'exercise' ? `.row[data-id="${q}"]` : `[data-topic="${q}"]`);
    let el = onScreen();
    if (!el && hideDone.on) {
      liftHideDone();
      await tick();
      el = onScreen();
      if (!el) unliftHideDone();
    }
    if (!el) {
      reveal.at = null;
      toastError(`This ${want.kind} is not in the list.`, [], { key: 'reveal' });
      return;
    }
    el.scrollIntoView({ block: want.kind === 'exercise' ? 'center' : 'start' });
    el.querySelector<HTMLElement>('.title, .fold')?.focus({ preventScroll: true });
    said = `Showing ${titleOf(item ? (want.kind === 'topic' ? item.topic : item.name) : (el.querySelector('.title')?.textContent ?? ''))}`;
  }
  // A mark set on a map shows on the chips when the list comes back.
  $effect(() => { if (home.page === 'exercises') untrack(refreshMaps); });
  const dayPaths = $derived(day && activity.data ? pathsOn(day) : null);
  // A filter hides rows, never progress: order, count and trophy are the whole topic's.
  const topics = $derived.by(() => {
    const listed = new Map(topicsOf(shown).map((t) => [t.path, t]));
    return topicsOf(home.items).flatMap(({ path, done, total }) => {
      const t = listed.get(path);
      return t ? [{ ...t, done, total }] : [];
    });
  });
  const passingSets = $derived(new Map(topicsOf(passing).map((t) => [t.path, t])));
  // A link to a set that `Hide done` hides. Once per link, so the button still works after it.
  let liftedFor: typeof linked = null;
  $effect(() => {
    if (!linkedSet || !home.loaded || liftedFor === linked) return;
    if (topics.some((t) => t.name === linkedSet)) { if (map.loaded) liftedFor = linked; return; }
    if (![...passingSets.values()].some((t) => t.name === linkedSet)) return;
    liftedFor = linked;
    untrack(liftHideDone);
  });
  const filtering = $derived(isFiltering(home.filter) || !!dayPaths || !!listed);
  // While a filter is on, every group with a match starts open. What is closed then is not
  // remembered, and a new filter starts over.
  const narrowed = $derived(filtering || onlyPicks || home.hereOnly);
  const narrowKey = $derived(JSON.stringify([home.filter, day, listSession, onlyPicks, home.hereOnly, group]));
  let closedNow = $state<{ key: string; shut: string[] }>({ key: '', shut: [] });
  const shutNow = $derived(closedNow.key === narrowKey ? closedNow.shut : []);
  // The keys and the size of what the view draws. By map folds its own lines.
  const groupKeys = $derived.by((): string[] => {
    if (group === 'host') return hostGroups.map(([name]) => name);
    if (dated) return datedGroups.map((g) => g.key);
    if (group === 'state') return stateGroups.map((g) => g.key);
    return [...topics.map((t) => t.path), ...awaySets.map(([key]) => key), ...(shown.some((i) => i.missing) ? ['missing'] : [])];
  });
  const rowCount = $derived.by(() => (group === 'host' ? hostRows.length : shown.length + away.length));
  // Sets start closed. Any other view starts closed only when it is long.
  const startsOpen = $derived(group !== 'topic' && group !== 'tree' && (groupKeys.length < 2 || rowCount <= 30));
  const isOpen = (key: string) => (narrowed ? !shutNow.includes(key) : foldOf(group, key) ?? startsOpen);
  function fold(key: string) {
    const open = !isOpen(key);
    if (!narrowed) setFold(group, key, open);
    else closedNow = { key: narrowKey, shut: open ? shutNow.filter((k) => k !== key) : [...shutNow, key] };
  }
  // By map keeps its own branches.
  let tree = $state<ExerciseTree>();
  const canFold = (open: boolean) => (group === 'tree' && tree ? tree.canFold(open) : groupKeys.some((key) => isOpen(key) !== open));
  function foldAll(open: boolean) {
    if (group === 'tree' && tree) { tree.foldAll(open); return; }
    if (!narrowed) setAllFolds(group, open);
    else closedNow = { key: narrowKey, shut: open ? [] : groupKeys };
  }
  // A link to a set opens it, also when it was closed on an earlier visit.
  $effect(() => {
    const name = linkedSet;
    if (!name || !home.loaded) return;
    untrack(() => { const t = topicsOf(home.items).find((x) => x.name === name); if (t) setFold('topic', t.path, true); });
  });
  // The group of this view that holds an exercise or a set, so a reveal can open it first.
  function groupHolding(id: string, item?: HomeExercise): string | undefined {
    const from = item ? undefined : (group === 'host' ? hostAll : awayAll).find((e) => exerciseItem(undefined, e).id === id || topicIdOf(e) === id);
    if (group === 'host') return item ? '' : from && (from.local ? '' : from.hostName);
    if (dated) return dateGroups<HomeExercise | AwayItem>(item ? [item] : from ? [awayItem(from)] : [], dated)[0]?.key;
    if (group === 'state') return item ? groupOf(item) : from && awayState(from);
    return item ? (item.missing ? 'missing' : item.topicPath) : from && awaySetKey(from);
  }
  const sorted = (rows: HomeExercise[]) => (home.sort === 'name' ? rows : home.sort === 'created' ? byDate(rows, 'created') : [...rows].sort((a, b) => Number(a.state === 'done') - Number(b.state === 'done')));
  // task.md opens with "Concept: ..."; the label on every line says nothing.
  const concept = (i: HomeExercise) => i.task?.replace(/^Concept:\s*/i, '') ?? '';
  const facts = (i: HomeExercise) => [
    i.firstTry ? '⚡ first check' : i.tries ? `${i.tries} check${i.tries > 1 ? 's' : ''}` : '',
    i.chats.length ? `${i.chats.length} chat${i.chats.length > 1 ? 's' : ''}` : '',
    i.doneAt ? `finished ${ago(i.doneAt)}` : groupOf(i) === 'progress' ? `opened ${ago(i.lastActivity)}` : '',
  ].filter(Boolean).join(', ');
  const topicDone = $derived.by(() => {
    const m = new Map<string, [number, number]>();
    for (const i of home.items) {
      const t = m.get(i.topicPath) ?? [0, 0];
      m.set(i.topicPath, [t[0] + Number(i.state === 'done'), t[1] + 1]);
    }
    return m;
  });

  const openHere = (item: HomeExercise) => openFromHome(item.path);

  // A prerequisite naming `NN-slug` looks in the same topic folder; `topic/NN-slug`
  // looks for that topic in the same project, the same dated folder first.
  function prereqOf(i: HomeExercise): (ref: string) => PrereqLink | null {
    return (ref) => {
      const r = exerciseRef(ref);
      if (!r) return null;
      const parent = i.topicPath.replace(/\/[^/]+$/, '');
      const hits = home.items.filter((o) => !o.missing && o.name === r.name && (r.topic ? o.topic === r.topic && o.project === i.project : o.topicPath === i.topicPath));
      const hit = hits.find((o) => o.topicPath.startsWith(`${parent}/`)) ?? hits[0];
      if (!hit) return null;
      return { title: `${r.topic ? `${setTitle(hit.topicPath, hit.topic)}: ` : ''}${titleOf(hit.name)}`, done: hit.state === 'done', ...(hit.inWorkspace ? { open: () => openHere(hit) } : { href: exerciseUrl(hit) }) };
    };
  }

  let asking = $state<DeleteRequest | null>(null);
  let said = $state('');
  const ask = (rows: HomeExercise[], onlyDone = false) => { said = ''; asking = { target: { paths: rows.map((r) => r.path) }, rows, onlyDone }; };
  // From the Map: the dialog also says whether a synced copy stays, and the Map stays in view.
  let toMap: ((deleted: string[]) => void) | null = null;
  const askFromMap = (path: string, answer: (deleted: string[]) => void) => {
    toMap = answer;
    asking = { target: { paths: [path] }, rows: home.items.filter((i) => i.path === path), onlyDone: false, synced: syncedCopy(path) };
  };
  const askTopic = (i: HomeExercise) => {
    said = '';
    asking = { target: { topicPath: i.topicPath }, rows: home.items.filter((o) => o.topicPath === i.topicPath), onlyDone: false };
  };

  // Rows that go take the focus with them: it moves to the row that follows.
  async function afterRemoval(gone: string[], message: string) {
    const order = [...(root?.querySelectorAll<HTMLElement>('.row') ?? [])].map((r) => r.dataset.path!);
    const next = order.slice(order.indexOf(gone[0])).find((p) => !gone.includes(p));
    await loadHome(folder);
    await tick();
    said = message;
    const row = next && root?.querySelector<HTMLElement>(`.row[data-path="${CSS.escape(next)}"] .acts :is(button, a)`);
    (row || root?.querySelector<HTMLElement>('h1'))?.focus();
  }
  function closed(deleted: string[]) {
    asking = null;
    const answer = toMap;
    toMap = null;
    if (!deleted.length) return answer?.(deleted);
    onDeleted(deleted);
    if (answer) return void loadHome(folder).finally(() => answer(deleted));
    void afterRemoval(deleted, `${deleted.length} exercise${deleted.length > 1 ? 's' : ''} deleted`);
  }
  // The row moves when its state changes, and the menu that had the focus is gone.
  async function afterMark(path: string, message: string) {
    await loadHome(folder);
    await tick();
    said = message;
    (root?.querySelector<HTMLElement>(`.row[data-path="${CSS.escape(path)}"] .acts :is(button, a)`) || root?.querySelector<HTMLElement>('h1'))?.focus();
  }
  async function act(work: Promise<unknown>, done: () => unknown) {
    try { await work; await done(); } catch (e) { home.error = String((e as Error)?.message ?? e); }
  }
  // Right-click any exercise row: the Map's menu, with what this page's ⋯ button adds.
  let itemMenu = $state<ReturnType<typeof ResultActions>>();
  const openItem = (i: HomeExercise) => (i.inWorkspace ? openHere(i) : window.open(exerciseUrl(i), '_blank'));
  const MENU_HAS = /^(Copy link|Delete…|Undo marked done|Mark done without checking)$/;   // the menu has its own entry for an item on the Map
  const ROW_ICONS: Record<string, string> = { 'Open in this window': 'window', 'Copy link': 'link', 'Undo marked done': 'discard', 'Mark done without checking': 'check' };
  const rowMenu: RowMenu = (e, { item, remote, node }) => {
    const own = item ?? (remote ? home.items.find((i) => (remote.host ?? fleet.host) === fleet.host && (i.path === remote.path || i.path === remote.clientPath)) : undefined);
    const extra = own ? actions(own).filter((a) => a.label !== 'Show on Map').map((a) => ({ ...a, icon: ROW_ICONS[a.label] ?? 'trash', loose: MENU_HAS.test(a.label) })) : [];
    const id = node ?? pickId(own ?? remote!);
    void itemMenu?.openFor((g) => g?.resolve(id) ?? null, e, () => (own ? looseItem(own, openItem) : remote ? looseRemote(remote) : { title: id, open: null, newTab: null, path: null }), extra);
  };
  setContext(ROW_MENU, rowMenu);
  const deleteSetLabel = (title: string) => (/^set\b/i.test(title) ? `Delete ${title}…` : `Delete set ${title}…`);
  const actions = (i: HomeExercise) => [
    ...(i.inWorkspace ? [] : [{ label: 'Open in this window', run: () => openHere(i) }]),
    ...(i.state === 'done' ? [] : [{ label: 'Mark done without checking', tip: 'It counts as done, but not as passed.', run: () => void act(markExerciseComplete(i.path), () => afterMark(i.path, `${titleOf(i.name)} marked done. It does not count as passed.`)) }]),
    ...(i.state === 'done' && i.byHand ? [{ label: 'Undo marked done', run: () => void act(reopenExercise(i.path), () => afterMark(i.path, `${titleOf(i.name)} is no longer marked done`)) }] : []),
    { label: 'Show on Map', run: () => { goMap({ item: i.path }); void focusPage(); } },
    { label: 'Copy link', run: () => void copyExerciseLink(i.path, { full: twinOf(i), item: i }) },
    { label: 'Delete…', danger: true, run: () => ask([i]) },
    { label: deleteSetLabel(setTitle(i.topicPath, i.topic)), danger: true, run: () => askTopic(i) },
  ];

  // By host: this host's rows (Local) and every other host's, from the sync store.
  type HostRow = FleetRow & { local: boolean; hostName: string };
  const HOST_LEARN = { new: 'new', attempted: 'learning', done: 'done' } as const;
  const hostAll = $derived<HostRow[]>([
    ...fleet.local.map((e) => ({ ...e, local: true, hostName: fleet.host })),
    ...fleet.exercises.map((e) => ({ ...e, local: false, hostName: e.host ?? '?' })),
  ]);
  const hostTags = $derived(tagCounts(hostAll.map((e) => ({ tags: e.lesson?.tags ?? [] }))));
  const fleetItem = (e: FleetRow, host = e.host ?? '') => ({ text: `${e.name} ${e.topic} ${host} ${e.summary} ${lessonText(e.lesson)}`, tags: e.lesson?.tags ?? [], state: HOST_LEARN[e.state] });
  const hostRows = $derived.by(() => {
    const key = fleet.hostSort === 'created' ? 'createdAt' : 'updatedAt';
    return hostAll
      .filter((e) => matches(home.filter, fleetItem(e, e.hostName)) && (onlyPicks ? picks.ids.has(pickId(e)) : !hides?.(pickId(e))))
      .sort((a, b) => (b[key] ?? '').localeCompare(a[key] ?? '') || pickId(a).localeCompare(pickId(b)));   // equal dates: one fixed order, or a reload swaps rows
  });
  const hostGroups = $derived.by(() => {
    if (!fleet.groupByHost) return [['', hostRows]] as [string, HostRow[]][];
    const m = new Map<string, HostRow[]>();
    for (const r of hostRows) m.set(r.local ? '' : r.hostName, [...(m.get(r.local ? '' : r.hostName) ?? []), r]);
    return [...m].sort(([a], [b]) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)));
  });

  // Other computers' exercises in By topic, By state and by date. Apart from `passing` and
  // `shown`, so counts, Next, delete and move never see them.
  const awayAll = $derived(fleet.enabled ? hostAll.filter((e) => !e.local && !e.localDeleted && !e.standIn?.here && e.hostName !== fleet.host) : []);
  const tagList = $derived(tagCounts([...home.items, ...awayAll].map((i) => ({ tags: i.lesson?.tags ?? [] }))));
  // What By topic, by state and by date can draw, whatever the filter.
  const ownIds = $derived(group === 'topic' || group === 'state' || dated ? new Set([...home.items, ...awayAll].map(pickId)) : null);
  const isElsewhere = (id: string) => !!ownIds && !ownIds.has(id);
  const awayPassing = $derived(day || home.hereOnly ? [] : awayAll.filter((e) => (!listedIds || listedIds.has(pickId(e))) && matches(home.filter, fleetItem(e, e.hostName))));
  const away = $derived(awayPassing.filter((e) => (onlyPicks ? picks.ids.has(pickId(e)) : !hides?.(pickId(e)))));
  type AwayItem = { path: string; name: string; topic: string; createdAt: string | null; lastActivity: string | null; away: HostRow };
  const awayItem = (e: HostRow): AwayItem => ({ path: `${e.hostName}~${e.id}`, name: e.name, topic: e.topic, createdAt: e.createdAt, lastActivity: e.updatedAt, away: e });
  // This host's rows keep their order; each row from elsewhere goes in by the Sort choice.
  function withAway(own: HomeExercise[], others: HostRow[]): (HomeExercise | AwayItem)[] {
    if (!others.length) return own;
    const all = [...own, ...others.map(awayItem)];
    if (home.sort === 'name') return all.sort((a, b) => a.name.localeCompare(b.name) || a.topic.localeCompare(b.topic) || a.path.localeCompare(b.path));
    return byDate(all, home.sort === 'created' ? 'created' : 'updated');
  }
  const awayState = (e: HostRow) => (e.state === 'attempted' ? 'progress' : e.state);
  const awaySetKey = (e: HostRow) => `away:${e.hostName}/${e.topic}`;
  const awaySets = $derived.by(() => {
    const sets = new Map<string, HostRow[]>();
    for (const i of withAway([], away)) if ('away' in i) sets.set(awaySetKey(i.away), [...(sets.get(awaySetKey(i.away)) ?? []), i.away]);
    return [...sets];
  });
  const datedGroups = $derived(dated ? dateGroups([...shown, ...away.map(awayItem)], dated) : []);
  const stateGroups = $derived(group !== 'state' ? [] : GROUPS.flatMap(([key, title]) => {
    const own = shown.filter((i) => groupOf(i) === key);
    const rows = withAway(own, away.filter((e) => awayState(e) === key));
    return rows.length ? [{ key, title, own, rows }] : [];
  }));
  const doneIn = (rows: (HomeExercise | AwayItem)[]) => rows.filter((i) => ('away' in i ? i.away.state : groupOf(i)) === 'done').length;
  // Coming back to the browser tab, or to one of the pages that list them.
  $effect(() => { if (home.page === 'exercises' || home.page === 'search') untrack(freshenFleet); });
  onMount(() => {
    const back = () => { if (!document.hidden) freshenFleet(); };
    // And once a minute while one of them stays on screen.
    const poll = setInterval(() => { if (home.page === 'exercises' || home.page === 'search') back(); }, 60_000);
    document.addEventListener('visibilitychange', back);
    return () => { clearInterval(poll); document.removeEventListener('visibilitychange', back); };
  });

  // Nothing is on screen, and only because of `Hide done`.
  const allHidden = $derived.by(() => {
    if (!hides) return false;
    if (group === 'host') return !hostRows.length && hostAll.some((e) => matches(home.filter, fleetItem(e, e.hostName)));
    if (group !== 'tree' || !map.graph) return passing.length + awayPassing.length > 0 && !shown.length && !away.length;
    const inTree = map.graph.nodes.filter((n) => n.kind === 'exercise' && !n.archived && keepNode(n));
    return inTree.length > 0 && inTree.every((n) => hides(n.id));
  });

  // Picking: what a parent takes (only what the filter lets through), and the list's order.
  const treeKeep = $derived(filtered() || routeIds ? keepNode : null);
  // Apart from `treeKeep`: a tick on a parent still takes everything in it, not only what is picked.
  const onlyPicked = (n: GraphNode) => picks.ids.has(n.id) && (!treeKeep || treeKeep(n));
  // None of the picks is in this grouping.
  const noPickHere = $derived(onlyPicks && !(group === 'host' ? hostRows.length : group === 'tree' && map.graph ? map.graph.nodes.some((n) => n.kind === 'exercise' && onlyPicked(n)) : shown.length + away.length));
  const leavesOf = (key: string): string[] => {
    if (dated) return (dateGroups([...passing, ...awayPassing.map(awayItem)], dated).find((g) => g.key === key)?.rows ?? []).flatMap((i) => ('away' in i ? [pickId(i.away)] : i.missing ? [] : [pickId(i)]));
    if (group === 'topic' || !map.graph) {
      const t = passingSets.get(key);
      const gone = filtered() ? [] : (map.graph?.nodes ?? []).filter((n) => n.archived && t && n.id.startsWith(`ex:${t.name}/`)).map((n) => n.id);
      return [...(t?.rows ?? []).filter((i) => !i.missing).map(pickId), ...gone];
    }
    const all = leavesUnder(map.graph, key);
    return treeKeep ? all.filter((id) => treeKeep(map.graph!.node(id)!)) : all;
  };
  const idOf = (i: HomeExercise | AwayItem) => pickId('away' in i ? i.away : i);
  const listOrder = (): string[] => {
    const graph = map.graph;
    if (group === 'host') return hostGroups.flatMap(([, rows]) => rows.map(pickId));
    if (group === 'tree' && graph) return outlineOrder(graph);
    if (dated) return byDate([...home.items, ...awayAll.map(awayItem)], dated).map(idOf);
    if (group === 'state') return GROUPS.flatMap(([key]) => withAway(home.items.filter((i) => groupOf(i) === key), awayAll.filter((e) => awayState(e) === key)).map(idOf));
    return [...topicsOf(home.items).flatMap((t) => sorted(t.rows).map(pickId)), ...awaySets.flatMap(([, rows]) => rows.map(pickId))];
  };
</script>

{#snippet groupHead(key: string, title: string, total: number, done: number)}
  <h2 tabindex="-1"><button type="button" class="fold" aria-expanded={isOpen(key)} onclick={() => fold(key)}>
    <span class="chev" aria-hidden="true">{isOpen(key) ? '▾' : '▸'}</span><b class="gname" {title}>{title}</b>
    <span class="count">{total} {total === 1 ? 'exercise' : 'exercises'}, {done} done</span></button></h2>

{/snippet}

{#snippet hostRow(e: HostRow, by: string)}
  <ExerciseRow remote={e} local={e.local} pickable fold={home.cardDetail}>
    {#snippet where()}{#if group !== 'host' || !fleet.groupByHost}<span class="hbadge" class:local={e.local}>{e.local ? 'This host' : e.hostName}</span> {/if}{titleOf(e.topic)} · {ago(by === 'created' ? e.createdAt : e.updatedAt)}{/snippet}
    {#if e.lesson}<LessonCard lesson={e.lesson} shown={e.summary ?? ''} created={e.createdAt} onTag={pickTag} activeTags={home.filter.tags} detail="full" />{/if}
  </ExerciseRow>
{/snippet}

{#snippet refresh()}
  <button type="button" disabled={home.loading} use:tip={'Looks again for new exercises and progress, here and on your other computers.'} onclick={() => { void loadHome(folder, true); void loadFleet(); void activity.load(84); void refreshOpen(); }}>{home.loading ? 'Loading…' : 'Refresh'}</button>
{/snippet}

{#snippet hostView()}
  {#each hostGroups as [name, rows] (name)}
    <section data-host={name}>
      {#if fleet.groupByHost}<div class="head">{@render groupHead(name, name === '' ? `This host (${fleet.host})` : name, rows.length, rows.filter((e) => e.state === 'done').length)}</div>{/if}
      {#if !fleet.groupByHost || isOpen(name)}<ul>
        {#each rows as e (`${e.hostName}~${e.id}`)}
          <li>
            {@render hostRow(e, fleet.hostSort)}
          </li>
        {/each}
      </ul>{/if}
    </section>
  {/each}
  {#if !hostAll.length}<p class="empty">This list shows the exercises on all your computers, and there are none yet. Ask your coding agent to make one.</p>{/if}
{/snippet}

{#snippet open(i: HomeExercise, label: string, cls: string)}
  {#if i.inWorkspace}
    <button type="button" class={cls} aria-label="{label} {titleOf(i.name)}" onclick={() => openHere(i)}>{label}</button>
  {:else}
    <a class="btn {cls}" href={exerciseUrl(i)} target="_blank" aria-label="{label} {titleOf(i.name)} in {i.projectName}, new tab" title="Opens {i.projectName} in a new tab">{label} ↗</a>
  {/if}
{/snippet}

{#snippet anyRow(i: HomeExercise | AwayItem)}
  {#if 'away' in i}<li>{@render hostRow(i.away, dated ?? home.sort)}</li>{:else}{@render row(i, true)}{/if}
{/snippet}

{#snippet row(i: HomeExercise, withTopic: boolean)}
  {@const t = topicDone.get(i.topicPath)}
  <li>
    <ExerciseRow item={i} here={withTopic && i.inWorkspace} pickable fold={home.cardDetail}>
      {#snippet where()}{#if withTopic}{setTitle(i.topicPath, i.topic)} <span use:tip={`${t?.[0]} of ${t?.[1]} exercises in this set are done.`}>{t?.[0]}/{t?.[1]}</span> · {i.projectName}{i.inWorkspace ? ' (open now)' : ''}{' · '}{/if}{dated ? (dateOf(i, dated) ? `${dated} ${clock(dateOf(i, dated))}` : '') : facts(i) || ago(i.lastActivity)}{#if !i.inWorkspace} · other workspace{/if}{#if i.missing} · {i.path}{/if}{/snippet}
      {#snippet menu()}
        {#if i.missing}<button type="button" class="small" aria-label="Forget {titleOf(i.name)}" title="Its folder is gone. Remove it from this list." onclick={() => void act(forgetExercise(i.path), () => afterRemoval([i.path], `${titleOf(i.name)} forgotten`))}>Forget</button>
        {:else}<ExerciseRowMenu name={titleOf(i.name)} items={actions(i)} />{/if}
      {/snippet}
      {#if !i.missing && i.lesson}
        <LessonCard lesson={i.lesson} fallback={concept(i)} shown={i.summary ?? ''} prereq={prereqOf(i)} onTag={pickTag} activeTags={home.filter.tags} detail="full" />
      {:else if !i.missing && concept(i) && concept(i) !== i.summary}<small class="concept" title={concept(i)}>{concept(i)}</small>{/if}
    </ExerciseRow>
  </li>
{/snippet}

{#snippet fullHistory()}
      {#if home.items.length || remote.total}<div class="progwrap" class:nodays={!!activity.data}><ExerciseProgress p={prog} done={counts.done + remote.done} total={home.items.length - counts.missing + remote.total} /></div>{/if}
      {#if activity.data && practice}
        <section class="activity" aria-label="Practice activity">
          <div class="head"><h2>Practice, last 12 weeks <InfoTip label="Practice" text="One square per day. The darker the square, the more checks you ran and passed that day. A day with only logged time has the lightest colour. Click a day to list the exercises you practised on it." /></h2>{#if timeInWeeks && !pickedSession}<span class="muted">{loggedText(timeInWeeks)}</span>{/if}</div>
          {#if openSessions.length || lateSessions.length}
            <p class="only"><label>Show <select value={pickedSession?.id ?? ''} onchange={(e) => { onlySession = e.currentTarget.value; emptyDay = null; emptyPick = ''; }}>
              <option value="">All practice</option>
              {#each [...openSessions, ...lateSessions] as s (s.id)}<option value={s.id}>{s.title}</option>{/each}
            </select></label></p>
          {/if}
          <ActivityHeatmap days={practice.days} selected={emptyDay} onPick={pickDay} logged={pickedSession ? {} : logged.days} />
          {#if emptyDay}<p class="daynote" role="status">{practice.exercises.some((e) => e.byDay[emptyDay!]) ? `The exercises you practised on ${emptyDay} are no longer in the list.` : !pickedSession && logged.days[emptyDay] ? `${loggedText(logged.days[emptyDay])} on ${emptyDay}. No checks on this host that day.` : `No exercise practised on this host on ${emptyDay}. Practice on another host does not show here.`}</p>{/if}
          {#if emptyPick}<p class="daynote" role="status">The exercises you practised for {emptyPick} are no longer in the list.</p>{/if}
          <FocusReport data={practice} setName={(folder) => setTitle(home.items.find((i) => i.topic === folder)?.topicPath ?? '', folder)} onTopic={(topic) => pickName(topic, { ...emptyFilter(), q: topic })} onTag={(tag) => pickName(tag, { ...emptyFilter(), tags: [tag] })} />
        </section>
      {:else if activity.error}<p class="notice bad" role="alert">Could not load your practice: {activity.error} <button type="button" onclick={() => void activity.load(84)}>Try again</button></p>{/if}
{/snippet}

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="home" class:onmap={home.page === 'map'} bind:this={root} style:--menu-h={topH ? `${topH}px` : undefined} onkeydown={searchKeys} onscroll={() => { if (root) places[home.page] = root.scrollTop; }}>
  <div class="top" bind:offsetHeight={topH}>
  <nav aria-label="Learning pages">
    {#each PAGES as [page, label] (page)}
      <button type="button" aria-current={home.page === page || (page === 'sessions' && home.page === 'focus') ? 'page' : undefined} use:tip={PAGE_TIPS[page]} onclick={() => goPage(page)}>{label}</button>
    {/each}
  </nav>
  <ExerciseRowMenu name="exercises on this host" items={[{ label: 'Sync between your computers', run: () => goPage('sync') }, ...HOST_ENTRIES.map(([part, label]) => ({ label, run: () => { hostAsk.part = part; goPage('sync'); } }))]} />
  <div class="find" role="search" onfocusout={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) starting = false; }}>
    <input type="search" bind:this={box} value={home.page === 'search' || (home.page === 'map' && inMap.on) ? search.words : ''} oninput={typed} onclick={() => { editing = true; offerStart(); }}
      onblur={() => { if (document.activeElement !== box) editing = false; }} aria-label="Search exercises, topics and skills" placeholder="Search all exercises, roadmaps and skills ( / )" autocomplete="off" spellcheck="false" />
    {#if offer}<SearchStart next={nextExercise} step={next ? { name: nodeName(next.roadmap, next.id), place: roadmapName(next.roadmap) } : null} {recent} onStep={() => next && void openStep(next)} onPick={() => (starting = false)} />{/if}
  </div>
  </div>
  <main class:list={home.page === 'exercises'} class:wide={home.page === 'map' || (home.page === 'exercises' && group === 'host')}>
    {#if home.page !== 'map' && (home.page !== 'home' || place.at)}<PlaceBar view={home.page === 'exercises' ? 'list' : 'page'} {folder} working={home.page !== 'home' && !(home.page === 'focus' && home.focusId === focus.active)} />{/if}
    <header>
      <h1 tabindex="-1" class:sr={home.page === 'exercises' || home.page === 'home'}>{home.page === 'focus' ? (focus.sessions[home.focusId]?.title ?? 'Focus session') : (PAGES.find(([page]) => page === home.page)?.[1] ?? (home.page === 'sync' ? 'Sync' : 'Search'))}</h1>
      {#if home.page !== 'search' && home.page !== 'exercises' && home.page !== 'home'}{@render refresh()}{/if}
    </header>

    {#if home.error && (home.page === 'home' || home.page === 'exercises')}
      <p class="notice bad" role="alert">Could not load the list: {home.error} <button type="button" onclick={() => void loadHome(folder)}>Try again</button></p>
    {/if}
    {#if home.grader && !home.grader.ok && home.items.length && (home.page === 'home' || home.page === 'exercises')}
      <p class="notice">{home.grader.reason ?? `"${home.grader.command}" was not found on the server.`} You can still open, run and mark exercises done yourself. <button type="button" onclick={() => onOpenSettings()}>Open setting</button></p>
    {/if}
    {#if home.partial && home.page === 'exercises'}
      <details class="notice slim"><summary>Some folders were not scanned, so exercises on this host may be missing.</summary>
        <p>Looking through every folder here would take too long, so the scan stopped before the end. To see exercises from the other folders, open a smaller folder that holds them.</p></details>
    {/if}
    <div class="sr" aria-live="polite">{said}</div>

    {#snippet pausedLine()}
          {#if paused}<div class="acts muted"><span>Paused focus session: <a href={focusHash(paused.id)}>{paused.title}</a></span>
            <button type="button" aria-label="Resume {paused.title}" title="Makes this session active and opens its next exercise." onclick={() => void resumePaused(paused.id)}>Resume</button></div>{/if}
          {#if resumeBlocked}<p role="alert">The browser blocked the new tab. <a href={resumeBlocked.url} target="_blank" rel="noopener">Open {resumeBlocked.title}</a></p>{/if}
    {/snippet}
    {#if home.page === 'focus'}<SessionPage id={home.focusId} {folder} />{/if}
    {#if home.page === 'sessions'}<FocusPage {folder} />{/if}
    {#if home.page === 'search'}<SearchResults {folder} onDelete={askFromMap} onLeave={() => void focusPage()} onOpenExercise={openItem} onOpen={openHit} onSettings={() => onOpenSettings('search by meaning')} />{/if}
    {#if home.page === 'home'}
      {#if todaySession}<SessionToday session={todaySession} rows={todayRows} next={sessionNext} />
      {:else if main}
        <section class="nextup" aria-label="Do this next">
          <div class="muted">{main.item === resume ? 'Continue' : 'Do this next'}</div>
          <strong class="big">{titleOf(main.item.name)}</strong>
          <div class="muted">{setTitle(main.item.topicPath, main.item.topic)}. {main.reason}</div>
          <div class="acts">{@render open(main.item, main.item === resume ? 'Continue' : 'Open', 'go')}
            {#if focus.available}<button type="button" onclick={() => goPage('sessions')}>Choose a focus</button>{/if}</div>
          {@render pausedLine()}
        </section>
      <!-- Waits for both answers, so a card for a new learner does not flash up first. -->
      {:else if home.loaded && (rm.today.data || rm.today.error) && (focus.loaded || focus.error)}
        <section class="nextup" aria-label="Do this next">
          <p>{home.items.length ? 'Nothing is waiting for you. Pick a topic on the Map.' : 'No exercises yet. Your coding agent makes them: copy a prompt below, or pick a topic on the Map.'}</p>
          <button type="button" class="go" onclick={() => { goPage('map'); void focusPage(); }}>Open the Map</button>
          {@render pausedLine()}
        </section>
      {/if}
      <HomeOthers {others} onOpen={openItem} />
      <TodayPanel />
      {#if home.items.length || remote.total}<HomeProgress p={prog} days={activity.data?.days ?? []} working={home.items.filter((i) => groupOf(i) === 'progress').length} bind:open={home.history} history={fullHistory} />{/if}
      <!-- The prompt names the session; without one, the suggested topic. -->
      <AskAgent topic={activeSession?.title ?? (next ? nodeName(next.roadmap, next.id) : undefined)} />
    {:else if home.page === 'exercises'}
      {#if home.loaded && !home.error && !home.items.length && group !== 'host' && !treeHasAny && (!fleet.enabled || fleet.loaded)}
        {#if !awayAll.length}
          <p class="empty"><strong>No exercises yet</strong><br />This page lists small tasks that your coding agent makes for you. Copy a prompt below and paste it to your agent.</p>
          <AskAgent />
        {:else if group === 'tree' && map.graph}
          <p class="empty"><strong>No exercises on this host</strong><br />Your other computers have {awayAll.length}. <button type="button" onclick={() => chooseGroup('host')}>Show them by host</button></p>
        {/if}
      {/if}
      <div class="bar">
        <span class="seg" role="group" aria-label="Group by">
          <button type="button" aria-pressed={group === 'tree'} use:tip={'Follows your Map: domain, area, skill, topic, then exercises.'} onclick={() => chooseGroup('tree')}>By map</button>
          <button type="button" aria-pressed={group === 'topic'} use:tip={SET_MEANS} onclick={() => chooseGroup('topic')}>By set</button>
          <button type="button" aria-pressed={group === 'state'} use:tip={'Splits the list by how far you got: in progress, not started, done.'} onclick={() => chooseGroup('state')}>By state</button>
          <button type="button" aria-pressed={group === 'created'} use:tip={'Newest first, by the day each exercise was made.'} onclick={() => chooseGroup('created')}>By created</button>
          <button type="button" aria-pressed={group === 'updated'} use:tip={'Latest first, by the day you last opened, changed or checked each exercise. A new one counts from when it was made.'} onclick={() => chooseGroup('updated')}>By updated</button>
          {#if fleet.enabled}<button type="button" aria-pressed={group === 'host'} use:tip={'Shows the exercises on all your computers, this one and the others.'} onclick={() => chooseGroup('host')}>By host</button>{/if}
        </span>
        {#if focus.available}<button type="button" class:picking={picks.on} aria-pressed={picks.on} title="{picks.on ? 'Stop picking with a plain click' : 'Pick exercises for a focus session'} ({PICK_KEY} click, Shift click and x also pick)" onclick={() => selectMode(!picks.on)}><span class="codicon codicon-checklist" aria-hidden="true"></span> Select</button>{/if}
        <button type="button" class:picking={hideDone.on} aria-pressed={hideDone.on} use:tip={'Hides what is done, skipped or archived. What you picked stays. Select mode remembers its own choice.'} onclick={() => setHideDone(!hideDone.on)}><span class="codicon codicon-eye-closed" aria-hidden="true"></span> Hide done</button>
        {#if tools}
          {#if group !== 'tree'}<span class="seg" role="group" aria-label="Cards">
            <button type="button" class="small" aria-pressed={home.cardDetail === 'compact'} use:tip={'Two lines for each exercise. The arrow on a row opens its details.'} onclick={() => setCardDetail('compact')}>Compact</button>
            <button type="button" class="small" aria-pressed={home.cardDetail === 'full'} use:tip={'Opens the details of every exercise.'} onclick={() => setCardDetail('full')}>Full</button>
          </span><InfoTip label="Cards" text="Compact shows two lines for each exercise, and the arrow on a row opens its details. Full opens the details of every exercise." />{/if}
          {#if group !== 'host'}
            {#if group !== 'tree' && !dated}<select aria-label="Sort" use:tip={'The order of the rows inside each group.'} bind:value={home.sort}><option value="recent">Recently updated</option><option value="created">Recently created</option><option value="name">Name</option></select>{/if}
            {#if mixed}<label><input type="checkbox" bind:checked={home.hereOnly} /> This workspace only</label>{/if}
          {:else}
            <label><input type="checkbox" bind:checked={fleet.groupByHost} /> Group by host</label>
            <select aria-label="Sort hosts list" use:tip={'Newest first, by your last progress or by when the exercise was made.'} bind:value={fleet.hostSort}><option value="updated">Last progress</option><option value="created">Created</option></select>
          {/if}
          {#if group === 'tree' && map.graph ? !!tree : (group !== 'host' || fleet.groupByHost) && groupKeys.length}<span class="seg" role="group" aria-label="Groups">
            <button type="button" class="small" aria-label="Expand all" use:tip={'Expand all groups'} disabled={!canFold(true)} onclick={() => foldAll(true)}><span class="codicon codicon-expand-all" aria-hidden="true"></span></button>
            <button type="button" class="small" aria-label="Collapse all" use:tip={'Collapse all groups'} disabled={!canFold(false)} onclick={() => foldAll(false)}><span class="codicon codicon-collapse-all" aria-hidden="true"></span></button>
          </span>{/if}
          {@render refresh()}
          <div class="fwrap"><FilterBar explain bind:filter={home.filter} tags={group === 'host' ? hostTags : tagList} matchCount={group === 'host' ? hostRows.length : routeIds ? routeCount : treeCount ?? shown.length + away.length} colorBy={null} states={['all', 'new', 'learning', 'done']} searchLabel="Filter exercises" placeholder="Filter this list" /></div>
        {:else}{@render refresh()}{/if}
      </div>
      {#if cleared && !filtered()}<p class="daypill said" role="status">Filter cleared to show this item.</p>{/if}
      {#if hideDone.lifted}<p class="daypill said" role="status">Hide done turned off to show this item.</p>{/if}
      {#if listed && group !== 'host'}<p class="daypill">Only exercises in the focus session {listed.title} <button type="button" class="small" onclick={() => (listSession = '')}>Clear</button></p>{/if}
      {#if dayPaths && group !== 'host'}<p class="daypill">Showing {shown.length} {shown.length === 1 ? 'exercise' : 'exercises'} practised on {day} <button type="button" class="small" onclick={() => (day = null)}>Clear</button></p>{/if}
      {#if noPickHere}<p class="empty">None of your picks is in this grouping{filtered() ? ' with this filter' : ''}.</p>
      {:else if onlyPicks}<!-- the picks are on screen -->
      {:else if allHidden}<p class="empty">Nothing left to do here: every exercise is done, skipped or archived. <button type="button" onclick={() => setHideDone(false)}>Show them</button></p>
      {:else if group === 'host' ? hostAll.length && !hostRows.length : group === 'tree' && map.graph ? treeEmpty : home.items.length + awayAll.length && !shown.length && !away.length}<p class="empty">No exercise matches this filter. Clear it to see the whole list. <button type="button" onclick={clear}>Clear filters</button></p>{/if}

      {#if route}<p class="daypill" role="status">Showing roadmap {route.title}{routeIds?.size ? '' : '. Its steps have no exercises yet'} <button type="button" class="small" onclick={clearRoute}>Clear</button></p>
      {:else if linkedSet && home.loaded && !topicsOf(home.items).some((t) => t.name === linkedSet)}<p class="daypill" role="status">The exercise set "{linkedSet}" is no longer here. It may have been renamed or removed.</p>{/if}
      {#if group !== 'tree' || !map.graph}
      {#if fleet.error}<p class="notice"><span title={fleet.error}>Your other computers could not be reached, so this list may be incomplete. Your work here is saved.</span> <button type="button" class="small" disabled={map.loading} onclick={retry}>Try again</button></p>{/if}
      {/if}
      <div use:pickGestures={leavesOf}>
      {#if group === 'host'}
        {@render hostView()}
      {:else if group === 'tree' && map.graph}
        {#if noSkillMap}<p class="daypill" role="status">Your skill map could not be loaded, so exercises have no place yet. <button type="button" class="small" disabled={map.loading} onclick={retry}>Try again</button></p>{/if}
        <ExerciseTree bind:this={tree} graph={map.graph} keep={onlyPicks ? onlyPicked : treeKeep} leaves={leavesOf} onclear={(what) => { if (onlyPicks) endOnlyPicks(); if (what === 'route') linked = null; else { cleared = true; clear(); } }} />
      {:else if group === 'tree' && !map.loaded}
        <div class="treewait" role="status" aria-label="Loading the outline"><i></i><i></i><i></i></div>
      {:else if group === 'topic' || group === 'tree'}
      {#if group === 'tree'}<p class="daypill" role="status">The Map could not be loaded, so exercises are listed by set. <button type="button" class="small" disabled={map.loading} onclick={() => void map.refresh(folder)}>Retry</button></p>{/if}
      {#each topics as t (t.path)}
        {@const open_ = isOpen(t.path)}
        {@const meta = metaOf(t)}
        <section class="topicbox" class:here={t.inWorkspace} class:won={t.done === t.total} class:revealed={isRevealed('topic', t.path) || linkedSet === t.name} data-topic={t.path}>
          <div class="thead" data-pick-parent={t.path}>
            {#if picks.showing}<PickBox leaves={() => leavesOf(t.path)} folded={!open_} name={meta.title ?? titleOf(t.name)} />{/if}
            <h2><button type="button" class="fold" aria-expanded={open_} onclick={() => fold(t.path)}>
              <span class="chev" aria-hidden="true">{open_ ? '▾' : '▸'}</span>
              <span class="tname" title={meta.title ?? titleOf(t.name)}><b>{meta.title ?? titleOf(t.name)}</b>{#if t.done === t.total}<span class="muted"> 🏆 Set done</span>{/if}
                 <small>{t.projectName}{t.inWorkspace ? ' (open now)' : ''}, {ago(t.lastActivity)}</small></span>
            </button></h2>
            <span class="meter" role="progressbar" aria-label="{meta.title ?? titleOf(t.name)} progress" aria-valuemin="0" aria-valuemax={t.total} aria-valuenow={t.done}>
              {#each t.rows as i (i.path)}<i class={groupOf(i)} title="{titleOf(i.name)}: {stateWord(i)}"></i>{/each}
            </span>
            {#if hides}
              {@const left = t.rows.filter((i) => !finishedIds().has(pickId(i))).length}
              {@const held = t.rows.filter((i) => picks.ids.has(pickId(i))).length}
              <span class="count" use:tip={held ? `${left} left, ${held} picked` : `${left} left to do`}>{left} left</span>
            {:else}<span class="count" use:tip={`${t.done} of ${t.total} exercises in this set are done.`}>{t.done}/{t.total}</span>{/if}
            {#if t.next}{@render open(t.next, groupOf(t.next) === 'progress' ? 'Continue' : t.done ? 'Next' : 'Start', '')}{/if}
          </div>
          {#if open_}<div class="tabout"><Bounded max={110}>
          {#if meta.about || meta.tags?.length || meta.origin}
            <div class="tmeta">
              {#if meta.about}<p class="about">{meta.about}</p>{/if}
              {#if meta.tags?.length}<div class="tchips">{#each meta.tags as tag (tag)}<button type="button" class="tchip" aria-pressed={home.filter.tags.includes(tag)} onclick={() => pickTag(tag)}>{tag}</button>{/each}</div>{/if}
              {#if meta.origin && (meta.origin.project || meta.origin.repo)}
                <small class="muted" title={meta.origin.story ?? ''}>From {meta.origin.project ?? ''}{#if meta.origin.repo}{meta.origin.project ? ', ' : ''}<a href="https://github.com/{meta.origin.repo}" target="_blank" rel="noopener noreferrer">{meta.origin.repo}</a>{/if}</small>
              {/if}
            </div>
          {/if}
          <div class="tleads"><Lineage item={{ kind: 'topic', id: t.path }} /></div>
          </Bounded></div>{/if}
          {#if open_}
            <ul>{#each sorted(t.rows) as i (i.path)}{@render row(i, false)}{/each}</ul>
          {/if}
        </section>
      {/each}
      {#each awaySets as [key, rows] (key)}
        {@const open_ = isOpen(key)}
        <section class="topicbox" data-away={key}>
          <div class="thead">
            <h2><button type="button" class="fold" aria-expanded={open_} onclick={() => fold(key)}>
              <span class="chev" aria-hidden="true">{open_ ? '▾' : '▸'}</span>
              <span class="tname" title={titleOf(rows[0].topic)}><b>{titleOf(rows[0].topic)}</b> <span class="hbadge">{rows[0].hostName}</span></span>
            </button></h2>
            <span class="count" use:tip={`${rows.filter((e) => e.state === 'done').length} of ${rows.length} exercises in this set are done.`}>{rows.filter((e) => e.state === 'done').length}/{rows.length}</span>
          </div>
          {#if open_}<ul>{#each rows as e (e.id)}<li>{@render hostRow(e, home.sort)}</li>{/each}</ul>{/if}
        </section>
      {/each}
      {@const lost = shown.filter((i) => i.missing)}
      {#if lost.length}
        <section data-group="missing">
          <div class="head">{@render groupHead('missing', 'Not available', lost.length, doneIn(lost))}</div>
          {#if isOpen('missing')}<p class="muted">Their folders are gone from this host. Forget removes only the entry in this list.</p>
          <ul>{#each lost as i (i.path)}{@render row(i, true)}{/each}</ul>{/if}
        </section>
      {/if}
      {:else if dated}
      {#each datedGroups as g (g.key)}
        <section data-group={g.key}>
          <div class="head dated" data-pick-parent={g.key}>
            {#if picks.showing}<PickBox leaves={() => leavesOf(g.key)} folded={!isOpen(g.key)} name={g.title} />{/if}
            {@render groupHead(g.key, g.title, g.rows.length, doneIn(g.rows))}
          </div>
          {#if isOpen(g.key)}<ul>{#each g.rows as i (i.path)}{@render anyRow(i)}{/each}</ul>{/if}
        </section>
      {/each}
      {:else}
    {#each stateGroups as { key, title, own, rows } (key)}
        <section data-group={key}>
          <div class="head">
            {@render groupHead(key, title, rows.length, doneIn(rows))}
            {#if key === 'done' && own.length}
              {@const all = `Delete all ${own.length} done${own.length < rows.length ? ' on this host' : ''}…`}
              <button type="button" class="small wipe" aria-label={all} use:tip={all} onclick={() => ask(own, true)}><span class="codicon codicon-trash" aria-hidden="true"></span><span class="wtext">{all}</span></button>
            {/if}
          </div>
          {#if isOpen(key)}<ul>
            {#each rows as i (i.path)}
              {@render anyRow(i)}
            {/each}
          </ul>{/if}
        </section>
    {/each}
    {/if}
      </div>
      {#if group !== 'host' && !hideDone.on && !onlyPicks}<ArchivedExercises />{/if}
      {#if focus.available}<PickPanel only={onlyPicks} ononly={() => (onlyPicks ? endOnlyPicks() : startOnlyPicks())} order={listOrder} filterOn={filtered()} {hiddenByFilter} {elsewhere} hideDone={ruleHideDone} />{/if}
    {:else if home.page === 'map'}
      <!-- Its own chunk, so the other pages do not wait for the canvas. -->
      {#await import('./learn/MapView.svelte')}<p class="empty">Loading the Map…</p>
      {:then { default: MapView }}<MapView {folder} onDelete={askFromMap} onOpenExercise={(i) => (i.inWorkspace ? openHere(i) : window.open(exerciseUrl(i), '_blank'))} />
      {:catch}<p class="empty" role="alert">Could not load the Map. Reload the page to try again.</p>{/await}
    {/if}
    <!-- Hidden, not removed, so half-typed settings survive a look at another page. -->
    <div hidden={home.page !== 'sync'}><SyncSettings /><HostDataSettings answers active={home.page === 'sync'} onChanged={() => void loadHome(folder, true)} /></div>
  </main>
</div>
<ResultActions bind:this={itemMenu} {folder} onDelete={askFromMap} onLeave={() => void focusPage()} onOpenExercise={openItem} />
{#if asking}<DeleteExercisesDialog request={asking} {dirtyPaths} onclose={closed} />{/if}

<style>
  .treewait i { display: block; width: 220px; height: 10px; margin: 14px 4px; border-radius: 4px; background: var(--line, #383838); }
  .home {
    --menu-h: 40px; scroll-padding-top: calc(var(--menu-h) + 8px);
    --bg: #1e1e1e; --fg: #d0d0d0; --dim: #a0a0a0; --line: #383838; --ctl: #2a2c2e; --edge: #757a80; --hover: #272a2c; --accent: #58a6ff; --warm: #e58520; --bad: #f48771;
    position: relative; height: 100%; overflow: auto; background: var(--bg); color: var(--fg); font-size: 13px; line-height: 1.5; color-scheme: dark; container-type: inline-size;
  }
  /* Above the row menus and the graph card, below the narrow roadmap drawer. */
  .top { position: sticky; top: 0; z-index: 6; display: flex; flex-wrap: wrap; align-items: center; padding: 0 24px; gap: 0 12px; background: var(--bg); border-bottom: 1px solid var(--line); }
  nav { display: flex; flex: 1 1 auto; gap: 4px; align-items: stretch; height: 39px; background: var(--bg); }
  .find { position: relative; flex: 0 1 440px; margin: 6px 0; } .find input { box-sizing: border-box; width: 100%; font: inherit; background: var(--ctl); color: inherit; border: 1px solid var(--edge); border-radius: 4px; padding: 4px 8px; }
  .find input:focus-visible { outline: 2px solid var(--accent); outline-offset: -1px; }
  nav button { border: 0; border-bottom: 2px solid transparent; border-radius: 0; background: none; color: var(--dim); padding: 0 12px; }
  nav button:hover { color: var(--fg); } nav button[aria-current=page] { color: var(--fg); border-bottom-color: var(--accent); font-weight: 600; }
  nav button:focus-visible { outline-offset: -2px; }
  main { max-width: 900px; margin: 0 auto; padding: 24px; } main.wide { max-width: 1200px; }
  /* The Map takes the height that is left, so the page does not scroll around it. */
  .home.onmap { display: flex; flex-direction: column; } .onmap .top { flex: none; }
  .onmap main { flex: 1 0 auto; display: flex; flex-direction: column; box-sizing: border-box; width: 100%; max-width: 1248px; }
  header { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
  h1 { font-size: 20px; margin: 0; } h1:focus, h2:focus { outline: none; }
  h2 { font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--dim); margin: 22px 0 4px; }
  .head { display: flex; justify-content: space-between; align-items: flex-end; margin: 22px 0 4px; } .head.dated { justify-content: flex-start; align-items: center; gap: 8px; } .head h2 { margin: 0; } .small { font-size: 12px; padding: 1px 8px; }
  p { margin: 8px 0; } ul { list-style: none; margin: 0; padding: 0; }
  .muted { color: var(--dim); } .big { font-size: 16px; }
  .only { margin: 0 0 10px; } .only select { max-width: 320px; padding: 4px 8px; font: inherit; color: inherit; background: var(--ctl); border: 1px solid var(--edge); border-radius: 4px; }
  .nodays :global(.tile.days) { display: none; }
  .nextup { border: 1px solid var(--accent); border-radius: 6px; padding: 14px; margin: 16px 0; overflow-wrap: anywhere; } .nextup.calm { border-color: var(--line); } .nextup .go, .nextup .gap { margin-top: 6px; } .nextup .alt { margin-top: 10px; }
  .nextup .acts { display: flex; flex-wrap: wrap; gap: 8px; margin: 8px 0; align-items: center; } .nextup .acts .go { margin-top: 0; } .daynote { color: var(--dim); }
  .daypill { display: flex; gap: 8px; align-items: center; font-size: 12px; color: var(--dim); }
  .said { position: sticky; top: var(--menu-h, 48px); z-index: 5; padding: 6px 0; background: var(--bg); } /* the list scrolls to the item, so the line stays in view */
  .card { border: 1px solid var(--line); border-radius: 6px; padding: 14px; margin: 16px 0; overflow-wrap: anywhere; } .card > :global(.lineage) { margin: 8px 0 10px; }
  .bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 16px; } .bar label { display: flex; gap: 5px; align-items: center; }
  .bar select { font: inherit; background: var(--ctl); color: inherit; border: 1px solid var(--edge); border-radius: 4px; padding: 4px 8px; }
  .fwrap { flex-basis: 100%; min-width: 0; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .notice { border: 1px solid var(--line); border-left: 3px solid var(--warm); border-radius: 4px; padding: 8px 10px; } .notice.bad { border-left-color: var(--bad); }
  .empty { text-align: center; padding: 48px 0; color: var(--dim); }
  .concept { font-size: 12px; color: var(--dim); overflow: hidden; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; white-space: normal; }
  .topicbox { margin-top: 10px; border: 1px solid var(--line); border-left: 3px solid var(--line); border-radius: 6px; } .topicbox.here { border-left-color: var(--accent); } .topicbox.won { border-left-color: #3fb950; }
  .thead h2 { display: flex; flex: 1; min-width: 0; margin: 0; font: inherit; color: inherit; text-transform: none; letter-spacing: 0; } .thead { display: flex; gap: 12px; align-items: center; padding: 8px 10px 8px 4px; } .fold { display: flex; gap: 8px; align-items: center; flex: 1; min-width: 0; border: 0; background: none; text-align: left; white-space: normal; padding: 2px 6px; }
  .tname { min-width: 0; overflow-wrap: anywhere; } .tname b { font-size: 14px; } .tname small { display: block; color: var(--dim); font-size: 12px; } .chev { color: var(--dim); width: 10px; }
  .meter { display: flex; flex-wrap: wrap; gap: 3px; width: 150px; justify-content: flex-end; } .meter i { width: 10px; height: 10px; border-radius: 2px; box-shadow: inset 0 0 0 1px #7d848b; } .meter :is(.done, .progress) { box-shadow: none; } .meter .done { background: #3fb950; } .meter .progress { background: var(--warm); }
  .count { min-width: 34px; white-space: nowrap; text-align: right; font-variant-numeric: tabular-nums; color: var(--dim); } .upnext { padding: 0 12px 8px 28px; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .tmeta { padding: 0 12px 8px 28px; } .about { margin: 0 0 4px; font-size: 12px; color: var(--dim); }
  .tchips { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 2px; } .tchip { font-size: 11px; padding: 0 7px; border-radius: 9px; } .tchip[aria-pressed=true] { border-color: var(--accent); color: var(--accent); }
  .topicbox.revealed { outline: 2px solid var(--accent); outline-offset: 1px; }
  .topicbox, .home :global(.row) { scroll-margin: calc(var(--menu-h, 0px) + 12px) 0 12px; }
  .tleads { padding: 0 12px 8px 28px; }
  .tmeta a { color: var(--accent); } .activity { margin-top: 8px; } .activity h2 { display: flex; gap: 6px; align-items: center; }
  .seg { display: inline-flex; } .seg button { border-radius: 0; } .seg button:not(:first-child) { margin-left: -1px; } .seg button:first-child { border-radius: 4px 0 0 4px; } .seg button:last-child { border-radius: 0 4px 4px 0; } .seg button[aria-pressed=true] { background: #3a3f44; border-color: var(--accent); }
  button, .btn { font: inherit; background: var(--ctl); color: inherit; border: 1px solid var(--edge); border-radius: 4px; padding: 3px 10px; cursor: pointer; text-decoration: none; white-space: nowrap; }
  button:hover:not(:disabled), .btn:hover { border-color: var(--accent); } button:disabled { opacity: 0.6; cursor: default; }
  .go { display: inline-block; background: #a85500; border-color: #a85500; color: #fff; }
  button:focus-visible, .btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  @container (max-width: 640px) { .meter { display: none; } .top { padding: 0 8px; } nav { gap: 0; } nav button { padding: 0 7px; } .find { flex: 1 1 270px; } }
  .hbadge { display: inline-block; padding: 0 6px; border: 1px solid var(--edge); border-radius: 8px; font-size: 11px; } .hbadge.local { border-color: var(--accent); color: var(--accent); }
  /* The list: the first row comes as high as it can, and a group's header stays while its rows pass. */
  main.list { padding-top: 8px; } .list header { gap: 0; } .list .bar { margin-top: 6px; gap: 6px 8px; }
  .home { --head-h: 34px; --said-h: 0px; } .home:has(.said) { --said-h: 33px; }
  .list section > :is(.head, .thead) { position: sticky; top: calc(var(--menu-h) + var(--said-h)); z-index: 4; box-sizing: border-box; height: var(--head-h); padding: 0 10px 0 0; align-items: center; background: var(--bg); }
  .list section > .head { gap: 8px; margin: 6px 0 0; border-bottom: 1px solid var(--line); }
  .list section > .head h2 { display: flex; flex: 1; min-width: 0; font: inherit; color: inherit; text-transform: none; letter-spacing: 0; }
  .list .topicbox { margin-top: 6px; } .list .thead { border-radius: 6px; }
  .gname { font-size: 14px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .wipe { flex: none; } .wipe .codicon { display: none; }
  .list .tname { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; } .list .tname small { display: inline; margin-left: 4px; }
  /* Narrow page: the button is an icon, and a long name takes two lines, so the name and the count both stay readable. */
  @container (max-width: 760px) {
    .list .fold > .count { white-space: normal; flex: 0 1 auto; min-width: min-content; line-height: 16px; }
    .wipe .codicon { display: inline; } .wipe .wtext { display: none; }
    .list section > :is(.head, .thead) :is(.gname, .tname) { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; white-space: normal; overflow-wrap: anywhere; line-height: 16px; }
  }
  .list .meter { flex-wrap: nowrap; gap: 1px; flex: 0 1 150px; } .list .meter i { flex: 0 1 10px; min-width: 0; }
  .home .list :global(.row) { scroll-margin-top: calc(var(--menu-h) + var(--head-h) + var(--said-h) + 8px); }
  /* Narrow pages: the filter keeps to two lines, and the tags scroll sideways, with "All" first, so more rows show. */
  @container (max-width: 640px) {
    main.list { padding-inline: 12px; }
    .list :global(.fbar) { margin-top: 0; } .list :global(.fbar input.narrow) { flex: 1 1 100px; }
    .list :global(.fbar .chips) { flex-wrap: nowrap; overflow-x: auto; scrollbar-width: none; padding: 3px; margin: -3px; } .list :global(.fbar .chips > *) { flex: none; } .list :global(.fbar .chip.all) { order: -1; }
  }
  .notice.slim { padding: 2px 10px; margin: 6px 0; font-size: 12px; } .notice.slim summary { cursor: pointer; } .notice.slim p { margin: 4px 0; }
  .notice.slim summary:focus-visible { outline: 2px solid var(--accent); }
  .list .empty { padding: 24px 0; }
  .list .hbadge { margin-right: 4px; } .tabout > :global(.showmore) { margin-left: 28px; }
  .list .bar > .seg { flex-wrap: wrap; row-gap: 2px; }
  .picking { background: var(--sel, #37414d); border-color: var(--accent, #58a6ff); }
</style>
