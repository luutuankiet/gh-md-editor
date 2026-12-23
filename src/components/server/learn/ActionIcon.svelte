<script module lang="ts">
  export type ActionIconName = 'beaker' | 'plan' | 'trash' | 'learning' | 'done' | 'skip' | 'clear';
</script>

<script lang="ts">
  // The action icons of the Map card and its menu, as real SVG.
  import beaker from '@vscode/codicons/src/icons/beaker.svg?raw';
  import plan from '@vscode/codicons/src/icons/comment-discussion.svg?raw';
  import learning from '@vscode/codicons/src/icons/circle-large-outline.svg?raw';
  import done from '@vscode/codicons/src/icons/pass.svg?raw';
  import skip from '@vscode/codicons/src/icons/circle-slash.svg?raw';
  import clear from '@vscode/codicons/src/icons/discard.svg?raw';
  import trash from '@vscode/codicons/src/icons/trash.svg?raw';
  const ICONS: Record<ActionIconName, string> = { beaker, plan, trash, learning, done, skip, clear };
  let { name }: { name: ActionIconName } = $props();
</script>

<span class="icon" aria-hidden="true">{@html ICONS[name]}</span>

<style>
  .icon { display: inline-flex; flex: none; }
  .icon :global(svg) { width: 14px; height: 14px; }
</style>
