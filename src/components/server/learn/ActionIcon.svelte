<script lang="ts">
  // The action icons of the Map card and its menu, as real SVG.
  import beaker from '@vscode/codicons/src/icons/beaker.svg?raw';
  import plan from '@vscode/codicons/src/icons/comment-discussion.svg?raw';
  import trash from '@vscode/codicons/src/icons/trash.svg?raw';
  const ICONS = { beaker, plan, trash };
  let { name }: { name: keyof typeof ICONS } = $props();
</script>

<span class="icon" aria-hidden="true">{@html ICONS[name]}</span>

<style>
  .icon { display: inline-flex; flex: none; }
  .icon :global(svg) { width: 14px; height: 14px; }
</style>
