<script lang="ts">
  // `Pick by rule`, at the top of the pick panel: type a rule such as `git,state:new`,
  // see how many exercises it takes, add them. Each added rule stays as a chip.
  import { onMount, tick } from 'svelte';
  import { parse, plain, readback, select, SelectError, type Selection } from '../../../../server/select-syntax.mjs';
  import { fleet } from '../../../lib/exercises-home.svelte';
  import { focus } from '../../../lib/focus.svelte';
  import { LEFT_OUT_WORDS } from '../../../lib/learn-words';
  import { map } from '../../../lib/map-store.svelte';
  import { addByRule, dropRule, picks, selectMode } from '../../../lib/pick.svelte';
  import { pickRule, showWouldAdd } from '../../../lib/pick-rule.svelte';
  import { PICK_LIMIT } from '../../../lib/pick-set';
  import { selectIndex } from '../../../lib/select-index';
  import { accept, countInRule, examples, nearName, suggest, type Suggestion } from '../../../lib/select-suggest';
  import ActionIcon from './ActionIcon.svelte';

  let { filterOn = false, messageBelow = false, hiddenByFilter, elsewhere, hideDone }: {
    messageBelow?: boolean;                                                      // buttons stand right under the line, so the list must not cover them
    elsewhere?: (ids: readonly string[]) => number;                              // how many of these this list never shows: only another host has them
    filterOn?: boolean;
    hiddenByFilter?: (ids: readonly string[]) => number;                         // how many of these the filter hides
    hideDone?: { hidden: (ids: readonly string[]) => number; show: () => void };  // given while `Hide done` is on
  } = $props();

  const PAUSE_MS = 150, IDLE_WAIT_MS = 2000, LIST_HEIGHT = 300, FEW_ROWS = 80, EDGE = 12;
  const n = (count: number) => count.toLocaleString('en');
  const exercises = (count: number) => `${n(count)} ${count === 1 ? 'exercise' : 'exercises'}`;

  const sentence = (text: string) => (/[.?]$/.test(text) ? text : `${text}.`);

  // ---------- the index: made in a quiet moment, or on the first focus
  const whenIdle = (run: () => void) => {
    if (!('requestIdleCallback' in window)) { const timer = setTimeout(run, 300); return () => clearTimeout(timer); }
    const id = requestIdleCallback(run, { timeout: IDLE_WAIT_MS });
    return () => cancelIdleCallback(id);
  };
  let wanted = $state(!!pickRule.text);
  onMount(() => whenIdle(() => (wanted = true)));
  // As text, so that a session that only changed its timer does not rebuild the index.
  const sessionText = $derived(wanted ? JSON.stringify(Object.values(focus.sessions).map(({ id, title, items }) => ({ id, title, items }))) : '[]');
  const index = $derived(wanted && map.loaded && map.graph
    ? selectIndex(map.graph, JSON.parse(sessionText), fleet.host || fleet.settings?.defaultHost || '') : null);
  // The example in the empty line names something of the reader's own, so that it finds something.
  let example = $state('');
  $effect(() => {
    const made = index;
    if (made) return whenIdle(() => (example = examples(made).find((s) => !s.insert.startsWith('state:'))?.insert ?? ''));
  });

  // ---------- what the rule takes
  let settled = $state(pickRule.text);  // the text the result is about
  let checked = $state(false);          // Enter, or left the line: an unfinished rule is now an error
  let withLeft = $state(false);         // finished ones too
  let timer: ReturnType<typeof setTimeout> | undefined;
  $effect(() => {
    const text = pickRule.text;
    timer = setTimeout(() => (settled = text), PAUSE_MS);
    return () => clearTimeout(timer);
  });

  type Result = { selection: Selection; words: string } | { problem: SelectError };
  const result = $derived.by((): Result | null => {
    if (!index || !settled.trim()) return null;
    try { return { selection: select(index, settled), words: readback(parse(settled), index) }; }
    catch (e) { if (e instanceof SelectError) return { problem: e }; throw e; }
  });
  const problem = $derived(result && 'problem' in result ? result.problem : null);
  const good = $derived(result && 'selection' in result ? result : null);
  const isEmpty = (s: Selection) => !s.picked.length && !s.left.length;
  // A name nothing is called may be half typed. Without it the rule would add what `--exclude` was to leave out.
  const missing = $derived(good?.selection.notes.filter((note) => note.kind === 'no-match') ?? []);
  const fails = $derived(!!problem || missing.length > 0 || !!good && isEmpty(good.selection));
  const stale = $derived(pickRule.text !== settled);  // the result is still that of the text before

  // Still being typed: the last word does not work yet, and there is something to finish it with.
  const unfinished = $derived.by(() => {
    if (checked || !index || !problem && !missing.length) return false;  // a rule that reads well and finds nothing says so
    if (problem && !/^("[^"]*|\S*)\s*$/.test(settled.slice(problem.at))) return false;
    return suggest(index, settled, settled.length).length > 0;
  });

  const takes = $derived(good && !missing.length ? [...good.selection.picked, ...(withLeft ? good.selection.left : [])] : []);
  const fresh = $derived(takes.filter((id) => !picks.ids.has(id)));
  const tooMany = $derived(picks.ids.size + fresh.length > PICK_LIMIT);
  // A rule that brings in nothing new is still recorded: then dropping another rule leaves what this one names too.
  const isNewRule = $derived(takes.some((id) => !picks.ids.get(id)?.includes(settled.trim())));
  const canAdd = $derived(isNewRule && !tooMany);
  const hidden = $derived(hiddenByFilter ? hiddenByFilter(takes) : 0);
  const away = $derived(elsewhere ? elsewhere(takes) : 0);
  // Two groups, told apart: what the rule takes, and the finished ones it leaves out.
  const doneHidden = $derived(hideDone ? hideDone.hidden(takes) : 0);
  const leftHidden = $derived(hideDone && good && !missing.length && !withLeft ? hideDone.hidden(good.selection.left) : 0);
  const hiddenWords = $derived([
    doneHidden && `${n(doneHidden)} of the ${n(takes.length)} this rule takes`,
    leftHidden && (leftHidden === good?.selection.left.length ? `the ${n(leftHidden)} left out` : `${n(leftHidden)} of the ${n(good?.selection.left.length ?? 0)} left out`),
  ].filter(Boolean).join(' and '));
  $effect(() => showWouldAdd(canAdd ? fresh : []));
  $effect(() => () => showWouldAdd([]));

  const counted = (s: Selection) => (s.picked.length ? exercises(s.picked.length) : s.left.length ? '0 to do' : '0 exercises');
  const already = $derived(takes.length - fresh.length);

  // ---------- a rule that does not work
  const wordAt = (text: string, at: number) => {
    const from = text.slice(0, at).search(/[^\s,]*$/);
    return { from, to: at + text.slice(at).search(/[\s,]|$/) };
  };
  /** The rule put right, when there is one clear way. */
  function repaired(text: string, at: number): string {
    const { from, to } = wordAt(text, at);
    const word = text.slice(from, to);
    const tries: string[] = [];
    if ((text.split('"').length - 1) % 2) tries.push(`${text.trimEnd()}"`);
    else if (!text.includes('"')) tries.push(text.replace(/\s*,[\s,]*/g, ',').replace(/^[\s,]+|[\s,]+$/g, ''));
    if (/^@.*\+\d*$/.test(word)) tries.push(text.slice(0, from) + word.replace(/\+\d*$/, '') + text.slice(to));
    else if (/\w.*[+@]/.test(word) && !word.includes('"')) tries.push(`${text.slice(0, from)}"${word}"${text.slice(to)}`);
    return tries.find((t) => { try { parse(t); return t !== text; } catch { return false; } }) ?? '';
  }
  const fix = $derived(problem ? repaired(settled, problem.at) : '');
  const advice = $derived.by(() => {
    if (!problem?.fix || fix) return '';
    return /^(use|add|list) /.test(problem.fix) ? `${problem.fix[0].toUpperCase()}${problem.fix.slice(1)}.` : `For example: ${problem.fix}`;
  });
  const spot = $derived.by(() => {
    if (!problem) return null;
    const to = Math.max(wordAt(settled, problem.at).to, problem.at + 1);
    return { before: settled.slice(0, problem.at), wrong: settled.slice(problem.at, to).trimEnd() || '\u00a0\u00a0', after: settled.slice(to) };
  });
  // `git basics` means two names, and may have been meant as one.
  const oneName = $derived.by(() => {
    if (!index || !good || !/\S\s+\S/.test(settled)) return null;
    return suggest(index, settled, settled.length).find((s) => s.kind === 'name' && s.from === 0 && plain(s.label) === plain(settled.trim())) ?? null;
  });

  const near = $derived(index && missing.length ? nearName(index, settled) : null);

  // ---------- suggestions
  const uid = $props.id();
  let input = $state<HTMLInputElement>();
  let options = $state<HTMLElement>();
  let open = $state(false);
  let offered = $state.raw<Suggestion[]>([]);
  let moved = $state<number | null>(null);  // the row the arrow keys are on
  let place = $state({ above: true, height: LIST_HEIGHT });
  const shown = $derived(open && offered.length > 0);
  const at = $derived(shown ? moved ?? -1 : -1);  // the row Enter takes: only one the reader went to
  const tabRow = $derived(at < 0 && shown && pickRule.text.trim() && fails ? 0 : at);  // Tab also finishes a rule that does not work yet

  /** The part of the window where the list can be seen: the scrolled page and the Map's frame cut off the rest. */
  function seen(from: HTMLElement): { top: number; bottom: number } {
    let top = 0, bottom = window.innerHeight;
    for (let el = from.parentElement; el; el = el.parentElement) {
      if (getComputedStyle(el).overflowY === 'visible') continue;
      const edge = el.getBoundingClientRect();
      top = Math.max(top, edge.top); bottom = Math.min(bottom, edge.bottom);
    }
    return { top, bottom };
  }
  let caret = -1;  // where the list was last made for: a key released later must not make it again and lose the row
  function offer() {
    if (!index || !input) { offered = []; return; }
    caret = input.selectionStart ?? -1;
    offered = countInRule(index, pickRule.text, suggest(index, pickRule.text, input.selectionStart ?? pickRule.text.length));
    moved = null;
    const box = input.getBoundingClientRect(), { top, bottom } = seen(input);
    const [above, below] = [box.top - top - EDGE, bottom - box.bottom - EDGE];
    // Below, the list would lie on the chips or on Undo and take the clicks meant for them.
    const up = above > below || (chips.length > 0 || messageBelow) && above >= FEW_ROWS;
    place = { above: up, height: Math.min(LIST_HEIGHT, up ? above : below) };
    open = true;
  }
  // The first focus can come before the map is loaded.
  $effect(() => { if (index && document.activeElement === input) offer(); });

  function typed() { [checked, withLeft] = [false, false]; offer(); }
  function caretMoved() {
    if (open && input!.selectionStart !== caret) offer();
  }
  async function setText(to: string, caretTo = to.length) {
    pickRule.text = to;
    settle();
    await tick();
    input?.focus();
    input?.setSelectionRange(caretTo, caretTo);
    typed();
  }
  function settle() { clearTimeout(timer); settled = pickRule.text; }
  function take(s: Suggestion) {
    const next = accept(pickRule.text, s);
    void setText(next.text, next.caret);
  }
  async function move(by: 1 | -1) {
    if (!shown) { offer(); if (!offered.length) return; }
    moved = at < 0 ? (by > 0 ? 0 : offered.length - 1) : (at + by + offered.length) % offered.length;
    await tick();
    options?.children[moved]?.scrollIntoView({ block: 'nearest' });
  }

  function add() {
    settle();
    checked = true;
    if (!canAdd) { open = false; return; }  // the list can lie on the reason
    addByRule(takes, settled.trim());
    pickRule.text = '';
    settle();
    [open, checked, withLeft] = [false, false, false];
    input?.focus();
  }

  function keys(e: KeyboardEvent) {
    if (e.isComposing) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') void move(e.key === 'ArrowDown' ? 1 : -1);
    else if (e.key === 'Enter') { settle(); if (at >= 0) take(offered[at]); else add(); }
    else if (e.key === 'Tab' && !e.shiftKey && tabRow >= 0) take(offered[tabRow]);
    else if (e.key === 'Escape') {
      if (shown) open = false;
      else if (pickRule.text) { pickRule.text = ''; settle(); checked = false; }
      else { input?.blur(); if (picks.on) selectMode(false); }
    } else return;
    e.preventDefault();
    e.stopPropagation();
  }
  function left() { open = false; if (pickRule.text.trim()) { settle(); checked = true; } }

  // ---------- added rules
  const chips = $derived.by(() => {
    const all = new Map(picks.rules.map((rule) => [rule, { count: 0, only: 0 }]));
    for (const who of picks.ids.values()) for (const rule of who) {
      const chip = all.get(rule);
      if (!chip) continue;  // by hand
      chip.count++;
      if (who.length === 1) chip.only++;
    }
    return [...all].map(([rule, c]) => ({ rule, ...c }));
  });
  const dropWords = ({ count, only }: { count: number; only: number }) =>
    `Remove this rule. ${only ? `Takes out ${exercises(only)}` : 'Takes nothing out'}${only < count ? `; ${n(count - only)} also picked by hand or by another rule stay` : ''}.`;
  let chipList = $state<HTMLElement>();
  async function drop(rule: string, i: number) {
    dropRule(rule);
    open = false;
    await tick();
    const buttons = chipList?.querySelectorAll<HTMLElement>('button');
    (buttons?.[Math.min(i, buttons.length - 1)] ?? input)?.focus({ preventScroll: true });
  }
