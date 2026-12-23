<script lang="ts">
  // The guide of the practice space, docked above the status bar. It takes its
  // own row, so it covers nothing, and moves focus only when Show me is pressed.
  import { onMount, tick, untrack } from 'svelte';
  import { openFromHome, showHome } from '../../../lib/exercises-home.svelte';
  import { finishFocus, focus, loadFocus, unfinished } from '../../../lib/focus.svelte';
  import { place } from '../../../lib/learn-place.svelte';
  import { goMap } from '../../../lib/reveal-item.svelte';
  import { factsNow, guide, loadGuide, STEPS, type StepId } from '../../../lib/walkthrough.svelte';

  let { inHome, openExercise, height = $bindable(0), onPanel, saveFirst }: {
    inHome: boolean; openExercise: string | null; height?: number;
    onPanel: () => void;   // shows the Exercises left panel
    saveFirst: () => Promise<unknown>;   // the server is about to rewrite ex.md, so no unsaved text may be left
  } = $props();

  const p = $derived(guide.progress);
  const settled = (id: StepId) => !!p && (!!p.facts[id] || p.skipped.includes(id));
  const at = $derived(p ? STEPS.findIndex((s) => !settled(s.id)) : -1);
  const step = $derived(at < 0 ? null : STEPS[at]);
  const before = $derived(p ? STEPS[(at < 0 ? STEPS.length : at) - 1] : undefined);
  const result = $derived(!before || !p ? '' : p.facts[before.id] ? before.result
    : before.id === 'noted' && p.skipped.includes('queued') ? 'Notes need a session. You can try it later.' : '');
  const running = $derived(!!p?.startedAt && !p.closed && !p.missing);
  let lost = $state(false);

  onMount(() => {
    void loadGuide();
    const again = () => { if (guide.progress) void loadGuide(); };
    window.addEventListener('focus', again);
    return () => window.removeEventListener('focus', again);
  });
  // The pass is a line in a file, so it is asked for, and only during step 1.
  $effect(() => {
    if (!running || step?.id !== 'passed') return;
    const timer = setInterval(() => void loadGuide(), 1500);
    return () => clearInterval(timer);
  });
  $effect(() => {
    if (!p || !running) return;
    const fresh = factsNow(p, inHome, openExercise).filter((f) => !p.facts[f]);
    if (fresh.length) untrack(() => void loadGuide({ facts: fresh }));
  });
  $effect(() => { void step; lost = false; });
  // Notifications sit above the strip, not on its buttons.
  $effect(() => {
    document.documentElement.style.setProperty('--guide-height', `${p ? height : 0}px`);
    return () => document.documentElement.style.removeProperty('--guide-height');
  });

  const byText = (scope: string, text: string) =>
    [...document.querySelectorAll<HTMLElement>(`${scope} button`)].find((b) => b.offsetParent && b.textContent?.trim().startsWith(text));
  const find: Record<StepId, () => HTMLElement | null | undefined> = {
    passed: () => document.querySelector<HTMLElement>('.check-solution'),
    mapped: () => byText('.place .switch', 'Map'),
    up: () => byText('.path', 'Finding your way'),
    queued: () => byText('.fview', 'Start focus session') ?? byText('.fview', 'Resume focus session'),
    noted: () => document.querySelector<HTMLElement>('textarea[aria-label="Session notes"]') ?? byText('.fview', 'Add a note'),
    returned: () => byText('.place .switch', p?.facts.listed ? 'Exercise' : 'Exercises'),
  };
  // Opens the place where a step starts.
  function go(id: StepId) {
    if (id === 'passed') { if (p) openFromHome(p.exercise); }
    else if (id === 'up') { goMap({ item: place.last ?? p!.exercise }); showHome(); }
    else onPanel();
  }
  async function showMe() {
    if (!step) return;
    const id = step.id;
    lost = false;
    if (!find[id]() || (id === 'passed' && openExercise !== p?.exercise)) go(id);
    for (let i = 0; i < 30; i++) {
      await tick();
      const el = find[id]();
      if (el) {
        el.scrollIntoView({ block: 'nearest' });
        el.focus();
        el.classList.add('guide-target');
        el.addEventListener('blur', () => el.classList.remove('guide-target'), { once: true });
        return;
      }
      await new Promise((done) => setTimeout(done, 100));
    }
    lost = true;
  }
  const saveOpen = async () => { if (openExercise) await saveFirst(); };
  async function answer() { await saveOpen(); await loadGuide({ answer: true }); }
  // Sessions of an earlier walk end first, so step 4 offers a new one. Only the
  // practice space has this strip, so no other session can be ended here.
  async function start() {
    await saveOpen();
    await loadFocus();
    for (const s of unfinished()) await finishFocus(s.id);
    focus.shown += 1;   // the left panel lets go of a session that just ended
    await loadGuide({ restart: true });
    if (guide.progress && !guide.error) openFromHome(guide.progress.exercise);
  }
  const skip = (id: StepId) => loadGuide({ skip: id === 'queued' ? ['queued', 'noted'] : [id] });
