<script lang="ts">
  // Copy buttons for the two agent skills, each prompt naming its skill on the
  // first line: "Copy practice prompt" (only with a node) and "Copy coach
  // prompt", with the skill name under each. A "Preview prompt" disclosure shows the text,
  // a toast confirms the copy, and an InfoTip says which skill is for what.
  // Props: node (PromptNode for the practice prompt; null hides it), coach
  // (input of the coach prompt, default node; null asks what to learn next
  // today).
  // Texts come from server/exercise-prompt.mjs, shared with the brief route
  // and the CLI.
  import { SKILL_GUIDE, exercisePrompt, coachPrompt, type PromptNode } from '../../../../server/exercise-prompt.mjs';
  import InfoTip from '../learn/InfoTip.svelte';
  import { toClipboard } from '../../../lib/clipboard';

  // emphasis fills the practice button: the topic has no exercise, so it is the thing to press.
  let { node, coach = undefined, emphasis = false }: { node: PromptNode | null; coach?: PromptNode | null; emphasis?: boolean } = $props();

  type Kind = 'teach-ide' | 'roadmap-coach';
  const textOf = (k: Kind) => (k === 'teach-ide' && node ? exercisePrompt(node) : coachPrompt(coach === undefined ? node : coach));
  const tip = SKILL_GUIDE.map((g) => `${g.skill}: ${g.when}`).join(' ');

  let preview = $state<Kind>('teach-ide');
  $effect(() => { if (!node) preview = 'roadmap-coach'; });
  let toast = $state('');
  let failed = $state(false);
  let timer: ReturnType<typeof setTimeout> | undefined;

  // The confirmation belongs to the topic it was copied for.
  $effect(() => { void node?.id; toast = ''; });

  async function copy(k: Kind) {
    failed = !(await toClipboard(textOf(k)));
    toast = !failed
      ? `${k === 'teach-ide' ? 'Practice' : 'Coach'} prompt copied. Paste it into Claude Code.`
      : 'Could not copy: open "Preview prompt" and copy the text by hand.';
    clearTimeout(timer);
    timer = setTimeout(() => (toast = ''), 6000);
  }
</script>

<div class="prompts" role="group" aria-label="Ask an agent">
  <p class="how">Claude Code is an AI agent that runs in a terminal. Copy a prompt, run <code>claude</code> in a terminal opened in this folder, paste, then press Refresh here when it is done.</p>
  <div class="btns">
    {#if node}
      <button type="button" class="p" class:main={emphasis} onclick={() => void copy('teach-ide')} title="Copies a prompt that asks an agent to build an exercise">
        <i class="codicon codicon-beaker" aria-hidden="true"></i><span>Copy practice prompt<small>builds an exercise · teach-ide</small></span></button>
    {/if}
    <button type="button" class="p" onclick={() => void copy('roadmap-coach')} title="Copies a prompt that asks an agent what to learn next">
      <i class="codicon codicon-comment-discussion" aria-hidden="true"></i><span>Copy coach prompt<small>plans what is next · roadmap-coach</small></span></button>
    <InfoTip label="the two agent skills" text={tip} />
  </div>
  <div class="toast" role="status" aria-live="polite">{#if toast}<span class:failed>{toast}</span>{/if}</div>
  <details class="pv">
    <summary>Preview prompt</summary>
    {#if node}
      <div class="seg" role="group" aria-label="Which prompt">
        <button type="button" aria-pressed={preview === 'teach-ide'} class:on={preview === 'teach-ide'} onclick={() => (preview = 'teach-ide')}>teach-ide</button>
        <button type="button" aria-pressed={preview === 'roadmap-coach'} class:on={preview === 'roadmap-coach'} onclick={() => (preview = 'roadmap-coach')}>roadmap-coach</button>
      </div>
    {/if}
    <pre>{textOf(preview)}</pre>
  </details>
</div>

<style>
  .prompts { display: flex; flex-direction: column; gap: 4px; font-size: 12px; min-width: 0; }
  .btns { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  .p { display: inline-flex; gap: 6px; align-items: center; text-align: left; font: inherit; background: var(--ctl, #2a2c2e); color: inherit; border: 1px solid var(--edge, #757a80); border-radius: 4px; padding: 2px 8px; cursor: pointer; }
  .p.main { background: #a85500; border-color: #a85500; color: #fff; } .p.main small { color: #fff; }
  .how { margin: 0; color: var(--dim, #a0a0a0); }
  .p:hover { border-color: var(--accent, #58a6ff); }
  .p:focus-visible, .seg button:focus-visible { outline: 2px solid var(--accent, #58a6ff); outline-offset: 1px; }
  .p small { display: block; font-size: 11px; color: var(--dim, #a0a0a0); }
  @media (max-width: 520px) { .p { flex: 1 1 100%; } }
  .pv summary { cursor: pointer; color: var(--dim, #a0a0a0); }
  .seg { display: inline-flex; gap: 2px; margin: 4px 0; }
  .seg button { font: inherit; font-size: 11px; background: transparent; color: inherit; border: 1px solid var(--edge, #757a80); border-radius: 3px; padding: 0 6px; cursor: pointer; }
  .seg button.on { background: var(--accent, #58a6ff); color: #fff; border-color: var(--accent, #58a6ff); }
  pre { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 240px; overflow-y: auto; margin: 0; padding: 6px; border: 1px solid var(--border, #8884); border-radius: 4px; font-size: 11px; }
  .toast { min-height: 0; }
  .toast span { display: inline-block; padding: 2px 8px; border-radius: 4px; background: var(--ok-bg, #89d18522); color: var(--ok, #89d185); }
  .toast span.failed { background: #cca70022; color: #cca700; }
</style>
