<script lang="ts">
  // Settles, file by file, an exercise that was changed on two computers.
  // Works on the list it read itself, so what is chosen is what was shown.
  import { onMount } from 'svelte';
  import DiffTab from '../DiffTab.svelte';
  import { fleet } from '../../../lib/exercises-home.svelte';
  import type { Conflict } from '../../../lib/stand-in.svelte';
  import { readConflicts, settle, type ExerciseKey } from '../../../lib/two-versions.svelte';

  let { exercise, title, onclose }: { exercise: ExerciseKey; title: string; onclose: () => void } = $props();

  let dialog: HTMLDialogElement;
  let list = $state.raw<Conflict[] | null>(null);
  let folders = $state.raw<Record<string, string>>({});
  let picked = $state('');
  let busy = $state(false);
  let problem = $state('');
  let done = $state('');

  const keyOf = (c: Conflict) => `${c.sid}/${c.path}`;
  const c = $derived(list?.find((x) => keyOf(x) === picked) ?? list?.[0] ?? null);
  const me = $derived(fleet.host ? `this computer (${fleet.host})` : 'this computer');
  const gone = $derived(!!c && c.own.hash === null && !c.own.problem);
  // Why the two texts cannot be shown side by side.
  const unseen = $derived(!c || gone ? '' : c.own.problem ? `The file on ${me} cannot be replaced: ${c.own.problem}.`
    : c.own.text === null ? `The file on ${me} is not text, so it cannot be compared here.` : '');
  const canTake = $derived(!!c && !c.own.problem && c.theirs.text !== null);

  async function read() {
    const got = await readConflicts(exercise);
    list = got.conflicts;
    folders = got.folders;
  }
  onMount(() => {
    dialog.showModal();
    read().catch((e) => { problem = `The two versions could not be read. ${e?.message ?? e}`; });
  });

  const WORDS: Record<string, string> = {
    'the file changed since you opened it': 'The file changed after you opened this. Nothing was replaced. Below is the newest text: please choose again.',
    'the file has unsaved changes in an open page': 'This file has unsaved changes in an open page. Nothing was replaced. Save or undo them there, then choose again.',
    'there is no such conflict now': 'This file was already settled in another page.',
  };
  // The next file takes the place of a settled one: a double click must not settle that too.
  const press = (e: MouseEvent, choice: 'mine' | 'theirs') => { if (e.detail < 2) void choose(choice); };
  async function choose(choice: 'mine' | 'theirs') {
    if (!c || busy) return;
    const was = c;
    busy = true;
    problem = done = '';
    let said = '';
    try {
      await settle(was, choice);
      said = choice === 'theirs' ? `${was.path} now has the version from ${was.by}.`
        : gone ? `${was.path} stays deleted.` : `${was.path} keeps your version.`;
    } catch (e) {
      const text = (e as Error)?.message ?? String(e);
      problem = WORDS[text] ?? `Nothing was replaced: ${text}.`;
    }
    try { await read(); } catch (e) { problem ||= `The list could not be read again. ${(e as Error)?.message ?? e}`; }
    // Said once the next file shows, so the words and the buttons belong together.
    done = said;
    busy = false;
  }
</script>

