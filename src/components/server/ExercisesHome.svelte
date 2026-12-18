<script lang="ts">
  // Home tab: every exercise on this server, whichever workspace holds it.
  // Nothing polls. The list loads when the tab is shown, when the server says
  // exercises changed, and on Refresh.
  import { onMount, tick } from 'svelte';
  import { home, loadHome, groupOf, exerciseUrl, twinOf, ago, forgetExercise, markExerciseComplete, type HomeExercise } from '../../lib/exercises-home.svelte';
  import DeleteExercisesDialog, { type DeleteRequest } from './DeleteExercisesDialog.svelte';
  import ExerciseRowMenu from './ExerciseRowMenu.svelte';
  import { copyExerciseLink } from '../../lib/exercise-link';

  let { folder, dirtyPaths, onDeleted, onOpenSettings }: {
    folder: string;
    dirtyPaths: string[];
    // This window confirmed the delete, so its unsaved tabs may go too.
    onDeleted: (paths: string[]) => void;
    onOpenSettings: () => void;
  } = $props();

  let root = $state<HTMLElement | null>(null);

  onMount(() => {
    const on = () => void loadHome(folder);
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
  const stats = $derived([
    counts.progress && `${counts.progress} in progress`,
    counts.new && `${counts.new} not started`,
    counts.done && `${counts.done} done`,
    counts.missing && `${counts.missing} not available`,
  ].filter(Boolean).join(', '));
  // The server sends newest activity first.
  const resume = $derived(home.items.find((i) => groupOf(i) === 'progress'));
  // With only a few rows the tools are noise, and a filter left on would hide rows with no way back.
  const tools = $derived(home.items.length > 8);
  const mixed = $derived(home.items.some((i) => i.inWorkspace) && home.items.some((i) => !i.inWorkspace));
  const shown = $derived.by(() => {
    if (!tools) return home.items;
    const words = home.query.toLowerCase().split(/\s+/).filter(Boolean);
    const rows = home.items.filter((i) => {
      const text = `${i.name} ${i.topic} ${i.projectName} ${i.project} ${i.task ?? ''}`.toLowerCase();
      return (home.show === 'all' || groupOf(i) === home.show) && (!home.hereOnly || !mixed || i.inWorkspace) && words.every((w) => text.includes(w));
    });
    return home.sort === 'name' ? rows.sort((a, b) => a.name.localeCompare(b.name) || a.topic.localeCompare(b.topic)) : rows;
  });
  const clear = () => { home.query = ''; home.show = 'all'; home.hereOnly = false; };
  const GROUPS = [['progress', 'In progress'], ['new', 'Not started'], ['done', 'Done'], ['missing', 'Not available']] as const;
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
    ...(i.state === 'done' ? [] : [{ label: 'Mark complete', run: () => void act(markExerciseComplete(i.path), () => loadHome(folder)) }]),
    { label: 'Copy link', run: () => void copyExerciseLink(i.path, { full: twinOf(i) }) },
    { label: 'Delete…', danger: true, run: () => ask([i]) },
    { label: `Delete topic ${i.topic}…`, danger: true, run: () => askTopic(i) },
  ];
</script>

{#snippet open(i: HomeExercise, label: string, cls: string)}
  {#if i.inWorkspace}
    <button type="button" class={cls} aria-label="{label} {i.name}" onclick={() => openHere(i)}>{label}</button>
  {:else}
    <a class="btn {cls}" href={exerciseUrl(i)} target="_blank" aria-label="{label} {i.name} in {i.projectName}, new tab" title="Opens {i.projectName} in a new tab">{label} ↗</a>
  {/if}
{/snippet}

<div class="home" bind:this={root}>
  <main>
    <header>
      <div>
        <h1 tabindex="-1">Exercises</h1>
        {#if stats}<div class="muted stats">{stats}</div>{/if}
      </div>
      <button type="button" disabled={home.loading} onclick={() => void loadHome(folder, true)}>{home.loading ? 'Loading…' : 'Refresh'}</button>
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

    {#if home.loaded && !home.error && !home.items.length}
      <p class="empty"><strong>No exercises here yet</strong><br />Ask your agent for one while you work. It appears here when its folder exists.</p>
    {/if}

    {#if resume}
      <section class="card" aria-label="Pick back up">
        <div class="muted">Pick back up</div>
        <div><strong class="big">{resume.name}</strong> <span class="muted">{resume.topic}, in {resume.projectName}, {ago(resume.lastActivity)}</span></div>
        {#if resume.task}<p>{resume.task}</p>{/if}
        {#if resume.lastMessage}<p class="muted">Last hint: {resume.lastMessage}</p>{/if}
        {@render open(resume, 'Continue', 'go')}
      </section>
    {/if}

    {#if tools}
      <div class="bar">
        <input type="search" aria-label="Search exercises" placeholder="Search exercises" bind:value={home.query} />
        <select aria-label="Show" bind:value={home.show}><option value="all">All states</option><option value="progress">In progress</option><option value="new">Not started</option><option value="done">Done</option></select>
        <select aria-label="Sort" bind:value={home.sort}><option value="recent">Recent first</option><option value="name">Name</option></select>
        {#if mixed}<label><input type="checkbox" bind:checked={home.hereOnly} /> This workspace only</label>{/if}
      </div>
      {#if !shown.length}<p class="empty">Nothing matches. <button type="button" onclick={clear}>Clear</button></p>{/if}
    {/if}
    <div class="sr" aria-live="polite">{tools && shown.length < home.items.length ? `${shown.length} of ${home.items.length} exercises shown` : ''} {said}</div>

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
              {@const t = topicDone.get(i.topicPath)}
              <li class="row" class:here={i.inWorkspace} class:missing={i.missing} data-path={i.path} oncontextmenu={rowMenu}>
                <span class="name"><b>{i.name}</b>{#if i.missing}<small>{i.path}</small>{:else if i.task}<small>{i.task}</small>{/if}</span>
                <span class="topic">{i.topic} <span class="muted">{t?.[0]}/{t?.[1]}</span></span>
                <span class="where muted">{i.projectName}{i.inWorkspace ? ' (open now)' : ''}<br />{ago(i.lastActivity)}{#if i.chats.length}, {i.chats.length} chat{i.chats.length > 1 ? 's' : ''}{/if}</span>
                <span class="acts">
                  {#if !i.missing}{@render open(i, 'Open', '')}{/if}
                  {#if i.missing}<button type="button" aria-label="Forget {i.name}" title="Its folder is gone. Remove it from this list." onclick={() => void act(forgetExercise(i.path), () => afterRemoval([i.path], `${i.name} forgotten`))}>Forget</button>
                  {:else}<ExerciseRowMenu name={i.name} items={actions(i)} />{/if}
                </span>
              </li>
            {/each}
          </ul>
        </section>
      {/if}
    {/each}
  </main>
</div>
{#if asking}<DeleteExercisesDialog request={asking} {dirtyPaths} onclose={closed} />{/if}

<style>
  .home {
    --bg: #1e1e1e; --fg: #d0d0d0; --dim: #a0a0a0; --line: #383838; --ctl: #2a2c2e; --edge: #555; --hover: #272a2c; --accent: #58a6ff; --warm: #e58520; --bad: #f48771;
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
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .notice { border: 1px solid var(--line); border-left: 3px solid var(--warm); border-radius: 4px; padding: 8px 10px; } .notice.bad { border-left-color: var(--bad); }
  .empty { text-align: center; padding: 48px 0; color: var(--dim); }
  .row { display: grid; grid-template-columns: minmax(0, 1fr) 150px 170px 112px; gap: 12px; align-items: center; padding: 7px 6px 7px 9px; border-top: 1px solid var(--line); border-left: 3px solid transparent; }
  .row:hover { background: var(--hover); } .row.here { border-left-color: var(--accent); } .row.missing .name, .row.missing .topic { color: var(--dim); }
  .name, .topic, .where { min-width: 0; overflow-wrap: anywhere; } .where { font-size: 12px; }
  .name small { display: block; color: var(--dim); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .missing .name small { white-space: normal; }
  .acts { display: flex; gap: 6px; justify-content: flex-end; }
  button, .btn { font: inherit; background: var(--ctl); color: inherit; border: 1px solid var(--edge); border-radius: 4px; padding: 3px 10px; cursor: pointer; text-decoration: none; white-space: nowrap; }
  button:hover:not(:disabled), .btn:hover { border-color: var(--accent); } button:disabled { opacity: 0.6; cursor: default; }
  .go { display: inline-block; background: #a85500; border-color: #a85500; color: #fff; }
  button:focus-visible, .btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  @container (max-width: 640px) { .row { grid-template-columns: minmax(0, 1fr) auto; gap: 2px 12px; } .topic, .where { grid-column: 1; } .acts { grid-column: 2; grid-row: 1; } }
</style>
