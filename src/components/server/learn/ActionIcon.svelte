<script module lang="ts">
  export type ActionIconName = 'beaker' | 'plan' | 'trash' | 'learning' | 'done' | 'skip' | 'clear' | 'focus' | 'add' | 'remove' | 'back';
</script>

<script lang="ts">
  // The action icons of the Map card and its menu, as real SVG.
  import beaker from '@vscode/codicons/src/icons/beaker.svg?raw';
  import plan from '@vscode/codicons/src/icons/comment-discussion.svg?raw';
  import learning from '@vscode/codicons/src/icons/circle-large.svg?raw';
  import done from '@vscode/codicons/src/icons/pass.svg?raw';
  import skip from '@vscode/codicons/src/icons/circle-slash.svg?raw';
  import clear from '@vscode/codicons/src/icons/discard.svg?raw';
  import focus from '@vscode/codicons/src/icons/target.svg?raw';
  import add from '@vscode/codicons/src/icons/add.svg?raw';
  import remove from '@vscode/codicons/src/icons/remove.svg?raw';
  import back from '@vscode/codicons/src/icons/reply.svg?raw';
  import trash from '@vscode/codicons/src/icons/trash.svg?raw';
  const ICONS: Record<ActionIconName, string> = { beaker, plan, trash, learning, done, skip, clear, focus, add, remove, back };
  let { name }: { name: ActionIconName } = $props();
</script>

<span class="icon" aria-hidden="true">{@html ICONS[name]}</span>

<style>
  .icon { display: inline-flex; flex: none; }
  .icon :global(svg) { width: 14px; height: 14px; }
</style>
