<script lang="ts">
  import { untrack } from 'svelte';
  // The Sync page of the exercise home: this host's cloud sync settings. The home
  // renders the page heading and loads the sync store (`fleet`).
  import { tip } from '../../lib/tip';
  import { ago, fleet, loadFleet, saveSync, testSync } from '../../lib/exercises-home.svelte';

  // The password field starts empty; an empty password keeps the saved one.
  let form = $state({ enabled: false, endpoint: '', username: '', password: '', host: '', openUrl: '' });
  let formNote = $state('');
  let formBusy = $state(false);
  // The values last filled in: a reload of the store must not replace what is being typed.
  let filled = $state('');
  const unsaved = $derived(!!filled && JSON.stringify(form) !== filled);
  const noUrl = $derived(form.enabled && !(form.openUrl ?? '').trim());
  let serverEnabled: boolean | null = null;
  $effect(() => {
    const s = fleet.settings;
    if (!s) return;
    const switched = serverEnabled !== null && serverEnabled !== s.enabled;
    serverEnabled = s.enabled;
    if (untrack(() => unsaved)) {
      // Removing this host's data turned sync off: a stale tick would turn it on again with the next Save.
      if (switched) untrack(() => { form.enabled = s.enabled; filled = JSON.stringify({ ...JSON.parse(filled), enabled: s.enabled }); });
      return;
    }
    form = { enabled: s.enabled, endpoint: s.endpoint ?? '', username: s.username ?? '', password: '', host: s.host ?? '', openUrl: s.openUrl ?? '' };
    filled = untrack(() => JSON.stringify(form));
  });
  async function syncDo(what: 'save' | 'test') {
    formBusy = true; formNote = '';
    try {
      if (what === 'save') {
        const { password, ...rest } = form;
        await saveSync(password ? form : rest);
        formNote = 'Saved.';
        filled = '';
        await loadFleet();
      } else {
        const r = await testSync();
        formNote = r.ok ? 'Connected: health and sign-in both work.' : `Failed: ${r.error ?? 'unknown error'}`;
      }
    } catch (e) {
      formNote = `Failed: ${(e as Error)?.message ?? e}`;
    } finally { formBusy = false; }
  }
</script>

<div class="sync">
  <p class="muted">Cloud sync{fleet.enabled ? ` (on, as ${fleet.host})` : ' (off)'}</p>
  {#if fleet.settings?.enabled === false}<p>Sync is off, so your progress stays on this computer. To share it, fill in the fields, tick Sync this host and press Save.</p>
  {:else if fleet.enabled && fleet.error}<p role="status" title={fleet.error}>The sync service could not be reached, so you only see this computer's progress. Check the endpoint, then press Test.</p>{/if}
  <p class="muted">Shares your progress, roadmaps, daily plans, Map changes and focus sessions with their notes between your hosts, through a sync service you run. It also sends a text copy of each exercise folder, so you can restore it later or go on with it on another computer. Your attempts go with it, including the grader's messages, and so does the work you do here for another computer. Hidden files, files named like secrets and large files are left out. The password is sent only to that service.</p>
  <form oninput={() => (formNote = '')} onsubmit={(ev) => { ev.preventDefault(); void syncDo('save'); }}>
    <label class="wide"><input type="checkbox" bind:checked={form.enabled} /> Sync this host</label>
    <label>Endpoint<input type="url" bind:value={form.endpoint} placeholder="https://…" /></label>
    <label>Username<input bind:value={form.username} autocomplete="username" /></label>
    <label>Password<input type="password" bind:value={form.password} autocomplete="new-password" placeholder={fleet.settings?.passwordSet ? 'saved' : ''} /></label>
    <label>Host name<input bind:value={form.host} placeholder={fleet.settings?.defaultHost ?? ''} /></label>
    <label>Open URL<input type="url" bind:value={form.openUrl} placeholder="http://thishost:3457" aria-describedby={noUrl ? 'sync-no-url' : undefined} />
      {#if noUrl}<span class="hint" id="sync-no-url">Needed: without this address the sync service refuses this computer, and nothing is uploaded. Enter the address you open this editor at.</span>{/if}</label>
    <div class="wide">
      <button type="submit" disabled={formBusy}>Save</button>
      <button type="button" disabled={formBusy || unsaved} use:tip={'Checks that the service answers and accepts your sign-in. Sends no exercises.'} onclick={() => void syncDo('test')}>Test</button>
      <span class="muted" role="status">{#if unsaved && !formBusy}Save your changes before testing. {/if}{formNote}{#if !formNote && !unsaved && fleet.settings?.lastPush} Last push {ago(fleet.settings.lastPush.at)}: {fleet.settings.lastPush.ok ? 'ok' : fleet.settings.lastPush.error}{/if}</span>
    </div>
  </form>
</div>

<style>
  p { margin: 8px 0; } .muted { color: var(--dim); }
  form { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px 12px; margin-top: 8px; }
  label { display: flex; flex-direction: column; gap: 3px; font-size: 12px; color: var(--dim); }
  .hint { color: var(--warm, #e58520); }
  .wide { grid-column: 1 / -1; display: flex; flex-direction: row; align-items: center; gap: 8px; }
  input:not([type=checkbox]) { min-width: 0; font: inherit; background: var(--ctl); color: var(--fg); border: 1px solid var(--edge); border-radius: 4px; padding: 4px 8px; }
  button { font: inherit; background: var(--ctl); color: inherit; border: 1px solid var(--edge); border-radius: 4px; padding: 3px 10px; cursor: pointer; white-space: nowrap; }
  button:hover:not(:disabled) { border-color: var(--accent); } button:disabled { opacity: 0.6; cursor: default; }
  button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
</style>
