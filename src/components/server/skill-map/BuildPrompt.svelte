<script lang="ts">
  // The agent prompt buttons for one skill. Asks the brief route once per node
  // for the learner's own history and adds it to the prompt; on any failure the
  // prompt uses what this page knows. The buttons themselves are PromptButtons,
  // the same ones the roadmaps show.
  import type { PromptNode } from '../../../../server/exercise-prompt.mjs';
  import PromptButtons from '../roadmaps/PromptButtons.svelte';
  import { openProject } from '../../../lib/lsp-control.svelte';

  let { node, emphasis = false }: { node: PromptNode; emphasis?: boolean } = $props();

  let fromServer = $state<PromptNode | null>(null);
  let asked = $state('');
  // Why the server refused the open folder; the prompt then lacks its place.
  let refused = $state('');
  $effect(() => {
    const id = node.id;
    if (asked === id) return;
    asked = id;
    fromServer = null;
    refused = '';
    fetch(`/api/learner/brief?${new URLSearchParams({ node: id, format: 'json', workspace: openProject() })}`)
      .then(async (r) => {
        if (r.ok) return r.json();
        const why = r.status === 400 ? (await r.json().catch(() => null))?.error : '';
        if (asked === id && why) refused = why;
        return null;
      })
      .then((j) => { if (asked === id && j?.node) fromServer = { ...node, ...j.node, exercises: j.node.exercises ?? node.exercises }; })
      .catch(() => {});
  });
</script>

<div class="build"><PromptButtons node={fromServer ?? node} {emphasis} />
  {#if refused}<p class="bad" role="alert">The prompt may name the wrong folder: {refused}</p>{/if}</div>

<style>
  .build { margin-top: 8px; }
  .bad { margin: 6px 0 0; font-size: 12px; color: var(--danger, #f85149); }
</style>
