<script lang="ts">
  // "These days": the top 5 topics and top 5 tags of the window as bars. Each
  // bar is a button; onTopic/onTag receive the topic folder name or the tag.
  // Props: data (ActivityAnswer), sinceDays (default 14), onTopic?, onTag?,
  // activeTags? (pressed state).
  import { focusBy, topOf, type ActivityAnswer } from '../../../lib/activity.svelte';
  import InfoTip from './InfoTip.svelte';

  let { data, sinceDays = 14, onTopic = undefined, onTag = undefined, activeTags = [], setName = (folder) => folder }: {
    data: ActivityAnswer; sinceDays?: number; onTopic?: (topic: string) => void; onTag?: (tag: string) => void; activeTags?: string[];
    setName?: (folder: string) => string;  // the title shown for a set's folder
  } = $props();

  const topics = $derived(topOf(focusBy('topic', data, undefined, sinceDays)));
  const tags = $derived(topOf(focusBy('tag', data, undefined, sinceDays)));
</script>

{#if topics.length || tags.length}
  <div class="focus">
    <h3>These days <small>last {sinceDays} days</small>
      <InfoTip label="These days" text="What you practised most lately: tries plus passes, with a pass counted twice. Click a bar to filter the list to it." /></h3>
    <div class="cols">
      {#each [{ name: 'Exercise sets', rows: topics, on: onTopic }, { name: 'Tags', rows: tags, on: onTag }] as g (g.name)}
        {#if g.rows.length}
          <ul aria-label={g.name}>
            {#each g.rows as [k, n] (k)}
              {@const shown = g.name === 'Tags' ? k : setName(k)}
              <li><button type="button" disabled={!g.on} aria-pressed={g.name === 'Tags' ? activeTags.includes(k) : undefined}
                onclick={() => g.on?.(k)} title="{shown}: focus {n}">
                <span class="k">{shown}</span><span class="bar" style="width:{Math.max(4, (n / g.rows[0][1]) * 100)}%"></span><span class="n">{n}</span>
              </button></li>
            {/each}
          </ul>
        {/if}
      {/each}
    </div>
  </div>
{/if}

<style>
  .focus { margin-top: 10px; }
  h3 { font-size: 12px; margin: 0 0 4px; font-weight: 600; } h3 small { color: var(--dim, #a0a0a0); font-weight: normal; }
  .cols { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 4px 16px; }
  ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 2px; }
  button { display: grid; grid-template-columns: minmax(0, 7em) minmax(0, 1fr) auto; gap: 6px; align-items: center; width: 100%;
    font: inherit; font-size: 12px; background: none; color: inherit; border: 1px solid transparent; border-radius: 4px; padding: 1px 4px; cursor: pointer; text-align: left; }
  button:hover:not(:disabled), button[aria-pressed=true] { border-color: var(--accent, #58a6ff); }
  button:disabled { cursor: default; }
  button:focus-visible { outline: 2px solid var(--accent, #58a6ff); }
  .k { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bar { height: 8px; border-radius: 2px; background: color-mix(in srgb, var(--accent, #58a6ff) 70%, transparent); }
  .n { color: var(--dim, #a0a0a0); font-variant-numeric: tabular-nums; }
</style>
