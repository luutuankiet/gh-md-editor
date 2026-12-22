<script lang="ts">
  // "Ask your agent": which skill to invoke for what, with a Copy button per
  // skill holding a ready prompt. Props: topic? (a topic name to put in the
  // practice prompt; without it the prompt asks the learner to name one).
  // Texts come from server/exercise-prompt.mjs so the page, the brief route and
  // the CLI say the same thing.
  import { SKILL_GUIDE, coachPrompt } from '../../../../server/exercise-prompt.mjs';
  import InfoTip from './InfoTip.svelte';
  import { toClipboard } from '../../../lib/clipboard';

  let { topic = undefined }: { topic?: string } = $props();

  const practicePrompt = (t?: string) =>
    ['Use the teach-ide skill.', t ? `Build new exercises for the topic "${t}".` : 'Pick one topic I am weak on (from my roadmaps and recent exercises), tell me which, then build new exercises for it.'].join('\n');
  const promptOf = (skill: string) => (skill === 'roadmap-coach' ? coachPrompt(null) : practicePrompt(topic));
  const tip = SKILL_GUIDE.map((g) => `${g.skill}: ${g.when}`).join(' ');

  let copied = $state('');
  async function copy(skill: string) {
    if (!(await toClipboard(promptOf(skill)))) return;
    copied = skill;
    setTimeout(() => (copied = ''), 1500);
  }
</script>

<div class="ask" role="group" aria-label="Ask your agent">
  <span class="lead">Ask your agent <InfoTip label="Ask your agent" text={tip} /></span>
  {#each SKILL_GUIDE as g (g.skill)}
    <span class="skill"><code>{g.skill}</code> <span class="muted why">{g.when}</span>
      <button type="button" class="copy" aria-label="Copy a {g.skill} prompt" title={promptOf(g.skill)} onclick={() => copy(g.skill)}>
        <span class="codicon codicon-{copied === g.skill ? 'check' : 'copy'}"></span> {copied === g.skill ? 'Copied' : g.skill === 'roadmap-coach' ? 'Copy coach prompt' : 'Copy practice prompt'}</button></span>
  {/each}
  <span class="sr" aria-live="polite">{copied ? 'Prompt copied' : ''}</span>
</div>

<style>
  .ask { display: flex; flex-wrap: wrap; gap: 6px 14px; align-items: center; margin: 12px 0 4px; font-size: 12px; }
  .lead { display: inline-flex; gap: 4px; align-items: center; font-weight: 600; }
  .why { flex: 1 1 14em; } .skill { flex: 1 1 100%; display: inline-flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  code { font-size: 12px; } .muted { color: var(--dim, #a0a0a0); }
  .copy { font: inherit; background: var(--ctl, #2a2c2e); color: inherit; border: 1px solid var(--edge, #757a80); border-radius: 4px; padding: 1px 8px; cursor: pointer; white-space: nowrap; }
  .copy:hover { border-color: var(--accent, #58a6ff); } .copy:focus-visible { outline: 2px solid var(--accent, #58a6ff); outline-offset: 1px; }
  .codicon { font-size: 12px; vertical-align: -1px; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
</style>
