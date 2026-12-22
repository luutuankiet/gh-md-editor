<script lang="ts">
  // Copy buttons for two requests to the one learning skill: "Copy practice
  // prompt" (only with a node) and "Copy planning prompt". A "Preview prompt"
  // disclosure shows the text, a toast confirms the copy, and an InfoTip says
  // what each request is for.
  // Props: node (PromptNode for the practice prompt; null hides it), coach
  // (input of the planning prompt, default node; null asks what to learn next
  // today).
  // Texts come from server/exercise-prompt.mjs, shared with the brief route
  // and the CLI.
  import { ASKS, LEARNING_SKILL, exercisePrompt, coachPrompt, type PromptNode } from '../../../../server/exercise-prompt.mjs';
  import InfoTip from '../learn/InfoTip.svelte';
  import { toClipboard } from '../../../lib/clipboard';

  // emphasis fills the practice button: the topic has no exercise, so it is the thing to press.
  let { node, coach = undefined, emphasis = false }: { node: PromptNode | null; coach?: PromptNode | null; emphasis?: boolean } = $props();

  type Kind = 'practice' | 'plan';
  const textOf = (k: Kind) => (k === 'practice' && node ? exercisePrompt(node) : coachPrompt(coach === undefined ? node : coach));
  const tip = `Both use one skill, ${LEARNING_SKILL}. ${ASKS.filter((a) => a.ask !== 'review').map((a) => `${a.label}: ${a.when}`).join(' ')}`;

  let preview = $state<Kind>('practice');
  $effect(() => { if (!node) preview = 'plan'; });
  let toast = $state('');
  let failed = $state(false);
  let timer: ReturnType<typeof setTimeout> | undefined;

  // The confirmation belongs to the topic it was copied for.
  $effect(() => { void node?.id; toast = ''; });

  async function copy(k: Kind) {
    failed = !(await toClipboard(textOf(k)));
    toast = !failed
      ? `${k === 'practice' ? 'Practice' : 'Planning'} prompt copied. Paste it into Claude Code.`
      : 'Could not copy: open "Preview prompt" and copy the text by hand.';
    clearTimeout(timer);
    timer = setTimeout(() => (toast = ''), 6000);
  }
</script>

<div class="prompts" role="group" aria-label="Ask an agent">
  <p class="how">Claude Code is an AI agent that runs in a terminal. Copy a prompt, run <code>claude</code> in a terminal opened in this folder, paste, then press Refresh here when it is done.</p>
  <div class="btns">
    {#if node}
      <button type="button" class="p" class:main={emphasis} onclick={() => void copy('practice')} title="Copies a prompt that asks an agent to build an exercise">
        <i class="codicon codicon-beaker" aria-hidden="true"></i><span>Copy practice prompt<small>builds an exercise</small></span></button>
    {/if}
    <button type="button" class="p" onclick={() => void copy('plan')} title="Copies a prompt that asks an agent what to learn next">
      <i class="codicon codicon-comment-discussion" aria-hidden="true"></i><span>Copy planning prompt<small>says what to do next</small></span></button>
    <InfoTip label="what these prompts do" text={tip} />
  </div>
  <div class="toast" role="status" aria-live="polite">{#if toast}<span class:failed>{toast}</span>{/if}</div>
  <details class="pv">
    <summary>Preview prompt</summary>
    {#if node}
      <div class="seg" role="group" aria-label="Which prompt">
        <button type="button" aria-pressed={preview === 'practice'} class:on={preview === 'practice'} onclick={() => (preview = 'practice')}>Practice</button>
        <button type="button" aria-pressed={preview === 'plan'} class:on={preview === 'plan'} onclick={() => (preview = 'plan')}>Planning</button>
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
