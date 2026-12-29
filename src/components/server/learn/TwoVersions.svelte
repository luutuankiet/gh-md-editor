<script lang="ts">
  // The mark on an exercise whose files were changed on two computers. Shows nothing otherwise.
  import { standIn } from '../../../lib/stand-in.svelte';
  import { conflictsOf, openTwoVersions } from '../../../lib/two-versions.svelte';

  let { id = undefined, path, title }: { id?: string; path: string; title: string } = $props();
  const list = $derived(standIn.conflicts.length ? conflictsOf(standIn.conflicts, { id, path }) : []);
  const others = $derived([...new Set(list.map((c) => c.by))].join(' and '));
</script>

{#if list.length}
  <div class="two">
    <span class="say"><span class="mark"><span class="codicon codicon-git-compare" aria-hidden="true"></span> Two versions</span>
      <span>{list.length === 1 ? list[0].path : `${list.length} files`} changed here and on {others}. Yours {list.length === 1 ? 'is' : 'are'} in place.</span></span>
    <button type="button" onclick={() => openTwoVersions({ id, path }, title)}>Compare and choose</button>
  </div>
{/if}

<style>
  .two { grid-column: 1 / -1; display: flex; flex-wrap: wrap; gap: 6px 12px; align-items: center; justify-content: space-between; font-size: 12px; }
  .say { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; min-width: 0; overflow-wrap: anywhere; }
  .mark { display: inline-flex; align-items: center; gap: 4px; padding: 0 6px; border: 1px solid var(--warm, #e58520); border-radius: 8px; color: var(--warm, #e58520); white-space: nowrap; }
  button { font: inherit; color: inherit; background: var(--ctl, #2a2c2e); border: 1px solid var(--edge, #757a80); border-radius: 4px; padding: 3px 10px; cursor: pointer; white-space: nowrap; }
  button:hover { border-color: var(--accent, #58a6ff); } button:focus-visible { outline: 2px solid var(--accent, #58a6ff); outline-offset: 1px; }
  .codicon { font-size: 13px; }
</style>
