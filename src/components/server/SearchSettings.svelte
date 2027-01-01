<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { loadSettings, teach } from '../../lib/teach.svelte';
  // Settings for searching the learning home by meaning. The key goes to the server
  // and never comes back: the page only learns whether one is saved.
  let { query = '', shown = $bindable(true) }: { query?: string; shown?: boolean } = $props();
  $effect(() => { shown = show; });
  type Status = { state: 'off' | 'waiting' | 'building' | 'ready' | 'unavailable'; reason?: string; done?: number; total?: number; needsKey?: boolean };
  type Saved = Record<string, unknown>;

  const WORDS = 'search by meaning learnersearch endpoint model api key embeddings exercises roadmaps skills other computers hosts sync vectors';
  const show = $derived(query.trim().toLowerCase().split(/\s+/).every((w) => WORDS.includes(w)));

  let form = $state({ enabled: true, endpoint: '', model: '', apiKey: '', otherHosts: false });
  // The values last filled in: a reload must not replace what is being typed.
  let filled = $state('');
  let saved = $state<Saved>({});
  let status = $state<Status | null>(null);
  let problem = $state('');
  let note = $state('');
  let busy = $state(false);
  const unsaved = $derived(!!filled && JSON.stringify(form) !== filled);
  const originOf = (address: string) => { try { return new URL(address.trim()).origin; } catch { return ''; } };
  const moved = $derived(!!saved['learnerSearch.apiKeySet'] && !form.apiKey && !!saved['learnerSearch.endpoint'] && !!form.endpoint.trim() && originOf(form.endpoint) !== originOf(String(saved['learnerSearch.endpoint'])));

  const syncReady = $derived(saved['sync.enabled'] === true && !!saved['sync.endpoint'] && !!saved['sync.username'] && !!saved['sync.passwordSet']);
  // What the switch for other computers still needs, in the order to fix it.
  const lacking = $derived([
    ...(form.enabled ? [] : ['search by meaning is switched off above']),
    ...(form.endpoint.trim() ? [] : ['no endpoint is set above']),
    ...(syncReady ? [] : ['sync is not set up on the Sync page']),
  ]);

  async function call<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(path, init);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error ?? `status ${res.status}`);
    return body as T;
  }
  function fill(s: Saved) {
    const typing = unsaved;
    saved = s;
    if (typing) return;
    form = { enabled: s['learnerSearch.enabled'] !== false, endpoint: String(s['learnerSearch.endpoint'] ?? ''), model: String(s['learnerSearch.model'] ?? ''), apiKey: '', otherHosts: s['learnerSearch.otherHosts'] === true };
    filled = JSON.stringify(form);
  }
  async function look() {
    try { status = await call<Status>('/api/learner-search/status'); problem = ''; }
    catch (e) { status = null; problem = (e as Error).message; }
  }
  // The store loads again whenever settings.json changes, whoever wrote it.
  $effect(() => {
    const s = teach.settings as unknown as Saved;
    if (!teach.loaded) return;
    untrack(() => { fill(s); void look(); });
  });
  async function act(work: () => Promise<string>) {
    busy = true; note = '';
    try { note = await work(); } catch (e) { note = `Failed: ${(e as Error).message}`; }
    busy = false;
    await look();
  }
  const write = (body: Saved) => call<Saved>('/api/teach/settings', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const save = () => act(async () => {
    const s = await write({
      'learnerSearch.enabled': form.enabled, 'learnerSearch.endpoint': form.endpoint.trim(), 'learnerSearch.model': form.model.trim() || null,
      'learnerSearch.otherHosts': form.otherHosts,
      ...(form.apiKey.trim() ? { 'learnerSearch.apiKey': form.apiKey.trim() } : {}),
    });
    filled = '';
    fill(s);
    return 'Saved.';
  });
  const removeKey = () => act(async () => { fill(await write({ 'learnerSearch.apiKey': null })); return 'Key removed.'; });
  const test = () => act(async () => {
    const r = await call<{ ok: boolean; reason?: string }>('/api/learner-search/test', { method: 'POST' });
    return r.ok ? 'It works: the service accepted the key and the model.' : `Failed: ${r.reason}.`;
  });

  onMount(() => {
    void loadSettings();
    const timer = setInterval(() => { if (status?.state === 'building') void look(); }, 2000);
    return () => clearInterval(timer);
  });
</script>

{#if show}
  <h2 data-cat="learner-search">Search by meaning</h2>
  <form class="ss" oninput={() => (note = '')} onsubmit={(e) => { e.preventDefault(); void save(); }}>
    <p>Lets the learning home find exercises, roadmap topics and skills that are related but use other words. Word search always works without it.</p>
    <p class="state" role="status" data-state={status?.state ?? 'unknown'}>
      {#if problem}Not available: {problem}
      {:else if !status}Looking…
      {:else if status.state === 'off'}Off: {saved['learnerSearch.enabled'] === false ? 'it is switched off below.' : 'no endpoint is set.'}
      {:else if status.state === 'waiting'}Set up. {status.done} of {status.total} items are prepared; the next search prepares the rest.
      {:else if status.state === 'building'}Preparing: {status.done} of {status.total} items.
      {:else if status.state === 'unavailable'}Unavailable: {status.reason}.
      {:else}Ready.{/if}
    </p>
    <label class="row"><input type="checkbox" bind:checked={form.enabled} /> Search by meaning</label>
    <label>Endpoint<input type="url" bind:value={form.endpoint} placeholder="https://… (OpenAI-compatible, without /embeddings)" /></label>
    <p>Searching sends the words you type and the titles and descriptions of your exercises, topics and skills to this address.</p>
    <label>Model<input bind:value={form.model} spellcheck="false" /></label>
    <label>API key<input type="password" bind:value={form.apiKey} autocomplete="new-password" placeholder={saved['learnerSearch.apiKeySet'] ? 'saved' : 'not set'} /></label>
    {#if moved}<p class="warn">This is another address. The saved key will not be sent there: enter the key again.</p>{/if}
    <label class="row"><input type="checkbox" bind:checked={form.otherHosts} aria-describedby="ss-other" /> Also search exercises on my other computers by meaning</label>
    <div id="ss-other" class="about">
      <p>Needs sync and an endpoint. Sends the vectors of this computer's exercises (numbers made from their titles and descriptions, never the text) to your sync service{syncReady ? ` at ${saved['sync.endpoint']}` : ''}, and reads those of your other computers there. Switch it on, with the same model, on each computer you want to find.</p>
      <p>Someone who can read that service and has the same model can check whether a text they guess matches. Switching this off deletes this computer's vectors there. Do that before you switch sync off, or they stay.</p>
      {#if form.otherHosts && lacking.length}<p class="warn">Not working yet: {lacking.join(', and ')}. Until then nothing new is sent, and search by meaning does not find exercises on your other computers.</p>{/if}
    </div>
    <div class="row acts">
      <button type="submit" disabled={busy || !unsaved}>Save</button>
      <button type="button" disabled={busy || unsaved || !saved['learnerSearch.endpoint'] || !!problem} onclick={() => void test()}>Test</button>
      {#if saved['learnerSearch.apiKeySet']}<button type="button" disabled={busy} onclick={() => void removeKey()}>Remove key</button>{/if}
      <span class="note" role="status">{unsaved && !busy ? 'Save your changes before testing.' : note}</span>
    </div>
  </form>
{/if}

<style>
  h2 { font-size: 18px; font-weight: 500; margin: 24px 0 8px; }
  .ss { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; max-width: 640px; } p { margin: 0; overflow-wrap: anywhere; color: var(--dim, #a0a0a0); } .state { color: var(--fg); } .warn { color: var(--fg); border-left: 3px solid var(--accent, #58a6ff); padding-left: 8px; }
  .acts { flex-wrap: wrap; }
  .about { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; padding-left: 22px; }
  label { display: flex; flex-direction: column; gap: 3px; } .row { display: flex; flex-direction: row; align-items: center; gap: 8px; }
  input:not([type=checkbox]) { min-width: 0; font: inherit; background: var(--ctl, #2a2c2e); color: var(--fg); border: 1px solid var(--edge, #757a80); border-radius: 4px; padding: 4px 8px; }
  button { font: inherit; background: var(--ctl, #2a2c2e); color: inherit; border: 1px solid var(--edge, #757a80); border-radius: 4px; padding: 3px 10px; cursor: pointer; }
  button:hover:not(:disabled) { border-color: var(--accent, #58a6ff); } button:disabled { opacity: 0.6; cursor: default; }
</style>