</script>

{#if p}
  <section class="guide" class:small={p.closed} aria-label="Walkthrough" bind:clientHeight={height}>
    {#if p.closed}
      <button type="button" onclick={() => loadGuide({ closed: false })}>{p.startedAt && step ? 'Resume walkthrough' : 'Open walkthrough'}</button>
    {:else if p.missing}
      <p>The practice files are missing.</p>
      <button type="button" class="go" onclick={start}>Start over</button>
    {:else if !p.startedAt}
      <p><b>Try the learning loop.</b> Six small steps in a practice space. Nothing here touches your own exercises.</p>
      <button type="button" class="go" onclick={start}>Start</button>
      <button type="button" onclick={() => loadGuide({ closed: true })}>Not now</button>
    {:else}
      <span class="count">{step ? `Step ${at + 1} of ${STEPS.length}` : 'Finished'}</span>
      <div class="words" aria-live="polite">
        {#if result}<p class="result">{result}</p>{/if}
        {#if step}<p>{step.id === 'passed' && p.tries ? 'Not yet. Read the sentence once more. ' : ''}{step.id === 'returned' && p.facts.listed ? 'Now press Exercise to return.' : step.say}</p>
        {:else}<p>That is the loop: solve, look around, queue, note. Your own space is separate and unchanged. To delete this one, run <code>gh-md-editor demo --remove</code>.</p>{/if}
        {#if lost}<p class="result">That control is not on the screen now. Open an exercise from the list, then try again.</p>{/if}
      </div>
      {#if step}
        {#if step.id === 'passed' && p.tries >= 2}<button type="button" onclick={answer}>Show the answer</button>{/if}
        <button type="button" class="go" onclick={showMe}>Show me</button>
        <button type="button" onclick={() => skip(step.id)}>Skip step</button>
      {/if}
      <button type="button" onclick={start}>Start over</button>
      <button type="button" onclick={() => loadGuide({ closed: true })}>Close</button>
    {/if}
    {#if guide.error}<p role="alert">{guide.error}</p>{/if}
  </section>
{/if}

<style>
  .guide { display: flex; align-items: center; flex: none; gap: 8px; padding: 8px 16px; border-top: 1px solid var(--accent, #58a6ff); background: var(--panel, #252526); color: var(--fg, #d0d0d0); font-size: 13px; line-height: 19px; }
  .guide.small { justify-content: flex-end; padding: 3px 16px; border-top-color: var(--line, #383838); }
  .guide > p, .words { flex: 1; min-width: 0; }
  p { margin: 0; }
  .result { color: var(--dim, #a0a0a0); }
  .count { flex: none; margin-right: 8px; font-weight: 600; }
  button { flex: none; padding: 3px 10px; border: 1px solid var(--line, #383838); border-radius: 5px; background: none; color: inherit; font: inherit; cursor: pointer; }
  button.go { border-color: var(--accent, #58a6ff); }
  button:focus-visible { outline: 2px solid var(--accent, #58a6ff); outline-offset: 1px; }
  :global(.guide-target) { outline: 2px solid var(--accent, #58a6ff) !important; outline-offset: 2px; }
</style>