</script>

{#snippet include(count: number)}
  <button type="button" class="link" aria-pressed={withLeft} title={withLeft ? `Leave out what is ${LEFT_OUT_WORDS}` : 'Take them too'} onclick={() => (withLeft = !withLeft)}>{withLeft ? 'Leave out' : 'Include'}<span class="vh"> {n(count)} {LEFT_OUT_WORDS}</span></button>
{/snippet}

<div class="rule">
  <label for="{uid}-line">Pick by rule</label>
  <div class="line">
    <input id="{uid}-line" type="text" role="combobox" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder={example ? `Try: ${example}` : undefined}
      aria-autocomplete="list" aria-expanded={shown} aria-controls="{uid}-list" aria-activedescendant={at >= 0 ? `${uid}-${at}` : undefined}
      aria-describedby="{uid}-result" aria-invalid={!!problem && !unfinished}
      bind:this={input} bind:value={pickRule.text} oninput={typed} onkeydown={keys} onkeyup={caretMoved}
      onfocus={() => { wanted = true; offer(); }} onclick={() => { if (!open) offer(); else caretMoved(); }} onblur={left} />
    <button type="button" class="add" disabled={!canAdd} title={canAdd ? fresh.length ? 'Add what the rule takes (Enter)' : 'All are picked already. Added, the rule keeps them when you remove another rule (Enter)' : tooMany ? 'These would not all fit' : takes.length ? 'This rule is already added' : 'Nothing to add'} onmousedown={(e) => e.preventDefault()} onclick={add}><ActionIcon name="add" />Add{canAdd && !stale ? fresh.length ? ` ${n(fresh.length)}` : ' rule' : ''}</button>
    <ul id="{uid}-list" role="listbox" aria-label="Suggestions" class:above={place.above} hidden={!shown} style:max-height="{place.height}px" bind:this={options}>
      {#each shown ? offered : [] as s, i (i)}
        <!-- The keys are on the line itself: a listbox option is never focused. -->
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <li id="{uid}-{i}" role="option" aria-selected={i === at} class:tab={at < 0 && i === tabRow} title={s.insert} onmousedown={(e) => e.preventDefault()} onclick={() => take(s)} aria-keyshortcuts={at < 0 && i === tabRow ? 'Tab' : undefined}>
          <span class="cut">{s.label}</span>{#if s.count !== null}<span class="num dim">{n(s.count)}<span class="vh"> {s.count === 1 ? 'exercise' : 'exercises'}</span></span>{/if}{#if at < 0 && i === tabRow}<kbd aria-hidden="true">Tab</kbd>{/if}
          {#if s.note || s.path}<span class="cut dim about">{[s.note, s.path].filter(Boolean).join(' · ')}</span>{/if}
        </li>
      {/each}
    </ul>
  </div>

  <div class="result" class:stale id="{uid}-result" role="status">
    {#if pickRule.text.trim() && !index}
      <p class="dim">Loading the map…</p>
    {:else if unfinished}
      <!-- The list says how to go on. -->
    {:else if problem && spot}
      <p class="wrong"><code>{spot.before}<u>{spot.wrong}</u>{spot.after}</code></p>
      <p>{problem.message}. {advice}{#if fix} <button type="button" class="link" onclick={() => void setText(fix)}>Use <code>{fix}</code></button>{/if}</p>
    {:else if good}
      {@const s = good.selection}
      {#if missing.length}
        <p><b>{missing.map((note) => sentence(note.text)).join(' ')}</b> Finish or remove {missing.length === 1 ? 'this name' : 'these names'} to add the rule.</p>
      {:else}<p>
        <b>{counted(s)}</b>{already ? already === takes.length ? ', 0 new: all already picked' : `, ${n(already)} already picked` : ''}.
        {#if s.left.length}{n(s.left.length)} {withLeft ? 'more' : s.picked.length ? 'left out' : s.left.length === 1 ? 'is' : 'are'}{withLeft || s.picked.length ? ': ' : ' '}{LEFT_OUT_WORDS}. {@render include(s.left.length)}{/if}
      </p>{/if}
      {#if tooMany}<p class="note">A focus session holds {n(PICK_LIMIT)} exercises at most. {picks.ids.size ? `With the ${n(picks.ids.size)} already picked, these` : 'These'} do not fit.</p>{/if}
      <p class="dim clip" title={good.words}>Means: {good.words}</p>
      {#if near}<p>Did you mean <button type="button" class="link" title="Use {near.insert}" onclick={() => take(near)}>{near.label}</button>?</p>{/if}
      {#if oneName}<p>These are separate names. Did you mean one? <button type="button" class="link" onclick={() => take(oneName)}>Use <code>{oneName.insert}</code></button></p>{/if}
      {#each s.notes.filter((note) => note.kind !== 'no-match') as note (note.kind + note.text)}<p class="dim clip" title={note.text}>{sentence(note.text)}</p>{/each}
      {#if hidden}<p class="note">Filter on: {n(hidden)} of these {hidden === 1 ? 'is' : 'are'} hidden.</p>
      {:else if filterOn && !hiddenByFilter && takes.length}<p class="note">A filter is on. A rule ignores it, so it can add exercises you do not see.</p>{/if}
      {#if away}<p class="note">{n(away)} of these {away === 1 ? 'is' : 'are'} only on another host, so not in this list.</p>{/if}
      {#if hiddenWords}<p class="note">Hide done hides {hiddenWords}. <button type="button" class="link" onclick={hideDone!.show}>Show</button></p>{/if}
    {/if}
  </div>

  {#if chips.length}
    <!-- The press does not leave the line: an error shown then would move the chip away before the click lands. -->
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <ul class="chips" aria-label="Added rules" onmousedown={(e) => e.preventDefault()} bind:this={chipList}>
      {#each chips as chip, i (chip.rule)}
        <li><span class="cut" title={chip.rule}><code>{chip.rule}</code></span><span class="num"> · {n(chip.count)}</span><button type="button" aria-label="Remove the rule {chip.rule}" title={dropWords(chip)} onclick={() => void drop(chip.rule, i)}><span class="codicon codicon-close" aria-hidden="true"></span></button></li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  .rule { display: flex; flex: none; flex-direction: column; gap: 4px; min-width: 0; }
  label { color: var(--dim, #a0a0a0); font-size: 12px; }
  .line { position: relative; display: flex; gap: 8px; min-width: 0; }
  input { flex: 1 1 0; min-width: 0; padding: 3px 8px; font: 12px var(--mono, ui-monospace, monospace); color: inherit; background: var(--bg, #1e1e1e); border: 1px solid var(--edge, #757a80); border-radius: 4px; }
  input::placeholder { color: var(--dim, #a0a0a0); opacity: 1; }
  input:focus-visible, button:focus-visible { outline: 2px solid var(--accent, #58a6ff); outline-offset: 1px; }
  button { font: inherit; color: inherit; background: none; border: 1px solid transparent; border-radius: 4px; cursor: pointer; }
  .add { display: inline-flex; flex: none; align-items: center; gap: 6px; padding: 3px 10px; border-color: var(--edge, #757a80); white-space: nowrap; font-variant-numeric: tabular-nums; }
  .add:hover:not(:disabled) { border-color: var(--accent, #58a6ff); }
  .add:disabled { opacity: 0.6; cursor: default; }
  .link { padding: 0; color: var(--accent, #58a6ff); }
  .link:hover { text-decoration: underline; }
  ul { margin: 0; padding: 0; list-style: none; }
  [role=listbox] { position: absolute; z-index: 2; top: calc(100% + 4px); left: 0; right: 0; box-sizing: border-box; padding: 4px; overflow-y: auto; background: var(--ctl, #2a2c2e); border: 1px solid var(--edge, #757a80); border-radius: 6px; box-shadow: 0 4px 16px rgb(0 0 0 / 45%); }
  [role=listbox].above { top: auto; bottom: calc(100% + 4px); }
  [role=listbox][hidden] { display: none; }
  [role=option] { display: grid; grid-template-columns: minmax(0, 1fr) auto auto; gap: 0 8px; padding: 3px 8px; border-radius: 4px; cursor: pointer; }
  [role=option]:hover { background: rgb(255 255 255 / 6%); }
  [role=option][aria-selected=true] { background: rgb(88 166 255 / 22%); box-shadow: inset 2px 0 0 var(--accent, #58a6ff); }
  kbd { align-self: center; padding: 0 4px; font: 10px var(--mono, ui-monospace, monospace); color: var(--dim, #a0a0a0); border: 1px solid var(--edge, #757a80); border-radius: 3px; }
  .about { grid-column: 1 / -1; font-size: 11px; }
  .cut { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .dim { color: var(--dim, #a0a0a0); }
  .num { flex: none; font-size: 12px; font-variant-numeric: tabular-nums; }
  .result { font-size: 12px; }
  .result:empty { display: none; }
  p { margin: 0 0 2px; overflow-wrap: anywhere; }
  .stale { visibility: hidden; }
  .note { padding-left: 8px; border-left: 2px solid var(--accent, #58a6ff); }
  .clip { display: -webkit-box; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 3; line-clamp: 3; }
  .wrong u { color: #ff9b94; text-decoration: underline wavy #f85149; text-underline-offset: 3px; }
  code { font-family: var(--mono, ui-monospace, monospace); white-space: pre-wrap; }
  .chips { display: flex; flex-wrap: wrap; gap: 4px; max-height: 84px; overflow-y: auto; }
  .chips li { display: flex; align-items: center; gap: 4px; min-width: 0; max-width: 100%; box-sizing: border-box; padding: 0 2px 0 8px; font-size: 12px; border: 1px solid var(--edge, #757a80); border-radius: 10px; }
  .chips code { white-space: pre; }
  .chips button { flex: none; padding: 2px; line-height: 1; }
  .chips button:hover { color: var(--accent, #58a6ff); }
  .codicon { font-size: 12px; }
  .vh { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
</style>
