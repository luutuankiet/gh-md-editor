<script lang="ts">
  // The picked exercises, grouped by topic, bottom right of the list and of the Map. Makes a focus
  // session of them, or adds them to an unfinished one. The reader stays on the list.
  import { onMount, tick, type ComponentProps } from 'svelte';
  import { focus, loadFocus, rowsOfAll, saveForLater, setFocusItems, startFocus, undoStart, unfinished, type FocusRow, type FocusSession } from '../../../lib/focus.svelte';
  import { backTo, count, type FocusDone } from '../../../lib/map-focus';
  import { clearPicks, finishPicks, includeLeft, namePicks, oldDraft, PICK_KEY, pickId, picks, restore, selectMode, snapshot, takeOutPicks, undoPicks } from '../../../lib/pick.svelte';
  import { PICK_LIMIT } from '../../../lib/pick-set';
  import { map } from '../../../lib/map-store.svelte';
  import { fleet, home, titleOf } from '../../../lib/exercises-home.svelte';
  import { hours } from '../../../lib/hours';
  import { LEFT_OUT_WORDS, STATE_WORDS } from '../../../lib/learn-words';
  import { UNPLACED_ID } from '../../../lib/learning-graph';
  import ActionIcon from './ActionIcon.svelte';
  import RuleLine from './RuleLine.svelte';

  let { order, filterOn, hiddenByFilter, elsewhere, hideDone, onMap = false, onrow, onbox, onshow }: Pick<ComponentProps<typeof RuleLine>, 'hiddenByFilter' | 'elsewhere' | 'hideDone'> & {
    onMap?: boolean;        // floats over the Map, which has its own Escape and says the counts itself
    onrow?: (id: string | null) => void;   // the row under the pointer or with the keyboard: an exercise or a topic
    onbox?: (box: { w: number; h: number } | null) => void;   // its size, null while it is not there
    onshow?: (id: string) => void;   // a press on an exercise's name; without it the name is plain text
    order: () => string[];  // the ids of the list as it is grouped now
    filterOn: boolean;      // the list hides some exercises, so picking a group adds only those shown
  } = $props();

  const OPEN_UP_TO = 20, ROWS = 50, TOLD_MS = 6000;
  const WIDTH = { least: 280, most: 640 }, LEAST_HEIGHT = 200;

  onMount(() => { if (!focus.loaded) void loadFocus(); });
  const active = $derived(focus.active ? focus.sessions[focus.active] ?? null : null);
  const n = $derived(picks.ids.size);
  const left = $derived(picks.left.length);

  // ---------- what is picked
  const inOrder = $derived.by(() => {
    if (!n) return [];
    return [...new Set([...order().filter((id) => picks.ids.has(id)), ...picks.ids.keys()])];
  });
  const rows = $derived(n ? rowsOfAll([{ id: 'picks', items: inOrder }]).get('picks')! : []);
  // An exercise nobody has any more stays in the panel, and out of the session.
  const goes = $derived(rows.filter((r) => r.state !== 'missing').map((r) => r.id));
  const gone = $derived(n - goes.length);

  const minutes = $derived.by(() => {
    const of = new Map<string, number>();
    if (!n) return of;
    for (const e of [...fleet.exercises, ...home.items]) {
      const id = pickId(e);
      if (e.lesson?.minutes && picks.ids.has(id)) of.set(id, e.lesson.minutes);
    }
    return of;
  });
  const time = $derived.by(() => {
    let [sum, unset] = [0, 0];
    for (const id of goes) { const m = minutes.get(id); if (m) sum += m; else unset++; }
    return sum ? { text: `about ${hours(sum * 60_000)}`, unset } : null;
  });

  type Group = { key: string; title: string; skill: string; rows: FocusRow[] };
  const waiting = $derived(!map.loaded && !map.graph);  // grouping now would regroup under the reader's eyes
  const groups = $derived.by(() => {
    const graph = map.graph;
    const all = new Map<string, Group>();
    for (const r of rows) {
      const up = graph?.node(r.id) ? graph.upward(r.id) : [];
      const at = up.findIndex((id) => id !== UNPLACED_ID && graph!.node(id)?.kind === 'topic');
      const key = at < 0 ? `set:${r.set}` : up[at];
      let group = all.get(key);
      if (!group) {
        const skill = at < 0 ? undefined : up.slice(at + 1).find((id) => graph!.node(id)?.kind === 'skill');
        group = { key, title: at < 0 ? r.setTitle : graph!.node(key)!.title, skill: skill && graph!.node(skill)!.title !== graph!.node(key)!.title ? graph!.node(skill)!.title : '', rows: [] };
        all.set(key, group);
      }
      group.rows.push(r);
    }
    return [...all.values()];
  });
  let turned = $state<Record<string, boolean>>({});  // groups the reader opened or closed
  let upTo = $state<Record<string, number>>({});
  const isOpen = (key: string) => turned[key] ?? n <= OPEN_UP_TO;
  $effect(() => { if (!n) { turned = {}; upTo = {}; if (!left) namePicks(null); } });

  // The closest parent all picks share, else their set, else a plain name.
  const suggested = $derived.by(() => {
    const ids = goes.length ? goes : inOrder;
    if (!ids.length) return '';
    const graph = map.graph;
    if (graph && ids.every((id) => graph.node(id))) {
      let shared = graph.upward(ids[0]).slice(1);
      for (const id of ids) {
        if (!shared.length) break;
        const up = new Set(graph.upward(id));
        shared = shared.filter((x) => up.has(x));
      }
      const at = shared.find((x) => x !== UNPLACED_ID);
      if (at) return graph.node(at)!.title;
    }
    const sets = new Set(ids.map((id) => id.slice(3).split('/')[0]));
    return sets.size === 1 ? titleOf([...sets][0]) : 'Focus session';
  });
  const title = $derived(picks.name ?? suggested);
  const named = () => title.trim() || suggested;

  // ---------- messages
  type Said = { text: string; undo: () => void; back?: FocusDone['back'] };
  let said = $state<Said | null>(null);
  $effect(() => { if (n || left) said = null; });
  $effect(() => { if (picks.on) said = null; });

  let told = $state('');
  $effect(() => {
    const text = picks.told?.text ?? '';
    told = text;
    if (!text) return;  // not `told`: reading it here would run this again when the timer empties it
    const timer = setTimeout(() => (told = ''), TOLD_MS);
    return () => clearTimeout(timer);
  });

  let spoken = $state('');
  let before: number | null = null;
  $effect(() => {
    const by = n - (before ?? n);
    before = n;
    if (by && !onMap) spoken = n ? `${Math.abs(by)} ${by > 0 ? 'added' : 'removed'}, ${n} picked` : '';
  });

  // ---------- making a session
  let busy = $state(false);
  let undoButton = $state<HTMLButtonElement>();
  // Undo of a session also brings the picks back.
  async function finish(text: string, undo: () => void, back?: Said['back']) {
    const kept = snapshot();
    finishPicks();
    await say({ text: focus.saveError ? `${text} Not saved yet: ${focus.saveError}` : text, undo: () => { undo(); restore(kept); said = null; }, back });
  }
  // The buttons go away with the picks, so the keyboard moves on: to the rule line while Select is on, else to Undo.
  async function say(next: Said) {
    said = next;
    await tick();
    (picks.on && panel?.querySelector<HTMLElement>('[role=combobox]') || undoButton)?.focus();
  }
  async function start() {
    if (!goes.length || busy) return;
    const was = active;
    busy = true;
    const { session } = await startFocus({ kind: 'custom', id: null }, named(), goes);
    busy = false;
    await finish(`Focus started with ${count(session.items.length)}.${was ? ` "${was.title}" is kept.` : ''}`,
      () => void undoStart(session.id, was?.id ?? null, true),
      was ? backTo(was, session) : undefined);
  }
  async function goBack(back: NonNullable<Said['back']>) {
    const done = await back.run();
    said = { text: done.text, undo: () => { void done.undo(); said = null; } };
  }
  function save() {
    const [name, items] = [named(), goes];
    const id = saveForLater(name, items);
    void finish(`Saved "${name}" for later with ${count(items.length)}. It is in Focus sessions.`, () => void undoStart(id, null, true));
  }
  function clear() {
    clearPicks();
    void say({ text: 'Picks cleared.', undo: () => { undoPicks(); said = null; } });
  }

  const sessions = $derived(n ? [...unfinished()].sort((a, b) => Number(b.id === focus.active) - Number(a.id === focus.active)) : []);
  const freshFor = (s: FocusSession) => { const has = new Set(s.items); return goes.filter((id) => !has.has(id)); };
  /** Why the picks cannot go into this session; empty when they can. */
  const fullFor = (s: FocusSession) => (s.items.length + freshFor(s).length > PICK_LIMIT ? `A focus session holds ${PICK_LIMIT.toLocaleString('en')} exercises. These would not all fit.` : '');
  function addTo(to: FocusSession) {
    menu = false;
    const fresh = freshFor(to);
    const already = goes.length - fresh.length;
    if (fresh.length) void setFocusItems(to.id, [...to.items, ...fresh]);
    void finish(`${fresh.length} added to "${to.title}".${already ? ` ${already} already in it.` : ''}`, () => {
      const items = focus.sessions[to.id]?.items;
      const mine = new Set(fresh);
      if (items && fresh.length) void setFocusItems(to.id, items.filter((id) => !mine.has(id)));
    });
  }

  // ---------- the menu of sessions
  let menu = $state(false);
  let menuButton = $state<HTMLButtonElement>();
  let menuList = $state<HTMLElement>();
  async function openMenu() {
    menu = !menu;
    await tick();
    menuList?.querySelector<HTMLElement>('button:not(:disabled)')?.focus();
  }
  function menuKeys(e: KeyboardEvent) {
    if (e.key === 'Escape') { menu = false; menuButton?.focus(); }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const all = [...menuList!.querySelectorAll<HTMLElement>('button:not(:disabled)')];
      const at = all.indexOf(document.activeElement as HTMLElement);
      all.at((at + (e.key === 'ArrowDown' ? 1 : -1)) % all.length)?.focus();
    } else return;
    e.preventDefault();
    e.stopPropagation();
  }

  // ---------- taking out
  let list = $state<HTMLElement>();
  const outButtons = () => [...(list?.querySelectorAll<HTMLElement>('[data-out]') ?? [])];
  async function takeOut(key: string, ids: string[]) {
    const all = outButtons().map((b) => b.dataset.out!);
    const at = all.indexOf(key);
    const near = [...all.slice(at + 1), ...all.slice(0, at).reverse()];
    takeOutPicks(ids);
    await tick();
    const now = new Map(outButtons().map((b) => [b.dataset.out!, b]));
    now.get(near.find((k) => now.has(k)) ?? '')?.focus();
  }
  function deleteKey(e: KeyboardEvent, key: string, ids: string[]) {
    if (e.key !== 'Delete' && e.key !== 'Backspace') return;
    e.preventDefault();
    e.stopPropagation();
    void takeOut(key, ids);
  }

  // ---------- place and size, remembered in this browser
  const LOOK = 'gmd.learn.pickpanel';
  type Look = { folded: boolean; width: number; height: number | null };
  function readLook(): Look {
    const first: Look = { folded: false, width: 320, height: null };
    try {
      const o = JSON.parse(localStorage.getItem(LOOK) ?? '{}');
      return { folded: o.folded === true, width: Number(o.width) || first.width, height: Number(o.height) || null };
    } catch { return first; }
  }
  const look = $state(readLook());
  let folded = $state(oldDraft || look.folded);
  function keepLook() { try { localStorage.setItem(LOOK, JSON.stringify(look)); } catch { /* storage refused */ } }
  function fold(to: boolean) { folded = to; look.folded = to; menu = false; keepLook(); }

  let panel = $state<HTMLElement>();
  let [wide, high] = $state([0, 0]);
  $effect(() => { onbox?.(panel && wide ? { w: wide, h: high } : null); });
  $effect(() => { if (panel) return () => { onbox?.(null); onrow?.(null); }; });
  const row = (e: Event) => onrow?.((e.target as HTMLElement).closest<HTMLElement>('[data-id]')?.dataset.id ?? null);
  function resize(e: PointerEvent) {
    const corner = e.currentTarget as HTMLElement;
    const box = panel!.getBoundingClientRect();
    corner.setPointerCapture(e.pointerId);
    const move = (m: PointerEvent) => {
      look.width = Math.round(Math.min(WIDTH.most, Math.max(WIDTH.least, box.width + e.clientX - m.clientX)));
      look.height = Math.round(Math.max(LEAST_HEIGHT, box.height + e.clientY - m.clientY));
    };
    const stop = () => { corner.removeEventListener('pointermove', move); keepLook(); };
    corner.addEventListener('pointermove', move);
    corner.addEventListener('lostpointercapture', stop, { once: true });
    e.preventDefault();
  }

  // ---------- keys
  // Noted before anything reacts to the key: the page updates between two listeners,
  // and one Escape must not close a menu and also turn Select off.
  let taken = false;
  function note(e: KeyboardEvent) {
    if (e.key === 'Escape') taken = !!document.querySelector('dialog[open], [aria-modal="true"], [role=menu], .over:not([role=status])');
  }
  const typing = (e: Event) => !!(e.target as HTMLElement).closest?.('input, textarea, select, [contenteditable]:not([contenteditable=false]), .cm-editor, .monaco-editor');
  // An empty line has no typing to undo, so there the keys undo what the message says.
  const nothingTyped = (e: Event) => !!said && e.target instanceof HTMLInputElement && !e.target.value;
  function keys(e: KeyboardEvent) {
    if (e.defaultPrevented || typing(e) && !nothingTyped(e) || !panel?.offsetParent) return;
    if (e.key === 'Escape') { if (!onMap && !taken && picks.on) selectMode(false); return; }
    if (e.key.toLowerCase() !== 'z' || !(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return;
    if (document.querySelector('dialog[open], [aria-modal="true"]')) return;
    if (said) said.undo(); else if (picks.canUndo) undoPicks(); else return;
    e.preventDefault();
  }
  function outside(e: PointerEvent) {
    if (menu && !(e.target as HTMLElement).closest('.addto')) menu = false;
  }
  const none = $derived(goes.length ? '' : 'None of these exercises is available.');
</script>

<svelte:window onkeydowncapture={note} onkeydown={keys} onpointerdown={outside} />

<span class="vh" role="status">{said?.text || (onMap ? '' : told) || spoken}</span>

{#snippet startButton()}
  <button type="button" class="go" disabled={busy || !goes.length} title={none || (active ? `Make a session of these and start it. "${active.title}" is kept.` : 'Make a session of these and start it')} onclick={() => void start()}><ActionIcon name="focus" />Start focus</button>
{/snippet}

{#if picks.showing || said || told}
  <div class="pickpanel" class:onmap={onMap} role="region" aria-label="Picked exercises" bind:this={panel} bind:offsetWidth={wide} bind:offsetHeight={high} onpointerover={row} onpointerleave={() => onrow?.(null)} onfocusin={row} onfocusout={() => onrow?.(null)} style:width={n && folded && !said ? 'max-content' : `${look.width}px`} style:max-height={n && !folded && look.height ? `min(60${onMap ? '%' : 'vh'}, ${look.height}px)` : undefined}>
    {#if told}<p class="line told">{told}</p>{/if}
    {#if (picks.on || !said && (left || n)) && !(n && folded)}<RuleLine {filterOn} {hiddenByFilter} {elsewhere} {hideDone} />{/if}
    {#if said}
      <p class="line">{said.text}</p>
      <div class="buttons">
        <button type="button" title="Undo ({PICK_KEY}+Z)" bind:this={undoButton} onclick={said.undo}><ActionIcon name="clear" />Undo</button>
        {#if said.back}<button type="button" class="shrink" title="Make it the active session again" onclick={() => void goBack(said!.back!)}><ActionIcon name="back" /><span class="cut">{said.back.label}</span></button>{/if}
        <button type="button" class="bare end" aria-label="Close" title="Close this message" onclick={() => (said = null)}><span class="codicon codicon-close" aria-hidden="true"></span></button>
      </div>
    {:else if !n && !left}
      {#if picks.on}
        <div class="head"><span class="grow">Click exercises to pick them.</span><button type="button" title="Stop picking (Esc)" onclick={() => selectMode(false)}>Stop</button></div>
        {#if onMap && picks.on}<p class="line small dim">Hold Space and drag to move the Map.</p>{/if}
      {/if}
    {:else}
      {#if n && !folded}<div class="corner" aria-hidden="true" title="Drag to resize" onpointerdown={resize}></div>{/if}
      <div class="head">
        {#if n}
          <button type="button" class="bare fold" aria-expanded={!folded} title={folded ? 'Show the picked exercises' : 'Fold to one line'} onclick={() => fold(!folded)}>
            <span class="codicon codicon-chevron-{folded ? 'up' : 'down'}" aria-hidden="true"></span><span class="n">{n.toLocaleString('en')} picked</span>
          </button>
          <span class="time dim" title={time?.unset ? `${time.unset} ${time.unset === 1 ? 'has' : 'have'} no time set` : undefined}>{#if time}· {time.text}{/if}</span>
        {:else}
          <span class="grow">Nothing picked. {left.toLocaleString('en')} left out: {LEFT_OUT_WORDS}.</span>
          <button type="button" title="Pick them anyway" onclick={includeLeft}><ActionIcon name="add" />Include</button>
        {/if}
        {#if n && folded}
          {@render startButton()}
        {:else}
          {#if n && picks.canUndo}<button type="button" class="bare" aria-label="Undo the last change" title="Undo the last change ({PICK_KEY}+Z)" onclick={undoPicks}><ActionIcon name="clear" /></button>{/if}
          <button type="button" title="Take all of them out" onclick={clear}>Clear</button>
        {/if}
      </div>
      {#if onMap && picks.on}<p class="line small dim">Hold Space and drag to move the Map.</p>{/if}
      {#if n && !folded}
        {#if left}
          <div class="head small"><span class="grow dim">{left.toLocaleString('en')} left out: {LEFT_OUT_WORDS}</span><button type="button" title="Pick them too" onclick={includeLeft}><ActionIcon name="add" />Include</button></div>
        {/if}
        {#if gone}<p class="line small dim">{gone} not available, so not in the session.</p>{/if}
        {#if filterOn}<p class="line small dim">A filter is on. Picking a group adds only the exercises you see.</p>{/if}
        <div class="list" bind:this={list}>
          {#if waiting}
            <p class="line small dim">Loading the topics…</p>
          {:else}
            {#each groups as g (g.key)}
              {@const open = isOpen(g.key)}
              {@const ids = g.rows.map((r) => r.id)}
              <!-- svelte-ignore a11y_no_static_element_interactions -->
              <div class="row group" data-id={g.key.startsWith('set:') ? undefined : g.key} onkeydown={(e) => deleteKey(e, g.key, ids)}>
                <button type="button" class="bare name" aria-expanded={open} title={g.skill ? `${g.title}, in ${g.skill}` : g.title} onclick={() => (turned[g.key] = !open)}>
                  <span class="codicon codicon-chevron-{open ? 'down' : 'right'}" aria-hidden="true"></span><span class="cut">{g.title}</span>{#if g.skill}<span class="cut skill dim">{g.skill}</span>{/if}
                </button>
                <span class="dim num">{g.rows.length.toLocaleString('en')}</span>
                <button type="button" class="bare out" data-out={g.key} aria-label="Take out all of {g.title}" title="Take out all {g.rows.length} (Delete)" onclick={() => void takeOut(g.key, ids)}><span class="codicon codicon-close" aria-hidden="true"></span></button>
              </div>
              {#if open}
                {#each g.rows.slice(0, upTo[g.key] ?? ROWS) as r (r.id)}
                  {@const m = minutes.get(r.id)}
                  <!-- svelte-ignore a11y_no_static_element_interactions -->
                  <div class="row item" class:missing={r.state === 'missing'} data-id={r.id} onkeydown={(e) => deleteKey(e, r.id, [r.id])}>
                    {#if onshow && r.state !== 'missing'}<button type="button" class="bare show" title="{r.title}. Show it on the Map" onclick={() => onshow(r.id)}><span class="cut">{r.title}</span></button>
                    {:else}<span class="cut grow" title={r.title}>{r.title}</span>{/if}
                    {#if r.state === 'missing'}<span class="dim num" title={STATE_WORDS.missing.means}>{STATE_WORDS.missing.word}</span>
                    {:else}
                      {#if !r.here && r.away[0]?.host}<span class="dim num host cut" title="This exercise is on {r.away[0].host}">on {r.away[0].host}</span>{/if}
                      {#if m}<span class="dim num">{hours(m * 60_000)}</span>{/if}
                    {/if}
                    <button type="button" class="bare out" data-out={r.id} aria-label="Take out {r.title}" title="Take out (Delete)" onclick={() => void takeOut(r.id, [r.id])}><span class="codicon codicon-close" aria-hidden="true"></span></button>
                  </div>
                {/each}
                {@const more = g.rows.length - (upTo[g.key] ?? ROWS)}
                {#if more > 0}<button type="button" class="bare more" onclick={() => (upTo[g.key] = (upTo[g.key] ?? ROWS) + ROWS)}>Show {Math.min(ROWS, more)} more</button>{/if}
              {/if}
            {/each}
          {/if}
        </div>
        <div class="foot">
          <label><span class="dim">Name</span><input type="text" aria-label="Name of the new session" title="Name it so you recognise it in Focus sessions." maxlength="300" value={title} disabled={busy}
            oninput={(e) => namePicks(e.currentTarget.value)} onkeydown={(e) => { if (e.key === 'Escape') { namePicks(null); e.currentTarget.blur(); e.preventDefault(); e.stopPropagation(); } else if (e.key === 'Enter' && !e.isComposing) void start(); }} /></label>
          <div class="buttons under">
            {@render startButton()}
            <button type="button" disabled={busy || !goes.length} title={none || 'Make a session of these without starting it'} onclick={save}><span class="codicon codicon-bookmark" aria-hidden="true"></span>Save for later</button>
            {#if sessions.length === 1}
              {@const only = sessions[0]}
              {@const full = none || fullFor(only)}
              <button type="button" class="shrink" disabled={busy || !!full} title={full || `Add these to the end of "${only.title}"`} onclick={() => addTo(only)}><ActionIcon name="add" /><span class="cut">Add to "{only.title}"</span></button>
            {:else if sessions.length}
              <div class="addto">
                <button type="button" bind:this={menuButton} disabled={busy || !goes.length} aria-haspopup="menu" aria-expanded={menu} title={none || 'Add these to a session you already have'} onclick={() => void openMenu()}><ActionIcon name="add" />Add to…</button>
                {#if menu}
                  <div class="menu" role="menu" tabindex="-1" aria-label="Add to a session" bind:this={menuList} onkeydown={menuKeys}>
                    {#each sessions as s (s.id)}
                      {@const full = fullFor(s)}
                      <button type="button" role="menuitem" class="bare" disabled={!!full} title={full || s.title} onclick={() => addTo(s)}><span class="cut grow">{s.title}</span>{#if s.id === focus.active}<span class="dim">Active</span>{/if}<span class="dim num">{s.items.length}</span></button>
                    {/each}
                  </div>
                {/if}
              </div>
            {/if}
          </div>
        </div>
      {/if}
    {/if}
  </div>
{/if}

<style>
  .pickpanel { position: sticky; bottom: 12px; z-index: 15; box-sizing: border-box; display: flex; flex-direction: column; gap: 8px; max-width: 100%; max-height: 60vh; margin: 16px 0 0 auto; padding: 10px 12px; font-size: 13px;
    background: var(--ctl, #2a2c2e); border: 1px solid var(--edge, #757a80); border-radius: 6px; box-shadow: 0 4px 16px rgb(0 0 0 / 45%); }
  .pickpanel.onmap { position: absolute; right: 12px; bottom: 12px; max-width: calc(100% - 24px); max-height: 60%; margin: 0; }
  .corner { position: absolute; top: -4px; left: -4px; width: 14px; height: 14px; cursor: nwse-resize; touch-action: none; }
  .corner::after { content: ''; position: absolute; top: 6px; left: 6px; width: 6px; height: 6px; border: solid var(--edge, #757a80); border-width: 2px 0 0 2px; border-radius: 2px 0 0; }
  .corner:hover::after { border-color: var(--accent, #58a6ff); }
  .head, .buttons, .row, label { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .buttons { flex-wrap: wrap; }
  .grow { flex: 1 1 0; min-width: 0; }
  .time { flex: 1 1 auto; white-space: nowrap; }
  .end { margin-left: auto; }
  .line { margin: 0; overflow-wrap: anywhere; }
  .told { padding-left: 8px; border-left: 2px solid var(--accent, #58a6ff); }
  .small { font-size: 12px; }
  .n { font-weight: 600; font-variant-numeric: tabular-nums; }
  .dim { color: var(--dim, #a0a0a0); }
  .num { flex: none; font-size: 12px; font-variant-numeric: tabular-nums; }
  .cut { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .vh { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .list { flex: 0 1 auto; min-height: 60px; overflow-y: auto; margin: 0 -12px; padding: 4px 12px; border: solid var(--line, #3c3f42); border-width: 1px 0; }
  .row { min-height: 26px; }
  .group .name { flex: 1 1 0; min-width: 0; justify-content: flex-start; font-weight: 600; }
  .group .name .cut:not(.skill) { flex: 0 1 auto; }
  .skill { flex: none; max-width: 40%; font-weight: 400; font-size: 12px; }
  .item { padding-left: 20px; }
  .show { flex: 1 1 0; min-width: 0; padding-left: 0; }
  .show:hover { text-decoration: underline; }
  .item:hover, .group:hover { background: rgb(255 255 255 / 5%); }
  .host { flex: 0 1 auto; max-width: 110px; }
  .missing > .grow { color: var(--dim, #a0a0a0); }
  .more { margin-left: 20px; color: var(--accent, #58a6ff); }
  .foot { display: flex; flex-direction: column; gap: 8px; }
  input { flex: 1 1 0; min-width: 0; padding: 3px 8px; font: inherit; color: inherit; background: var(--bg, #1e1e1e); border: 1px solid var(--edge, #757a80); border-radius: 4px; }
  input:focus-visible, button:focus-visible { outline: 2px solid var(--accent, #58a6ff); outline-offset: 1px; }
  button { display: inline-flex; flex: none; align-items: center; gap: 6px; padding: 3px 10px; font: inherit; color: inherit; background: none; border: 1px solid var(--edge, #757a80); border-radius: 4px; cursor: pointer; white-space: nowrap; }
  button:hover:not(:disabled) { border-color: var(--accent, #58a6ff); }
  button:disabled { opacity: 0.6; cursor: default; }
  .shrink { flex: 0 1 auto; min-width: 0; max-width: 100%; }
  .bare { padding: 3px 4px; border-color: transparent; }
  .go { color: #fff; background: #a85500; border-color: #a85500; }
  .under { position: relative; }  /* the menu spans the panel, above the buttons */
  .menu { position: absolute; left: 0; right: 0; bottom: calc(100% + 4px); display: flex; flex-direction: column; box-sizing: border-box; max-height: 240px; padding: 4px; overflow-y: auto; background: var(--ctl, #2a2c2e); border: 1px solid var(--edge, #757a80); border-radius: 6px; box-shadow: 0 4px 16px rgb(0 0 0 / 45%); }
  .menu button { width: 100%; text-align: left; }
  .codicon { font-size: 14px; }
</style>
