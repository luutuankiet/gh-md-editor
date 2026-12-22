<script lang="ts">
  // Home tab: every exercise on this server, whichever workspace holds it.
  // Nothing polls. The list loads when the tab is shown, when the server says
  // exercises changed, and on Refresh.
  import { onMount, tick, untrack } from 'svelte';
  import { home, exercisesOfNode, setCardDetail, loadHome, groupOf, exerciseUrl, twinOf, ago, topicsOf, titleOf, numberOf, progress, type Topic, forgetExercise, fleet, loadFleet, saveSync, testSync, remoteCounts, remoteUrl, type FleetRow, markExerciseComplete, reopenExercise, type HomeExercise } from '../../lib/exercises-home.svelte';
  import DeleteExercisesDialog, { type DeleteRequest } from './DeleteExercisesDialog.svelte';
  import ExerciseProgress from './ExerciseProgress.svelte';
  import ExerciseRowMenu from './ExerciseRowMenu.svelte';
  import LessonCard, { type PrereqLink } from './LessonCard.svelte';
  import SkillMap from './SkillMap.svelte';
  import RoadmapsView from './roadmaps/RoadmapsView.svelte';
  import ArchivedExercises from './ArchivedExercises.svelte';
  import { copyExerciseLink } from '../../lib/exercise-link';
  import { emptyFilter, isFiltering, matches, tagCounts, toggleTag } from '../../lib/learn-filter';
  import FilterBar from './learn/FilterBar.svelte';
  import LeadsTo from './learn/LeadsTo.svelte';
  import { linksOf, refreshMaps, roadmapOf, type Link } from '../../lib/leads-to.svelte';
  import InfoTip from './learn/InfoTip.svelte';
  import { exerciseRef, lessonText, topicFallback, type TopicMeta } from '../../lib/lesson';
  import ExerciseRow from './learn/ExerciseRow.svelte';
  import ActivityHeatmap from './learn/ActivityHeatmap.svelte';
  import FocusReport from './learn/FocusReport.svelte';
  import AskAgent from './learn/AskAgent.svelte';
  import { activity, learnStreak } from '../../lib/activity.svelte';
  import { rm, loadToday, openRoadmap, openNode, refreshOpen, whyWords, nodeName, roadmapName } from '../../lib/roadmaps.svelte';

  import InlineCode from './learn/InlineCode.svelte';

  let { folder, dirtyPaths, onDeleted, onOpenSettings }: {
    folder: string;
    dirtyPaths: string[];
    // This window confirmed the delete, so its unsaved tabs may go too.
    onDeleted: (paths: string[]) => void;
    onOpenSettings: () => void;
  } = $props();

  let root = $state<HTMLElement | null>(null);
  // Each sub-view is a history entry (#view=<name>), so Back and Forward walk them.
  function setView(v: typeof home.view) {
    if (home.view === v) return;
    home.view = v;
    history.pushState(history.state, '', `${location.pathname}${location.search}#view=${v}`);
  }

  onMount(() => {
    // A grader run changes the rows, the squares and the open topic's numbers together.
    const on = () => { void loadHome(folder); void loadFleet(); void activity.load(84); void refreshOpen(); refreshMaps(); };
    void loadFleet();
    void activity.load(84);
    if (rm.openId) void refreshOpen(); else void loadToday();
    // Deep links: the skill map and roadmaps read their own hash once their tab is showing.
    const fromHash = (ev?: Event) => {
      if (/[#&]skill=/.test(location.hash)) home.view = 'skills';
      else if (/[#&]roadmap=/.test(location.hash)) home.view = 'roadmaps';
      else {
        const v = /^#view=(topic|state|host|skills|roadmaps)$/.exec(location.hash)?.[1];
        if (v) home.view = v as typeof home.view; else if (!location.hash && ev) home.view = 'topic';
      }
    };
    fromHash();
    window.addEventListener('hashchange', fromHash);
    window.addEventListener('gmd:exercises', on);
    void loadHome(folder).then(tick).then(() => {
      if (!root || (document.activeElement && document.activeElement !== document.body)) return;
      root.querySelector<HTMLElement>('.nextup .go, input[type=search], h1')?.focus();
    });
    return () => { window.removeEventListener('gmd:exercises', on); window.removeEventListener('hashchange', fromHash); };
  });

  const counts = $derived.by(() => {
    const n = { progress: 0, new: 0, done: 0, missing: 0 };
    for (const i of home.items) n[groupOf(i)]++;
    return n;
  });
  const remote = $derived(remoteCounts());
  const stats = $derived([
    counts.progress && `${counts.progress} in progress`,
    counts.new && `${counts.new} not started`,
    counts.done && `${counts.done} done`,
    counts.missing && `${counts.missing} not available`,
    remote.total && `${remote.total} on other hosts`,
  ].filter(Boolean).join(', '));
  // The server sends newest activity first.
  const resume = $derived(home.items.find((i) => groupOf(i) === 'progress'));
  // With only a few rows the tools are noise, and a filter left on would hide rows with no way back.
  const tools = $derived(home.items.length > 8 || fleet.enabled);
  const mixed = $derived(home.items.some((i) => i.inWorkspace) && home.items.some((i) => !i.inWorkspace));
  const shown = $derived.by(() => {
    const onDay = dayPaths?.size ? home.items.filter((i) => dayPaths.has(i.dir ?? i.path)) : home.items;
    if (!tools) return onDay;
    const rows = onDay.filter((i) => (!home.hereOnly || !mixed || i.inWorkspace) && matches(home.filter, learnItem(i)));
    return home.sort === 'name' ? rows.sort((a, b) => a.name.localeCompare(b.name) || a.topic.localeCompare(b.topic)) : rows;
  });
  const clear = () => { home.filter = emptyFilter(); home.hereOnly = false; day = null; };
  // Exercises have no due review: progress maps to `learning`.
  const LEARN_STATE = { progress: 'learning', new: 'new', done: 'done', missing: 'missing' } as const;
  const learnItem = (i: HomeExercise) => ({
    text: `${i.name} ${i.topic} ${i.projectName} ${i.project} ${i.task ?? ''} ${lessonText(i.lesson)}`,
    tags: i.lesson?.tags ?? [], state: LEARN_STATE[groupOf(i)],
  });
  const tagList = $derived(tagCounts(home.items.map((i) => ({ tags: i.lesson?.tags ?? [] }))));
  // The topic's own meta from the server, else what its lessons say.
  function metaOf(t: Topic): TopicMeta {
    const own = home.topicMeta[t.path];
    const fb = topicFallback(t.rows.map((r) => r.lesson));
    return { about: own?.about, tags: own?.tags?.length ? own.tags : fb.tags, origin: own?.origin ?? fb.origin };
  }
  const pickTopic = (topic: string) => (home.filter = { ...home.filter, q: topic });
  const pickTag = (t: string) => (home.filter = { ...home.filter, tags: toggleTag(home.filter.tags, t) });
  const GROUPS = [['progress', 'In progress'], ['new', 'Not started'], ['done', 'Done'], ['missing', 'Not available']] as const;
  const STATE = { progress: 'in progress', new: 'not started', done: 'done', missing: 'not available' } as const;
  // The streak is the Today panel's (check-in saved or exercise passed), once /api/today answered.
  const prog = $derived.by(() => {
    const p = progress();
    if (!rm.today.data) return p;
    const s = learnStreak(rm.today.data, activity.data);
    return { ...p, streak: s.streak, keptToday: s.keptToday, best: Math.max(p.best, s.streak) };
  });
  // "Do this next": the Today panel's first suggestion.
  const next = $derived(rm.today.data?.suggested[0] ?? null);
  const nextExercise = $derived(next ? exercisesOfNode(next.id).find((i) => i.state !== 'done' || next.why.startsWith('review')) : undefined);
  const unstarted = $derived(home.items.find((i) => i.inWorkspace && groupOf(i) === 'new'));
  async function startNext() {
    if (!next) return;
    await openRoadmap(next.roadmap);
    void openNode(next.id);
    setView('roadmaps');
  }
  // A chip under an exercise or topic opens the thing it names on its own map.
  async function jumpTo(l: Link) {
    if (l.kind === 'skill') {
      // The skill map reads this hash when it mounts.
      history.pushState(history.state, '', `${location.pathname}${location.search}#skill=${encodeURIComponent(l.id)}`);
      home.view = 'skills';
      return;
    }
    await openRoadmap(roadmapOf(l.id));
    void openNode(l.id);
    setView('roadmaps');
  }
  const linksOfTopic = (t: Topic) => linksOf(home.items.filter((i) => i.topicPath === t.path && !i.missing).map((i) => i.lesson), home.topicMeta[t.path]?.nodes);
  const listView = $derived(home.view === 'topic' || home.view === 'state');
  // A mark set on a map shows on the chips when the list comes back.
  $effect(() => { if (listView || home.view === 'host') untrack(refreshMaps); });
  // Leaving the list for Roadmaps or the skill map drops its filter and picked day, so they never hide rows unseen.
  $effect(() => {
    if (home.view === 'roadmaps' || home.view === 'skills') { home.filter = emptyFilter(); day = null; }
  });
  // A heatmap day picked narrows the list to the exercises practised that day.
  let day = $state<string | null>(null);
  const dayPaths = $derived(day && activity.data ? new Set(activity.data.exercises.filter((e) => e.byDay[day!]).map((e) => e.path)) : null);
  // A day without practice keeps the list as it is; the pill says so.
  const emptyDay = $derived(!!dayPaths && !dayPaths.size);
  const topics = $derived(topicsOf(shown));
  const filtering = $derived((tools && isFiltering(home.filter)) || !!dayPaths?.size);
  // Topics start collapsed, so the list reads as an overview; a search opens
  // every topic that has a match.
  const isOpen = (t: Topic) => filtering || (home.toggled[t.path] ?? false);
  const allOpen = $derived(topics.length > 0 && topics.every(isOpen));
  const toggleAll = () => { const on = !allOpen; for (const t of topics) home.toggled[t.path] = on; };
  const sorted = (rows: HomeExercise[]) => (home.sort === 'name' ? rows : [...rows].sort((a, b) => Number(a.state === 'done') - Number(b.state === 'done')));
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

  const openHere = (item: HomeExercise) =>
    window.dispatchEvent(new CustomEvent('gmd:open-exercise', { detail: { path: item.path } }));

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
      return { title: ref, done: hit.state === 'done', ...(hit.inWorkspace ? { open: () => openHere(hit) } : { href: exerciseUrl(hit) }) };
    };
  }

  let asking = $state<DeleteRequest | null>(null);
  let said = $state('');
  const ask = (rows: HomeExercise[], onlyDone = false) => { said = ''; asking = { target: { paths: rows.map((r) => r.path) }, rows, onlyDone }; };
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
    if (!deleted.length) return;
    onDeleted(deleted);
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
  // Right-click a row opens the same menu as its ⋯ button.
  function rowMenu(e: MouseEvent) {
    const more = (e.currentTarget as HTMLElement).querySelector<HTMLButtonElement>('button[aria-haspopup=menu]');
    if (!more) return;
    e.preventDefault();
    if (more.getAttribute('aria-expanded') !== 'true') more.click();
  }
  const actions = (i: HomeExercise) => [
    ...(i.inWorkspace ? [] : [{ label: 'Open in this window', run: () => openHere(i) }]),
    ...(i.state === 'done' ? [] : [{ label: 'Mark complete', run: () => void act(markExerciseComplete(i.path), () => afterMark(i.path, `${i.name} marked complete`)) }]),
    ...(i.state === 'done' && i.byHand ? [{ label: 'Mark not complete', run: () => void act(reopenExercise(i.path), () => afterMark(i.path, `${i.name} marked not complete`)) }] : []),
    { label: 'Copy link', run: () => void copyExerciseLink(i.path, { full: twinOf(i) }) },
    { label: 'Delete…', danger: true, run: () => ask([i]) },
    { label: `Delete topic ${i.topic}…`, danger: true, run: () => askTopic(i) },
  ];

  // By host: this host's rows (Local) and every other host's, from the sync store.
  type HostRow = FleetRow & { local: boolean; hostName: string };
  const hostRows = $derived.by(() => {
    const words = home.filter.q.toLowerCase().split(/\s+/).filter(Boolean);
    const key = fleet.hostSort === 'created' ? 'createdAt' : 'updatedAt';
    const rows: HostRow[] = [
      ...fleet.local.map((e) => ({ ...e, local: true, hostName: fleet.host })),
      ...fleet.exercises.map((e) => ({ ...e, local: false, hostName: e.host ?? '?' })),
    ];
    return rows
      .filter((e) => words.every((w) => `${e.name} ${e.topic} ${e.hostName} ${e.summary} ${lessonText(e.lesson)}`.toLowerCase().includes(w)))
      .sort((a, b) => (b[key] ?? '').localeCompare(a[key] ?? ''));
  });
  const hostGroups = $derived.by(() => {
    if (!fleet.groupByHost) return [['', hostRows]] as [string, HostRow[]][];
    const m = new Map<string, HostRow[]>();
    for (const r of hostRows) m.set(r.local ? '' : r.hostName, [...(m.get(r.local ? '' : r.hostName) ?? []), r]);
    return [...m].sort(([a], [b]) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)));
  });
  const HOST_STATE = { new: 'not started', attempted: 'in progress', done: 'done' } as const;

  // The sync form. The password field starts empty; an empty password keeps the saved one.
  let form = $state({ enabled: false, endpoint: '', username: '', password: '', host: '', openUrl: '' });
  let formNote = $state('');
  let formBusy = $state(false);
  $effect(() => {
    const s = fleet.settings;
    if (s) form = { enabled: s.enabled, endpoint: s.endpoint ?? '', username: s.username ?? '', password: '', host: s.host ?? '', openUrl: s.openUrl ?? '' };
  });
  async function syncDo(what: 'save' | 'test') {
    formBusy = true; formNote = '';
    try {
      if (what === 'save') {
        const { password, ...rest } = form;
        await saveSync(password ? form : rest);
        formNote = 'Saved.';
        await loadFleet();
      } else {
        const r = await testSync();
        formNote = r.ok ? 'Connected: health and sign-in both work.' : `Failed: ${r.error ?? 'unknown error'}`;
      }
    } catch (e) {
      formNote = `Failed: ${(e as Error)?.message ?? e}`;
    } finally { formBusy = false; }
  }