<dialog bind:this={dialog} aria-labelledby="two-title" {onclose}>
  <div class="top">
    <h2 id="two-title">Two versions <span class="dim">{title}</span></h2>
    <button type="button" onclick={() => dialog.close()}>Close</button>
  </div>
  <div role="status">{#if done}<p class="ok"><span class="codicon codicon-check" aria-hidden="true"></span> {done}</p>{/if}</div>
  {#if problem}<p class="note" role="alert">{problem}</p>{/if}
  {#if !list}
    {#if !problem}<p class="dim">Loading…</p>{/if}
  {:else if !c}
    <p>Every file is settled. The texts you did not choose stay in a backup on {me}.</p>
  {:else}
    {#if list.length > 1}
      <div class="files" role="group" aria-label="Files to settle">
        {#each list as f (keyOf(f))}
          <button type="button" aria-pressed={f === c} class:on={f === c} disabled={busy} onclick={() => { picked = keyOf(f); done = problem = ''; }}>{f.path}</button>
        {/each}
      </div>
    {/if}
    <p>{#if gone}<b>{c.path}</b> was deleted on {me} and changed on {c.by}.{:else}<b>{c.path}</b> was changed on {me} and on {c.by}. The file now has your version.{/if}</p>
    {#if unseen}<p class="note">{unseen}</p>{/if}
    {#if c.theirs.text === null}<p class="note">The version from {c.by} cannot be read.</p>
    {:else if unseen || gone}
      <p class="side"><span class="codicon codicon-remote" aria-hidden="true"></span> From {c.by}</p>
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <pre tabindex="0" aria-label="The version from {c.by}">{c.theirs.text}</pre>
    {:else}
      <div class="sides"><span class="side"><i class="old"></i> Yours, on {me}</span><span class="side"><i class="new"></i> From {c.by}</span></div>
      <!-- `to` makes the view read only: the texts are compared here, not edited. -->
      <div class="diff">{#key `${keyOf(c)}:${c.own.hash}:${c.theirs.hash}`}
        <DiffTab to="theirs" compare={{ leftText: c.own.text ?? '', leftLabel: c.path, rightText: c.theirs.text, rightLabel: c.by }} />
      {/key}</div>
    {/if}
    <div class="acts">
      <button type="button" disabled={busy} onclick={(e) => press(e, 'mine')}>{gone ? 'Keep it deleted' : 'Keep mine'}</button>
      {#if canTake}<button type="button" disabled={busy} onclick={(e) => press(e, 'theirs')}>Take the version from {c.by}</button>{/if}
      <small>The text you do not choose stays in a backup on {me}{#if folders[c.sid]}: <code>{folders[c.sid]}</code>{/if}</small>
    </div>
  {/if}
</dialog>

<style>
  dialog { color-scheme: dark; font-family: system-ui, -apple-system, sans-serif; width: min(1100px, calc(100vw - 24px)); max-width: none; max-height: calc(100dvh - 32px); box-sizing: border-box; background: #252526; color: #d0d0d0; border: 1px solid #555; border-radius: 6px; padding: 12px 14px; font-size: 13px; overflow: auto; }
  dialog[open] { display: flex; flex-direction: column; gap: 8px; }
  dialog::backdrop { background: rgb(0 0 0 / 0.5); }
  .top { display: flex; justify-content: space-between; align-items: center; gap: 12px; }
  h2 { font-size: 15px; margin: 0; overflow-wrap: anywhere; } h2 .dim { font-weight: 400; font-size: 12px; }
  p { margin: 0; overflow-wrap: anywhere; } .dim, small { color: #a0a0a0; }
  .ok { color: #3fb950; } .ok .codicon { font-size: 14px; vertical-align: -2px; }
  .note { border: 1px solid #383838; border-left: 3px solid #e58520; border-radius: 4px; padding: 6px 10px; }
  .files, .acts, .sides { display: flex; flex-wrap: wrap; gap: 6px 8px; align-items: center; } .sides { gap: 4px 18px; }
  .files .on { background: #37373d; border-color: #58a6ff; color: #fff; }
  .side { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; }
  .side i { width: 10px; height: 10px; border-radius: 2px; } .old { background: #f85149; } .new { background: #3fb950; }
  .diff { height: min(460px, 55dvh); min-height: 180px; flex: 0 1 auto; display: flex; flex-direction: column; border: 1px solid #383838; border-radius: 4px; overflow: hidden; }
  .diff > :global(*) { flex: 1; min-height: 0; }
  pre { margin: 0; max-height: 45dvh; overflow: auto; border: 1px solid #383838; border-radius: 4px; padding: 8px 10px; background: #1e1e1e; font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; tab-size: 4; }
  small { flex: 1 1 260px; font-size: 12px; overflow-wrap: anywhere; }
  button { font: inherit; background: #2a2c2e; color: inherit; border: 1px solid #757a80; border-radius: 4px; padding: 4px 12px; cursor: pointer; }
  .top button { flex: none; } button:hover { border-color: #58a6ff; } button:disabled { opacity: .6; cursor: default; }
  button:focus-visible, pre:focus-visible { outline: 2px solid #58a6ff; outline-offset: 1px; }
</style>
