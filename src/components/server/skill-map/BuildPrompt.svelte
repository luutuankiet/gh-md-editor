<script lang="ts">
  // The agent prompt buttons for one skill. Asks the brief route once per node
  // for the learner's own history and adds it to the prompt; on any failure the
  // prompt uses what this page knows. The buttons themselves are PromptButtons,
  // the same ones the roadmaps show.
  import type { PromptNode } from '../../../../server/exercise-prompt.mjs';
  import PromptButtons from '../roadmaps/PromptButtons.svelte';
  import { currentWorkspace } from '../../../lib/lsp-control.svelte';

  let { node, emphasis = false }: { node: PromptNode; emphasis?: boolean } = $props();

  let fromServer = $state<PromptNode | null>(null);
  let asked = $state('');
  $effect(() => {
    const id = node.id;
    if (asked === id) return;
    asked = id;
    fromServer = null;
    fetch(`/api/learner/brief?${new URLSearchParams({ node: id, format: 'json', workspace: currentWorkspace() })}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => { if (asked === id && j?.node) fromServer = { ...node, ...j.node, exercises: j.node.exercises ?? node.exercises }; })
      .catch(() => {});
  });
</script>

<div class="build"><PromptButtons node={fromServer ?? node} {emphasis} /></div>

<style>
  .build { margin-top: 8px; }
</style>
