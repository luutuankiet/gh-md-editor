<script lang="ts">
  // Home tab: every exercise on this server, whichever workspace holds it.
  // Nothing polls. The list loads when the tab is shown, when the server says
  // exercises changed, and on Refresh.
  import { onMount, tick } from 'svelte';
  import { home, loadHome, groupOf, exerciseUrl, twinOf, ago, topicsOf, titleOf, numberOf, progress, type Topic, forgetExercise, fleet, loadFleet, saveSync, testSync, remoteCounts, remoteUrl, type FleetRow, markExerciseComplete, reopenExercise, type HomeExercise } from '../../lib/exercises-home.svelte';
  import DeleteExercisesDialog, { type DeleteRequest } from './DeleteExercisesDialog.svelte';
  import ExerciseProgress from './ExerciseProgress.svelte';
  import ExerciseRowMenu from './ExerciseRowMenu.svelte';
  import LessonCard, { type PrereqLink } from './LessonCard.svelte';
  import SkillMap from './SkillMap.svelte';
  import RoadmapsView from './roadmaps/RoadmapsView.svelte';
  import ArchivedExercises from './ArchivedExercises.svelte';
  import { copyExerciseLink } from '../../lib/exercise-link';
  import { exerciseRef, lessonText } from '../../lib/lesson';

  let { folder, dirtyPaths, onDeleted, onOpenSettings }: {
    folder: string;
    dirtyPaths: string[];
    // This window confirmed the delete, so its unsaved tabs may go too.
    onDeleted: (paths: string[]) => void;
    onOpenSettings: () => void;
  } = $props();

  let root = $state<HTMLElement | null>(null);

  onMount(() => {
    const on = () => { void loadHome(folder); void loadFleet(); };
    void loadFleet();
    window.addEventListener('gmd:exercises', on);
    void loadHome(folder).then(tick).then(() => {
      if (!root || (document.activeElement && document.activeElement !== document.body)) return;
      root.querySelector<HTMLElement>('.card .go, input[type=search], h1')?.focus();
    });
    return () => window.removeEventListener('gmd:exercises', on);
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
    if (!tools) return home.items;
    const words = home.query.toLowerCase().split(/\s+/).filter(Boolean);
    const rows = home.items.filter((i) => {
      const text = `${i.name} ${i.topic} ${i.projectName} ${i.project} ${i.task ?? ''} ${lessonText(i.lesson)}`.toLowerCase();
      return (home.show === 'all' || groupOf(i) === home.show) && (!home.hereOnly || !mixed || i.inWorkspace) && words.every((w) => text.includes(w));
    });
    return home.sort === 'name' ? rows.sort((a, b) => a.name.localeCompare(b.name) || a.topic.localeCompare(b.topic)) : rows;
  });
  const clear = () => { home.query = ''; home.show = 'all'; home.hereOnly = false; };
  const GROUPS = [['progress', 'In progress'], ['new', 'Not started'], ['done', 'Done'], ['missing', 'Not available']] as const;
  const STATE = { progress: 'in progress', new: 'not started', done: 'done', missing: 'not available' } as const;
  const prog = $derived(progress());
  const topics = $derived(topicsOf(shown));
  const filtering = $derived(tools && (!!home.query.trim() || home.show !== 'all'));
  // Only the topic being worked on starts open, so forty exercises fit on one
  // screen; a search opens every topic that has a match.
  const isOpen = (t: Topic) => filtering || (home.toggled[t.path] ?? (t.path === topics[0]?.path && t.done < t.total));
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
    const words = home.query.toLowerCase().split(/\s+/).filter(Boolean);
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
          {@const url = e.local ? null : remoteUrl(e)}
          {@const g = e.state === 'attempted' ? 'progress' : e.state}
          <li class="row {g}" class:archived={e.localDeleted}>
            <span class="dot" role="img" aria-label={HOST_STATE[e.state]} title={HOST_STATE[e.state]}>{e.state === 'done' ? '✓' : numberOf(e.name)}</span>
            <span class="name" title={e.path}><b>{titleOf(e.name)}</b>
              {#if e.summary}<span class="sum">{e.summary}</span>{/if}
              {#if e.lesson}<LessonCard lesson={e.lesson} created={e.createdAt} />{/if}</span>
            <span class="where muted"><span class="hbadge" class:local={e.local}>{e.local ? 'Local' : e.hostName}</span>{#if e.localDeleted} <span class="hbadge archived">archived</span>{/if}<br />{e.topic}<br />{ago(fleet.hostSort === 'created' ? e.createdAt : e.updatedAt)}</span>
            <span class="acts">
              {#if e.local && e.clientPath}<button type="button" aria-label="Open {e.name}" onclick={() => window.dispatchEvent(new CustomEvent('gmd:open-exercise', { detail: { path: e.clientPath } }))}>Open</button>
              {:else if url}<a class="btn" href={url} target="_blank" rel="noopener noreferrer" aria-label="Open {e.name} on {e.hostName}, new tab" title="Opens on {e.hostName} in a new tab">Open ↗</a>{/if}
              {#if e.localDeleted}<ArchivedExercises row={e} />{/if}
            </span>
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
  {@const group = groupOf(i)}
  <li class="row {group}" class:here={withTopic && i.inWorkspace} class:missing={i.missing} data-path={i.path} oncontextmenu={rowMenu}>
    <span class="dot" role="img" aria-label={STATE[group]} title={STATE[group]}>{group === 'done' ? '✓' : numberOf(i.name)}</span>
    <span class="name" title={i.name}><b>{titleOf(i.name)}</b>
      {#if i.missing}<small>{i.path}</small>
      {:else}
        {#if i.summary}<span class="sum">{i.summary}</span>{/if}
        {#if i.lesson}<LessonCard lesson={i.lesson} fallback={concept(i)} prereq={prereqOf(i)} />
        {:else if concept(i)}<small class="concept" title={concept(i)}>{concept(i)}</small>{/if}
      {/if}
    </span>
    <span class="where muted">{#if withTopic}{i.topic} {t?.[0]}/{t?.[1]}<br />{i.projectName}{i.inWorkspace ? ' (open now)' : ''}<br />{/if}{facts(i) || (withTopic ? ago(i.lastActivity) : '')}</span>
    <span class="acts">
      {#if !i.missing}{@render open(i, group === 'progress' ? 'Continue' : 'Open', '')}{/if}
      {#if i.missing}<button type="button" aria-label="Forget {i.name}" title="Its folder is gone. Remove it from this list." onclick={() => void act(forgetExercise(i.path), () => afterRemoval([i.path], `${i.name} forgotten`))}>Forget</button>
      {:else}<ExerciseRowMenu name={i.name} items={actions(i)} />{/if}
    </span>
  </li>
{/snippet}

<div class="home" bind:this={root}>
  <main>
    <header>
      <div>
        <h1 tabindex="-1">Exercises</h1>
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

    {#if home.items.length || remote.total}<ExerciseProgress p={prog} done={counts.done + remote.done} total={home.items.length - counts.missing + remote.total} />{/if}

    {#if resume}
      <section class="card" aria-label="Pick back up">
        <div class="muted">Pick back up</div>
        <div><strong class="big">{titleOf(resume.name)}</strong> <span class="muted">{resume.topic}, in {resume.projectName}, {ago(resume.lastActivity)}</span></div>
        {#if resume.summary || resume.task}<p>{resume.summary ?? concept(resume)}</p>{/if}
        {#if resume.lesson?.principle}<p class="muted principle">{resume.lesson.principle}</p>{/if}
        {#if resume.lastMessage}<p class="muted">Last hint: {resume.lastMessage}</p>{/if}
        {@render open(resume, 'Continue', 'go')}
      </section>
    {/if}

    <!-- The view switch is always there, since the skill map needs no sync and no long list; the filters only with many rows. -->
    <!-- Shown once loaded even with no exercises: roadmaps and the skill map are reachable before the first exercise exists. -->
    {#if tools || home.items.length || home.loaded}
      <div class="bar">
        <span class="seg" role="group" aria-label="Group by">
          <button type="button" aria-pressed={home.view === 'topic'} onclick={() => (home.view = 'topic')}>By topic</button>
          <button type="button" aria-pressed={home.view === 'state'} onclick={() => (home.view = 'state')}>By state</button>
          {#if fleet.enabled}<button type="button" aria-pressed={home.view === 'host'} onclick={() => (home.view = 'host')}>By host</button>{/if}
          <button type="button" aria-pressed={home.view === 'skills'} onclick={() => (home.view = 'skills')}>Skill map</button>
          <button type="button" aria-pressed={home.view === 'roadmaps'} onclick={() => (home.view = 'roadmaps')}>Roadmaps</button>
        </span>
        {#if tools && home.view !== 'skills' && home.view !== 'roadmaps'}
          <input type="search" aria-label="Search exercises" placeholder="Search exercises" bind:value={home.query} />
          <select aria-label="Show" bind:value={home.show}><option value="all">All states</option><option value="progress">In progress</option><option value="new">Not started</option><option value="done">Done</option></select>
          <select aria-label="Sort" bind:value={home.sort}><option value="recent">Recent first</option><option value="name">Name</option></select>
          {#if mixed}<label><input type="checkbox" bind:checked={home.hereOnly} /> This workspace only</label>{/if}
        {/if}
      </div>
      {#if tools && home.view !== 'skills' && home.view !== 'roadmaps' && !shown.length}<p class="empty">Nothing matches. <button type="button" onclick={clear}>Clear</button></p>{/if}
    {/if}
    <div class="sr" aria-live="polite">{tools && shown.length < home.items.length ? `${shown.length} of ${home.items.length} exercises shown` : ''} {said}</div>

    {#if home.view === 'roadmaps'}
      <RoadmapsView onOpenExercise={(i) => (i.inWorkspace ? openHere(i) : window.open(exerciseUrl(i), '_blank'))} />
    {:else if home.view === 'skills'}
      <SkillMap />
    {:else if home.view === 'host' && fleet.enabled}
      {@render hostView()}
    {:else if home.view !== 'state'}
      {#each topics as t (t.path)}
        {@const open_ = isOpen(t)}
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
            {#if t.next}{@render open(t.next, groupOf(t.next) === 'progress' ? 'Continue' : t.done ? 'Next' : 'Start', 'go')}{/if}
          </div>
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
  main { max-width: 900px; margin: 0 auto; padding: 24px; }
  header { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
  h1 { font-size: 20px; margin: 0; } h1:focus, h2:focus { outline: none; }
  h2 { font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--dim); margin: 22px 0 4px; }
  .head { display: flex; justify-content: space-between; align-items: flex-end; margin: 22px 0 4px; } .head h2 { margin: 0; } .small { font-size: 12px; padding: 1px 8px; }
  p { margin: 8px 0; } ul { list-style: none; margin: 0; padding: 0; }
  .muted { color: var(--dim); } .big { font-size: 16px; }
  .card { border: 1px solid var(--warm); border-radius: 6px; padding: 14px; margin: 16px 0; overflow-wrap: anywhere; }
  .bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 16px; } .bar label { display: flex; gap: 5px; align-items: center; }
  .bar input[type=search] { flex: 1 1 200px; min-width: 0; } .bar input[type=search], .bar select { font: inherit; background: var(--ctl); color: inherit; border: 1px solid var(--edge); border-radius: 4px; padding: 4px 8px; }
  .bar input::placeholder { color: var(--dim); opacity: 1; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .notice { border: 1px solid var(--line); border-left: 3px solid var(--warm); border-radius: 4px; padding: 8px 10px; } .notice.bad { border-left-color: var(--bad); }
  .empty { text-align: center; padding: 48px 0; color: var(--dim); }
  .row { display: grid; grid-template-columns: 24px minmax(0, 1fr) 150px 122px; gap: 12px; align-items: center; padding: 7px 6px 7px 9px; border-top: 1px solid var(--line); border-left: 3px solid transparent; }
  .row:hover { background: var(--hover); } .row.here { border-left-color: var(--accent); } .row.missing .name { color: var(--dim); }
  .name, .where { min-width: 0; overflow-wrap: anywhere; } .where { font-size: 12px; }
  .name small { display: block; color: var(--dim); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .sum { display: block; } .row .concept { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; white-space: normal; }
  .dot { display: grid; place-items: center; width: 22px; height: 22px; border: 1px solid var(--edge); border-radius: 50%; font-size: 11px; color: var(--dim); }
  .row.progress .dot { border-color: var(--warm); color: var(--warm); } .row.done .dot { background: #238636; border-color: #238636; color: #fff; } .row.done .name b { font-weight: 500; }
  .topicbox { margin-top: 10px; border: 1px solid var(--line); border-left: 3px solid var(--line); border-radius: 6px; } .topicbox.here { border-left-color: var(--accent); } .topicbox.won { border-left-color: #3fb950; }
  .thead h2 { display: flex; flex: 1; min-width: 0; margin: 0; font: inherit; color: inherit; text-transform: none; letter-spacing: 0; } .thead { display: flex; gap: 12px; align-items: center; padding: 8px 10px 8px 4px; } .fold { display: flex; gap: 8px; align-items: center; flex: 1; min-width: 0; border: 0; background: none; text-align: left; white-space: normal; padding: 2px 6px; }
  .tname { min-width: 0; overflow-wrap: anywhere; } .tname b { font-size: 14px; } .tname small { display: block; color: var(--dim); font-size: 12px; } .chev { color: var(--dim); width: 10px; }
  .meter { display: flex; flex-wrap: wrap; gap: 3px; width: 150px; justify-content: flex-end; } .meter i { width: 10px; height: 10px; border-radius: 2px; box-shadow: inset 0 0 0 1px #7d848b; } .meter :is(.done, .progress) { box-shadow: none; } .meter .done { background: #3fb950; } .meter .progress { background: var(--warm); }
  .count { min-width: 34px; text-align: right; font-variant-numeric: tabular-nums; color: var(--dim); } .upnext { padding: 0 12px 8px 28px; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .seg { display: inline-flex; } .seg button { border-radius: 0; } .seg button:not(:first-child) { margin-left: -1px; } .seg button:first-child { border-radius: 4px 0 0 4px; } .seg button:last-child { border-radius: 0 4px 4px 0; } .seg button[aria-pressed=true] { background: #3a3f44; border-color: var(--accent); }
  .missing .name small { white-space: normal; }
  .acts { display: flex; gap: 6px; justify-content: flex-end; }
  button, .btn { font: inherit; background: var(--ctl); color: inherit; border: 1px solid var(--edge); border-radius: 4px; padding: 3px 10px; cursor: pointer; text-decoration: none; white-space: nowrap; }
  button:hover:not(:disabled), .btn:hover { border-color: var(--accent); } button:disabled { opacity: 0.6; cursor: default; }
  .go { display: inline-block; background: #a85500; border-color: #a85500; color: #fff; }
  button:focus-visible, .btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  @container (max-width: 640px) { .row { grid-template-columns: 24px minmax(0, 1fr) auto; gap: 2px 12px; } .where { grid-column: 2; } .acts { grid-column: 3; grid-row: 1; } .meter { display: none; } }
  .hbadge { display: inline-block; padding: 0 6px; border: 1px solid var(--edge); border-radius: 8px; font-size: 11px; } .hbadge.local { border-color: var(--accent); color: var(--accent); } .hbadge.archived { color: var(--dim); border-style: dashed; } .row.archived .name { color: var(--dim); }
  .sync { margin-top: 28px; border-top: 1px solid var(--line); padding-top: 10px; } .sync summary { cursor: pointer; color: var(--dim); }
  .sync form { display: grid; grid-template-columns: 1fr 1fr; gap: 8px 12px; margin-top: 8px; } .sync label { display: flex; flex-direction: column; gap: 3px; font-size: 12px; color: var(--dim); } .sync .wide { grid-column: 1 / -1; flex-direction: row; align-items: center; gap: 8px; }
  .sync input:not([type=checkbox]) { font: inherit; background: var(--ctl); color: var(--fg); border: 1px solid var(--edge); border-radius: 4px; padding: 4px 8px; } .acts.left { justify-content: flex-start; align-items: center; }
</style>