</script>

{#snippet hostView()}
  <div class="bar">
    <label><input type="checkbox" bind:checked={fleet.groupByHost} /> Group by host</label>
    <select aria-label="Sort hosts list" bind:value={fleet.hostSort}><option value="updated">Last progress</option><option value="created">Created</option></select>
  </div>
  {#if fleet.error}<p class="notice">Other hosts could not be loaded: {fleet.error}</p>{/if}
  {#each hostGroups as [name, rows] (name)}
    <section data-host={name}>
      {#if fleet.groupByHost}<div class="head"><h2>{name === '' ? `Local (${fleet.host})` : name} ({rows.length})</h2></div>{/if}
      <ul>
        {#each rows as e (`${e.hostName}~${e.id}`)}
          <li>
            <ExerciseRow remote={e} local={e.local}>
              {#snippet where()}<span class="hbadge" class:local={e.local}>{e.local ? 'Local' : e.hostName}</span> {e.topic} · {ago(fleet.hostSort === 'created' ? e.createdAt : e.updatedAt)}{/snippet}
              {#if e.lesson}<LessonCard lesson={e.lesson} shown={e.summary ?? ''} created={e.createdAt} onTag={pickTag} activeTags={home.filter.tags} detail={home.cardDetail} />{/if}
              <LeadsTo links={linksOf([e.lesson])} onJump={(l) => void jumpTo(l)} />
            </ExerciseRow>
          </li>
        {/each}
      </ul>
    </section>
  {/each}
  {#if !hostRows.length}<p class="empty">Nothing here yet.</p>{/if}
{/snippet}

{#snippet syncForm()}
  <details class="sync">
    <summary>Cloud sync{fleet.enabled ? ` (on, as ${fleet.host})` : ' (off)'}</summary>
    <p class="muted">Shares exercise progress between your hosts through your own sync service. The password stays on this server.</p>
    <form onsubmit={(ev) => { ev.preventDefault(); void syncDo('save'); }}>
      <label class="wide"><input type="checkbox" bind:checked={form.enabled} /> Sync this host</label>
      <label>Endpoint<input type="url" bind:value={form.endpoint} placeholder="https://…" /></label>
      <label>Username<input bind:value={form.username} autocomplete="username" /></label>
      <label>Password<input type="password" bind:value={form.password} autocomplete="new-password" placeholder={fleet.settings?.passwordSet ? 'saved' : ''} /></label>
      <label>Host name<input bind:value={form.host} placeholder={fleet.settings?.defaultHost ?? ''} /></label>
      <label>Open URL<input type="url" bind:value={form.openUrl} placeholder="http://thishost:3457" /></label>
      <div class="wide acts left">
        <button type="submit" disabled={formBusy}>Save</button>
        <button type="button" disabled={formBusy} onclick={() => void syncDo('test')}>Test</button>
        <span class="muted" role="status">{formNote}{#if !formNote && fleet.settings?.lastPush} Last push {ago(fleet.settings.lastPush.at)}: {fleet.settings.lastPush.ok ? 'ok' : fleet.settings.lastPush.error}{/if}</span>
      </div>
    </form>
  </details>
{/snippet}

{#snippet open(i: HomeExercise, label: string, cls: string)}
  {#if i.inWorkspace}
    <button type="button" class={cls} aria-label="{label} {i.name}" onclick={() => openHere(i)}>{label}</button>
  {:else}
    <a class="btn {cls}" href={exerciseUrl(i)} target="_blank" aria-label="{label} {i.name} in {i.projectName}, new tab" title="Opens {i.projectName} in a new tab">{label} ↗</a>
  {/if}
{/snippet}

{#snippet row(i: HomeExercise, withTopic: boolean)}
  {@const t = topicDone.get(i.topicPath)}
  <li>
    <ExerciseRow item={i} here={withTopic && i.inWorkspace} oncontextmenu={rowMenu}>
      {#snippet where()}{#if withTopic}{i.topic} {t?.[0]}/{t?.[1]} · {i.projectName}{i.inWorkspace ? ' (open now)' : ''} · {/if}{facts(i) || ago(i.lastActivity)}{#if !i.inWorkspace} · other workspace{/if}{#if i.missing} · {i.path}{/if}{/snippet}
      {#snippet menu()}
        {#if i.missing}<button type="button" class="small" aria-label="Forget {i.name}" title="Its folder is gone. Remove it from this list." onclick={() => void act(forgetExercise(i.path), () => afterRemoval([i.path], `${i.name} forgotten`))}>Forget</button>
        {:else}<ExerciseRowMenu name={i.name} items={actions(i)} />{/if}
      {/snippet}
      {#if !i.missing && i.lesson}
        <LessonCard lesson={i.lesson} fallback={concept(i)} shown={i.summary ?? ''} prereq={prereqOf(i)} onTag={pickTag} activeTags={home.filter.tags} detail={home.cardDetail} />
      {:else if !i.missing && concept(i) && concept(i) !== i.summary}<small class="concept" title={concept(i)}>{concept(i)}</small>{/if}
      {#if !i.missing}<LeadsTo links={linksOf([i.lesson])} onJump={(l) => void jumpTo(l)} />{/if}
    </ExerciseRow>
  </li>
{/snippet}

<div class="home" bind:this={root}>
  <main class:wide={!listView}>
    <header>
      <div>
        <h1 tabindex="-1">Exercises</h1>
        <p class="purpose">Practise with small graded exercises. Roadmaps track what you know; do one step a day.</p>
        {#if stats}<div class="muted stats">{stats}</div>{/if}
      </div>
      <button type="button" disabled={home.loading} onclick={() => { void loadHome(folder, true); void loadFleet(); }}>{home.loading ? 'Loading…' : 'Refresh'}</button>
    </header>

    {#if home.error}
      <p class="notice bad" role="alert">Could not load the list: {home.error} <button type="button" onclick={() => void loadHome(folder)}>Try again</button></p>
    {/if}
    {#if home.grader && !home.grader.ok && home.items.length}
      <p class="notice">{home.grader.reason ?? `"${home.grader.command}" was not found on the server.`} You can still open, run and mark exercises complete. <button type="button" onclick={onOpenSettings}>Open setting</button></p>
    {/if}
    {#if home.partial}
      <p class="notice">The search stopped early to keep the server responsive. Open a smaller workspace to see the rest.</p>
    {/if}

    {#if home.loaded && !home.error && !home.items.length && home.view !== 'roadmaps' && home.view !== 'skills'}
      <p class="empty"><strong>No exercises here yet</strong><br />Ask your agent for one while you work. It appears here when its folder exists.</p>
    {/if}

    <!-- The practice heatmap below is the one day grid on this page, so the strip's own grid is hidden. -->
    {#if (home.items.length || remote.total) && home.view !== 'roadmaps' && home.view !== 'skills'}<div class="progwrap" class:nodays={listView && !!activity.data}><ExerciseProgress p={prog} done={counts.done + remote.done} total={home.items.length - counts.missing + remote.total} /></div>{/if}

    {#if listView && rm.today.data}
      <section class="nextup" aria-label="Do this next">
        <div class="muted">Do this next</div>
        {#if next}
          <div><strong class="big">{nodeName(next.roadmap, next.id)}</strong> <span class="muted">in {roadmapName(next.roadmap)}{next.why ? `, ${whyWords(next.why).join(', ')}` : ''}</span></div>
          {#if nextExercise}<ExerciseRow item={nextExercise} primary />{/if}
          <button type="button" class:go={!nextExercise} onclick={() => void startNext()}>{nextExercise ? 'See topic on its roadmap' : 'Open topic'}</button>
          {#if !nextExercise && unstarted}<div class="muted alt">No open exercise for this topic. Or practise one you already have:</div><ExerciseRow item={unstarted} />{/if}
        {:else}
          <p>Nothing suggested yet.</p>
          <button type="button" onclick={() => setView('roadmaps')}>Open Roadmaps</button>
        {/if}
      </section>
    {/if}

    <!-- Waits for the suggestion above it, so the page does not jump and the filled button does not move. -->
    {#if resume && listView && (rm.today.data || rm.today.error) && resume.path !== nextExercise?.path}
      <section class="card" aria-label="Pick back up">
        <div class="muted">Pick back up</div>
        <div><strong class="big">{titleOf(resume.name)}</strong> <span class="muted">{resume.topic}, in {resume.projectName}, {ago(resume.lastActivity)}</span></div>
        {#if resume.summary || resume.task}<p>{resume.summary ?? concept(resume)}</p>{/if}
        {#if resume.lesson?.principle && resume.lesson.principle !== (resume.summary ?? concept(resume))}<p class="muted principle">{resume.lesson.principle}</p>{/if}
        {#if resume.lastMessage}<p class="muted">Last hint: <InlineCode text={resume.lastMessage} /></p>{/if}
        {@render open(resume, 'Continue', next ? '' : 'go')}
      </section>
    {/if}
    <!-- The prompt names the suggested roadmap step; with none, the agent picks a weak topic itself. -->
    {#if listView}<AskAgent topic={next ? nodeName(next.roadmap, next.id) : undefined} />{/if}

    <!-- The view switch is always there, since the skill map needs no sync and no long list; the filters only with many rows. -->
    <!-- Shown once loaded even with no exercises: roadmaps and the skill map are reachable before the first exercise exists. -->
    {#if tools || home.items.length || home.loaded}
      <div class="bar">
        <span class="seg" role="group" aria-label="Group by">
          <button type="button" aria-pressed={home.view === 'topic'} onclick={() => setView('topic')}>By topic</button>
          <button type="button" aria-pressed={home.view === 'state'} onclick={() => setView('state')}>By state</button>
          {#if fleet.enabled}<button type="button" aria-pressed={home.view === 'host'} onclick={() => setView('host')}>By host</button>{/if}
          <button type="button" aria-pressed={home.view === 'skills'} onclick={() => setView('skills')}>Skill map</button>
          <button type="button" aria-pressed={home.view === 'roadmaps'} onclick={() => setView('roadmaps')}>Roadmaps</button>
        </span>
        {#if tools && home.view !== 'skills' && home.view !== 'roadmaps'}
          <span class="seg" role="group" aria-label="Cards">
            <button type="button" class="small" aria-pressed={home.cardDetail === 'compact'} onclick={() => setCardDetail('compact')}>Compact</button>
            <button type="button" class="small" aria-pressed={home.cardDetail === 'full'} onclick={() => setCardDetail('full')}>Full</button>
          </span><InfoTip label="Cards" text="Compact shows each exercise's pattern, principle, origin and tags. Full also opens the story, prerequisites and level text." />
          <select aria-label="Sort" bind:value={home.sort}><option value="recent">Recent first</option><option value="name">Name</option></select>
          {#if mixed}<label><input type="checkbox" bind:checked={home.hereOnly} /> This workspace only</label>{/if}
        {/if}
        {#if tools && (home.view === 'topic' || home.view === 'state')}
          <div class="fwrap"><FilterBar bind:filter={home.filter} tags={tagList} matchCount={shown.length} colorBy={null} states={['all', 'new', 'learning', 'done']} searchLabel="Filter exercises" /></div>
        {/if}
      </div>
      {#if tools && (home.view === 'topic' || home.view === 'state') && home.items.length && !shown.length}<p class="empty">Nothing matches these filters. <button type="button" onclick={clear}>Clear filters</button></p>{/if}
    {/if}
    <!-- FilterBar already announces its own "N matches"; this region only speaks for the day pick and row actions. -->
    <div class="sr" aria-live="polite">{listView && day && !emptyDay ? `${shown.length} ${shown.length === 1 ? 'match' : 'matches'}` : ''} {said}</div>

    {#if listView && activity.data}
      <section class="activity" aria-label="Practice activity">
        <div class="head"><h2>Practice, last 12 weeks <InfoTip label="Practice" text="One square per day. The darker the square, the more checks you ran and passed that day. Click a day to list the exercises you practised on it." /></h2></div>
        <ActivityHeatmap days={activity.data.days} selected={day} onPick={(d) => (day = day === d ? null : d)} />
        {#if day}<p class="daypill">{#if emptyDay}No practice on {day}. The list below is not limited to that day.{:else}Showing {shown.length} {shown.length === 1 ? 'exercise' : 'exercises'} practised on {day}{/if} <button type="button" class="small" onclick={() => (day = null)}>Clear</button></p>{/if}
        <FocusReport data={activity.data} onTopic={pickTopic} onTag={pickTag} activeTags={home.filter.tags} />
      </section>
    {/if}

    {#if home.view === 'roadmaps'}
      <RoadmapsView onOpenExercise={(i) => (i.inWorkspace ? openHere(i) : window.open(exerciseUrl(i), '_blank'))} />
    {:else if home.view === 'skills'}
      <SkillMap />
    {:else if home.view === 'host' && fleet.enabled}
      {@render hostView()}
    {:else if home.view !== 'state'}
      {#if topics.length > 1}
        <div class="head"><h2>Topics ({topics.length})</h2>
          <button type="button" class="small" disabled={filtering} title={filtering ? 'A filter opens every topic with a match' : ''} onclick={toggleAll}>{allOpen ? 'Collapse all' : 'Expand all'}</button></div>
      {/if}
      {#each topics as t (t.path)}
        {@const open_ = isOpen(t)}
        {@const meta = metaOf(t)}
        <section class="topicbox" class:here={t.inWorkspace} class:won={t.done === t.total} data-topic={t.path}>
          <div class="thead">
            <h2><button type="button" class="fold" aria-expanded={open_} onclick={() => (home.toggled[t.path] = !open_)}>
              <span class="chev" aria-hidden="true">{open_ ? '▾' : '▸'}</span>
              <span class="tname"><b>{titleOf(t.name)}</b>{#if t.done === t.total}<span title="Topic finished"> 🏆</span>{/if}
                <small>{t.projectName}{t.inWorkspace ? ' (open now)' : ''}, {ago(t.lastActivity)}</small></span>
            </button></h2>
            <span class="meter" role="progressbar" aria-label="{t.name} progress" aria-valuemin="0" aria-valuemax={t.total} aria-valuenow={t.done}>
              {#each t.rows as i (i.path)}<i class={groupOf(i)} title="{i.name}: {STATE[groupOf(i)]}"></i>{/each}
            </span>
            <span class="count">{t.done}/{t.total}</span>
            {#if t.next}{@render open(t.next, groupOf(t.next) === 'progress' ? 'Continue' : t.done ? 'Next' : 'Start', '')}{/if}
          </div>
          {#if meta.about || meta.tags?.length || meta.origin}
            <div class="tmeta">
              {#if meta.about}<p class="about">{meta.about}</p>{/if}
              {#if open_ && meta.tags?.length}<div class="tchips">{#each meta.tags as tag (tag)}<button type="button" class="tchip" aria-pressed={home.filter.tags.includes(tag)} onclick={() => pickTag(tag)}>{tag}</button>{/each}</div>{/if}
              {#if open_ && meta.origin && (meta.origin.project || meta.origin.repo)}
                <small class="muted" title={meta.origin.story ?? ''}>From {meta.origin.project ?? ''}{#if meta.origin.repo}{meta.origin.project ? ', ' : ''}<a href="https://github.com/{meta.origin.repo}" target="_blank" rel="noopener noreferrer">{meta.origin.repo}</a>{/if}</small>
              {/if}
            </div>
          {/if}
          <div class="tleads"><LeadsTo links={linksOfTopic(t)} onJump={(l) => void jumpTo(l)} /></div>
          {#if !open_ && t.next}<div class="upnext muted">Next: {titleOf(t.next.name)}{t.next.summary ? `, ${t.next.summary}` : ''}</div>{/if}
          {#if open_}
            <ul>{#each sorted(t.rows) as i (i.path)}{@render row(i, false)}{/each}</ul>
          {/if}
        </section>
      {/each}
      {@const lost = shown.filter((i) => i.missing)}
      {#if lost.length}
        <section data-group="missing">
          <div class="head"><h2 tabindex="-1">Not available ({lost.length})</h2></div>
          <ul>{#each lost as i (i.path)}{@render row(i, true)}{/each}</ul>
        </section>
      {/if}
    {:else}
    {#each GROUPS as [key, title] (key)}
      {@const rows = shown.filter((i) => groupOf(i) === key)}
      {#if rows.length}
        <section data-group={key}>
          <div class="head">
            <h2 tabindex="-1">{title} ({rows.length})</h2>
            {#if key === 'done'}<button type="button" class="small" onclick={() => ask(rows, true)}>Delete all {rows.length} done…</button>{/if}
          </div>
          <ul>
            {#each rows as i (i.path)}
              {@render row(i, true)}
            {/each}
          </ul>
        </section>
      {/if}
    {/each}
    {/if}
    {#if home.view === 'topic' || home.view === 'state' || (home.view === 'host' && !fleet.enabled)}<ArchivedExercises />{/if}
    {@render syncForm()}
  </main>
</div>
{#if asking}<DeleteExercisesDialog request={asking} {dirtyPaths} onclose={closed} />{/if}

<style>
  .home {
    --bg: #1e1e1e; --fg: #d0d0d0; --dim: #a0a0a0; --line: #383838; --ctl: #2a2c2e; --edge: #757a80; --hover: #272a2c; --accent: #58a6ff; --warm: #e58520; --bad: #f48771;
    position: relative; height: 100%; overflow: auto; background: var(--bg); color: var(--fg); font-size: 13px; line-height: 1.5; color-scheme: dark; container-type: inline-size;
  }
  main { max-width: 900px; margin: 0 auto; padding: 24px; } main.wide { max-width: 1200px; }
  header { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
  h1 { font-size: 20px; margin: 0; } h1:focus, h2:focus { outline: none; }
  h2 { font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--dim); margin: 22px 0 4px; }
  .head { display: flex; justify-content: space-between; align-items: flex-end; margin: 22px 0 4px; } .head h2 { margin: 0; } .small { font-size: 12px; padding: 1px 8px; }
  p { margin: 8px 0; } ul { list-style: none; margin: 0; padding: 0; }
  .muted { color: var(--dim); } .big { font-size: 16px; }
  .purpose { margin: 2px 0 0; color: var(--dim); }
  .nodays :global(.tile.days) { display: none; }
  .nextup { border: 1px solid var(--accent); border-radius: 6px; padding: 14px; margin: 16px 0; overflow-wrap: anywhere; } .nextup .go { margin-top: 6px; } .nextup .alt { margin-top: 10px; }
  .daypill { display: flex; gap: 8px; align-items: center; font-size: 12px; color: var(--dim); }
  .card { border: 1px solid var(--line); border-radius: 6px; padding: 14px; margin: 16px 0; overflow-wrap: anywhere; }
  .bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 16px; } .bar label { display: flex; gap: 5px; align-items: center; }
  .bar select { font: inherit; background: var(--ctl); color: inherit; border: 1px solid var(--edge); border-radius: 4px; padding: 4px 8px; }
  .bar input::placeholder { color: var(--dim); opacity: 1; }
  .fwrap { flex-basis: 100%; min-width: 0; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .notice { border: 1px solid var(--line); border-left: 3px solid var(--warm); border-radius: 4px; padding: 8px 10px; } .notice.bad { border-left-color: var(--bad); }
  .empty { text-align: center; padding: 48px 0; color: var(--dim); }
  .row { display: grid; grid-template-columns: 24px minmax(0, 1fr) 150px 122px; gap: 12px; align-items: center; padding: 7px 6px 7px 9px; border-top: 1px solid var(--line); border-left: 3px solid transparent; }
  .row:hover { background: var(--hover); } .row.here { border-left-color: var(--accent); }
  .name, .where { min-width: 0; overflow-wrap: anywhere; } .where { font-size: 12px; }
  .sum { display: block; } .concept { font-size: 12px; color: var(--dim); overflow: hidden; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; white-space: normal; }
  .dot { display: grid; place-items: center; width: 22px; height: 22px; border: 1px solid var(--edge); border-radius: 50%; font-size: 11px; color: var(--dim); }
  .topicbox { margin-top: 10px; border: 1px solid var(--line); border-left: 3px solid var(--line); border-radius: 6px; } .topicbox.here { border-left-color: var(--accent); } .topicbox.won { border-left-color: #3fb950; }
  .thead h2 { display: flex; flex: 1; min-width: 0; margin: 0; font: inherit; color: inherit; text-transform: none; letter-spacing: 0; } .thead { display: flex; gap: 12px; align-items: center; padding: 8px 10px 8px 4px; } .fold { display: flex; gap: 8px; align-items: center; flex: 1; min-width: 0; border: 0; background: none; text-align: left; white-space: normal; padding: 2px 6px; }
  .tname { min-width: 0; overflow-wrap: anywhere; } .tname b { font-size: 14px; } .tname small { display: block; color: var(--dim); font-size: 12px; } .chev { color: var(--dim); width: 10px; }
  .meter { display: flex; flex-wrap: wrap; gap: 3px; width: 150px; justify-content: flex-end; } .meter i { width: 10px; height: 10px; border-radius: 2px; box-shadow: inset 0 0 0 1px #7d848b; } .meter :is(.done, .progress) { box-shadow: none; } .meter .done { background: #3fb950; } .meter .progress { background: var(--warm); }
  .count { min-width: 34px; text-align: right; font-variant-numeric: tabular-nums; color: var(--dim); } .upnext { padding: 0 12px 8px 28px; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .tmeta { padding: 0 12px 8px 28px; } .about { margin: 0 0 4px; font-size: 12px; color: var(--dim); }
  .tchips { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 2px; } .tchip { font-size: 11px; padding: 0 7px; border-radius: 9px; } .tchip[aria-pressed=true] { border-color: var(--accent); color: var(--accent); }
  .tleads { padding: 0 12px 8px 28px; }
  .tmeta a { color: var(--accent); } .activity { margin-top: 8px; } .activity h2 { display: flex; gap: 6px; align-items: center; }
  .seg { display: inline-flex; } .seg button { border-radius: 0; } .seg button:not(:first-child) { margin-left: -1px; } .seg button:first-child { border-radius: 4px 0 0 4px; } .seg button:last-child { border-radius: 0 4px 4px 0; } .seg button[aria-pressed=true] { background: #3a3f44; border-color: var(--accent); }
  .acts { display: flex; gap: 6px; justify-content: flex-end; }
  button, .btn { font: inherit; background: var(--ctl); color: inherit; border: 1px solid var(--edge); border-radius: 4px; padding: 3px 10px; cursor: pointer; text-decoration: none; white-space: nowrap; }
  button:hover:not(:disabled), .btn:hover { border-color: var(--accent); } button:disabled { opacity: 0.6; cursor: default; }
  .go { display: inline-block; background: #a85500; border-color: #a85500; color: #fff; }
  button:focus-visible, .btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  @container (max-width: 640px) { .row { grid-template-columns: 24px minmax(0, 1fr) auto; gap: 2px 12px; } .where { grid-column: 2; } .acts { grid-column: 3; grid-row: 1; } .meter { display: none; } }
  .hbadge { display: inline-block; padding: 0 6px; border: 1px solid var(--edge); border-radius: 8px; font-size: 11px; } .hbadge.local { border-color: var(--accent); color: var(--accent); } .hbadge.archived { color: var(--dim); border-style: dashed; }
  .sync { margin-top: 28px; border-top: 1px solid var(--line); padding-top: 10px; } .sync summary { cursor: pointer; color: var(--dim); }
  .sync form { display: grid; grid-template-columns: 1fr 1fr; gap: 8px 12px; margin-top: 8px; } .sync label { display: flex; flex-direction: column; gap: 3px; font-size: 12px; color: var(--dim); } .sync .wide { grid-column: 1 / -1; flex-direction: row; align-items: center; gap: 8px; }
  .sync input:not([type=checkbox]) { font: inherit; background: var(--ctl); color: var(--fg); border: 1px solid var(--edge); border-radius: 4px; padding: 4px 8px; } .acts.left { justify-content: flex-start; align-items: center; }
</style>
