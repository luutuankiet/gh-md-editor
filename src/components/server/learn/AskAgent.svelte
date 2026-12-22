<script lang="ts">
  // "Ask your agent": the things you can ask the one learning skill for, each a
  // button that copies a ready prompt. Props: topic? (a topic name to put in the
  // practice prompt; without it the agent picks a weak topic).
  // Texts come from server/exercise-prompt.mjs so the page, the brief route and
  // the CLI say the same thing.
  import { ASKS, LEARNING_SKILL, coachPrompt, practicePrompt, reviewPrompt, type AskKind } from '../../../../server/exercise-prompt.mjs';
  import InfoTip from './InfoTip.svelte';
  import { toClipboard } from '../../../lib/clipboard';

  let { topic = undefined }: { topic?: string } = $props();

  const promptOf = (ask: AskKind) => (ask === 'plan' ? coachPrompt(null) : ask === 'practice' ? practicePrompt(topic) : reviewPrompt());
  const tip = `One skill, ${LEARNING_SKILL}, does all of these. ${ASKS.map((a) => `${a.label}: ${a.when}`).join(' ')}`;

  let copied = $state<AskKind | ''>('');
  let failed = $state(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function copy(ask: AskKind) {
    failed = !(await toClipboard(promptOf(ask)));
    copied = failed ? '' : ask;
    clearTimeout(timer);
    timer = setTimeout(() => { copied = ''; failed = false; }, 4000);
  }
</script>

<div class="ask" role="group" aria-label="Ask your agent">
  <span class="lead">Ask your agent <InfoTip label="Ask your agent" text={tip} /></span>
  {#each ASKS as a (a.ask)}
    <button type="button" class="copy" aria-label="Copy prompt: {a.label}" title={promptOf(a.ask)} onclick={() => void copy(a.ask)}>
      <span class="codicon codicon-{copied === a.ask ? 'check' : 'copy'}" aria-hidden="true"></span> {a.label}</button>
  {/each}
  <span class="muted" role="status" aria-live="polite">{failed ? 'Could not copy: the browser blocked the clipboard.' : copied === 'review' ? 'Copied. Paste it into the session you want to look back on.' : copied ? 'Copied. Paste it into Claude Code.' : 'Each button copies a prompt.'}</span>
</div>

<style>
  .ask { display: flex; flex-wrap: wrap; gap: 6px 8px; align-items: center; margin: 12px 0 4px; font-size: 12px; }
  .lead { display: inline-flex; gap: 4px; align-items: center; font-weight: 600; }
  .muted { color: var(--dim, #a0a0a0); }
  .copy { font: inherit; background: var(--ctl, #2a2c2e); color: inherit; border: 1px solid var(--edge, #757a80); border-radius: 4px; padding: 1px 8px; cursor: pointer; white-space: nowrap; }
  .copy:hover { border-color: var(--accent, #58a6ff); } .copy:focus-visible { outline: 2px solid var(--accent, #58a6ff); outline-offset: 1px; }
  .codicon { font-size: 12px; vertical-align: -1px; }
</style>
