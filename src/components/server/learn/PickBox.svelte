<script lang="ts">
  // The checkbox of a list row while exercises are being picked. The click is
  // handled by `pickGestures` on the list.
  import { PICK_KEY, pickedOf, picks } from '../../../lib/pick.svelte';
  import { pickRule } from '../../../lib/pick-rule.svelte';

  let { id = '', leaves = undefined, folded = false, name }: { id?: string; leaves?: () => string[]; folded?: boolean; name: string } = $props();
  const state = $derived(leaves ? pickedOf(leaves()) : picks.ids.has(id) ? 'all' : 'none');
  const would = $derived(pickRule.wouldAdd.size > 0 && (leaves ? folded && leaves().some((leaf) => pickRule.wouldAdd.has(leaf)) : pickRule.wouldAdd.has(id)));
  const does = $derived(`${state === 'all' ? 'Take out' : 'Pick'} ${leaves ? 'everything under ' : ''}${name}${would ? '. The typed rule would add this' : ''}`);
</script>

<button type="button" class="pickbox" class:set={state !== 'none'} class:would role="checkbox" tabindex="-1" aria-checked={state === 'some' ? 'mixed' : state === 'all'}
  aria-label={does} title="{does} (x, or {PICK_KEY} click the row)">
  {#if state !== 'none'}<span class="codicon codicon-{state === 'all' ? 'check' : 'remove'}" aria-hidden="true"></span>{/if}
</button>

<style>
  .pickbox { display: inline-flex; flex: none; align-items: center; justify-content: center; width: 16px; height: 16px; padding: 0; color: #fff;
    background: none; border: 1px solid var(--edge, #757a80); border-radius: 3px; cursor: pointer; }
  .pickbox:focus-visible { outline: 2px solid var(--accent, #58a6ff); outline-offset: 1px; }
  .pickbox:hover { border-color: var(--accent, #58a6ff); }
  .would { outline: 1.5px solid var(--accent, #58a6ff); outline-offset: 1.5px; }
  .set { background: #1f6feb; border-color: #1f6feb; }
  .codicon { font-size: 12px; }
</style>
