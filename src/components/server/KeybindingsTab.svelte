<script lang="ts">
  // Preferences: Open Keyboard Shortcuts. Lists every command with its keys,
  // records new ones by keypress, and writes only the gh-md-editor user file
  // (gh-md-editor.keybindings in ~/.config/gh-md-editor/settings.json).
  import { onMount } from 'svelte';
  import {
    IS_MAC, KEYBINDINGS_KEY, DEFAULTS, rules, knownCommands, chordsLabel, parseKey, recordChord,
    otherOsLabel, conflictsFor, setRecording, readUserLayer, commandTitle,
    type KeybindingEntry, type Rule,
  } from '../../lib/keybindings.svelte';
  import { writeUserSetting } from '../../lib/settings-schema.svelte';
  import { currentWorkspace } from '../../lib/lsp-control.svelte';

  let { onOpenJson }: { onOpenJson: () => void } = $props();

  let query = $state('');
  let layers = $state<{ file: string; scope: string; entries: KeybindingEntry[] }[]>([]);
  let userFile = $state('');
  let error = $state('');
  let busy = $state(false);
  // The row being recorded: its command, the rule it replaces, the chords so far.
  let rec = $state<{ id: string; rule: Rule | null; when?: string; chords: string[] } | null>(null);

  async function load() {
    try {
      const d = await readUserLayer(currentWorkspace());
      layers = d.layers;
      userFile = d.userFile;
      error = '';
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  }

  // The gh-md-editor user file: the one list this tab rewrites.
  const mine = () => layers.find((l) => l.scope === 'user' && /gh-md-editor/.test(l.file))?.entries ?? [];

  // Which file a user rule came from: the merged list is every layer's
  // entries in order, removals left out, the same walk rules() makes.
  let userSources = $derived.by(() => {
    const out: string[] = [];
    for (const l of layers) for (const e of l.entries) if (e && typeof e.command === 'string' && !e.command.startsWith('-')) out.push(l.file);
    return out;
  });
  const short = (f: string) => f.replace(/^.*\/(\.config|\.vscode)\//, '$1/');

  type Row = { id: string; label: string; rule: Rule | null };
  let rows = $derived.by<Row[]>(() => {
    const all = rules();
    const out: Row[] = [];
    for (const c of knownCommands()) {
      const rs = all.filter((r) => r.command === c.id);
      if (!rs.length) out.push({ id: c.id, label: c.label, rule: null });
      for (const r of rs) out.push({ id: c.id, label: c.label, rule: r });
    }
    // User rules for commands the app does not list still show.
    for (const r of all) if (!out.some((o) => o.rule === r)) out.push({ id: r.command, label: commandTitle(r.command), rule: r });
    return out.sort((a, b) => a.label.localeCompare(b.label));
  });
  let shown = $derived.by(() => {
    const q = query.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((r) => r.label.toLowerCase().includes(q) || r.id.toLowerCase().includes(q)
      || (r.rule && (r.rule.key.toLowerCase().includes(q) || chordsLabel(r.rule.chords).toLowerCase().includes(q))));
  });

  const source = (r: Rule | null) => (!r ? '' : r.source === 'default' ? 'Default' : short(userSources[r.index] ?? 'User'));
  const rowConflicts = (r: Rule) => conflictsFor({ key: r.key, command: r.command, when: r.when }).filter((c) => c.kind === 'binding');

  // The entry a default rule came from, with both its key and mac text, so a
  // removal written on one OS still matches on the other.
  const defaultEntry = (r: Rule) => DEFAULTS[r.index];

  async function save(next: KeybindingEntry[]) {
    busy = true;
    try {
      await writeUserSetting(KEYBINDINGS_KEY, next);
      await load();
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }

  // Drops the row's rule: a user entry in this file goes, anything else gets a `-command` entry.
  function withoutRule(list: KeybindingEntry[], r: Rule): KeybindingEntry[] {
    const file = r.source === 'user' ? userSources[r.index] : '';
    if (r.source === 'user' && /gh-md-editor/.test(file)) {
      const i = list.findIndex((e) => e.command === r.command && (IS_MAC ? e.mac ?? e.key : e.key) === r.key && (e.when ?? '') === (r.when ?? ''));
      if (i >= 0) return list.filter((_, j) => j !== i);
    }
    const d = r.source === 'default' ? defaultEntry(r) : null;
    const rm: KeybindingEntry = { key: d?.key ?? r.key, command: `-${r.command}` };
    if (d?.mac) rm.mac = d.mac;
    if (r.when) rm.when = r.when;
    return [...list, rm];
  }

  function remove(r: Rule) { void save(withoutRule(mine(), r)); }
  function reset(id: string) { void save(mine().filter((e) => e.command !== id && e.command !== `-${id}`)); }
  const hasUser = (id: string) => mine().some((e) => e.command === id || e.command === `-${id}`);

  function startRecord(row: Row) {
    rec = { id: row.id, rule: row.rule, when: row.rule?.when, chords: [] };
    setRecording(true);
  }
  function stopRecord() { rec = null; setRecording(false); }
  function confirmRecord() {
    if (!rec || !rec.chords.length) return;
    const entry: KeybindingEntry = { key: rec.chords.join(' '), command: rec.id };
    if (rec.when) entry.when = rec.when;
    const base = rec.rule ? withoutRule(mine(), rec.rule) : mine();
    stopRecord();
    void save([...base, entry]);
  }

  // While recording, every key is input: capture on window, ahead of the
  // workbench handler and CodeMirror, and stop it there.
  function onKey(e: KeyboardEvent) {
    if (!rec) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const plain = !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;
    if (plain && e.key === 'Escape') { stopRecord(); return; }
    if (plain && e.key === 'Enter' && rec.chords.length) { confirmRecord(); return; }
    const c = recordChord(e);
    if (!c) return;
    rec.chords = rec.chords.length >= 2 ? [c] : [...rec.chords, c];
  }

  let recText = $derived(rec ? rec.chords.join(' ') : '');
  let recWarnings = $derived(rec && recText ? conflictsFor({ key: recText, command: rec.id, when: rec.when }) : []);

  onMount(() => {
    void load();
    const reload = () => void load();
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('gmd:settings-changed', reload);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('gmd:settings-changed', reload);
      if (rec) setRecording(false);
    };
  });
  const MAP_KEYS = [
    ['h', 'Go to your current or last exercise'],
    ['z', 'Out to the whole tree, and back'],
    ['Escape', 'Close the card, then the side panel, then clear the selection'],
  ];
  const MAP_CANVAS_KEYS = [
    ['Up / Down', 'Go to the parent / into a child'],
    ['Left / Right', 'Go to the item beside it'],
    ['Enter', 'Show details'],
    ['Space', 'Fold or unfold'],
    ['x', 'Pick the item for a focus session, or take it out'],
    ['+ / -', 'Zoom in / out'],
    ['0', 'Fit the Map in the window'],
    ['Shift+F10 or Menu', 'Open the menu of the selected item'],
  ];
</script>

<div class="kb">
  <div class="kb-head">
    <div class="row">
      <input class="search" type="search" placeholder="Search by command, id or key" bind:value={query} aria-label="Search keyboard shortcuts" />
      <span class="count">{shown.length} binding{shown.length === 1 ? '' : 's'}</span>
      <button type="button" class="json" aria-label="Open Keyboard Shortcuts (JSON)" onclick={onOpenJson}>Open JSON</button>
    </div>
    <div class="note">
      Saved to <span class="mono">{userFile || 'the user settings file'}</span> under <span class="mono">{KEYBINDINGS_KEY}</span>.
      {IS_MAC ? 'Cmd is saved as mod, so it becomes Ctrl on Linux and ChromeOS.' : 'Ctrl is saved as mod, so it becomes Cmd on macOS.'}
    </div>
    {#if error}<div class="err">{error}</div>{/if}
  </div>

  {#if rec}
    <div class="rec" role="dialog" aria-label="Record keys">
      <div>Press the keys for <b>{commandTitle(rec.id)}</b>, up to two chords. Enter saves, Escape cancels.</div>
      <div class="rec-keys">{recText ? chordsLabel(parseKey(recText)) : '...'}</div>
      {#if recText}
        <div class="meta">Saved as <span class="mono">{recText}</span>; {otherOsLabel({ key: recText })}.</div>
        {#each recWarnings as w}
          <div class="warn">
            {#if w.kind === 'binding'}Also bound to {commandTitle(w.rule.command)}{w.rule.when ? ` when ${w.rule.when}` : ''}.
            {:else}{w.label} is reserved on {w.os}; the page may never see it.{/if}
          </div>
        {/each}
      {/if}
      <div class="row">
        <button type="button" class="ok" disabled={!recText || busy} onclick={confirmRecord}>Save</button>
        <button type="button" onclick={stopRecord}>Cancel</button>
      </div>
    </div>
  {/if}

  <div class="kb-body">
    <table>
      <thead><tr><th>Command</th><th>Keybinding</th><th>When</th><th>Source</th><th></th></tr></thead>
      <tbody>
        {#each shown as row (row.id + (row.rule ? `${row.rule.source}${row.rule.index}` : ''))}
          {@const conf = row.rule ? rowConflicts(row.rule) : []}
          <tr class:user={row.rule?.source === 'user'}>
            <td><div class="lbl">{row.label}</div><div class="id mono">{row.id}</div></td>
            <td>
              <button type="button" class="keycell" aria-label="Record keys for {row.label}" onclick={() => startRecord(row)}>
                {#if row.rule}<kbd>{chordsLabel(row.rule.chords)}</kbd>{:else}<span class="none">unbound</span>{/if}
              </button>
              {#if conf.length}<div class="warn small">Same key as {conf.map((c) => c.kind === 'binding' ? commandTitle(c.rule.command) : '').join(', ')}</div>{/if}
            </td>
            <td class="mono">{row.rule?.when ?? ''}</td>
            <td class="src">{source(row.rule)}</td>
            <td class="acts">
              <button type="button" disabled={busy} onclick={() => startRecord(row)}>Record keys</button>
              {#if row.rule}<button type="button" disabled={busy} onclick={() => remove(row.rule!)}>Remove</button>{/if}
              {#if hasUser(row.id)}<button type="button" class="link" disabled={busy} onclick={() => reset(row.id)}>Reset</button>{/if}
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
    <!-- Fixed keys, handled in MapView.svelte and MapCanvas.svelte; they are not bindings. -->
    <section class="fixed" aria-labelledby="map-keys">
      <h3 id="map-keys">On the Map</h3>
      <p>These keys cannot be changed. Those in the second group work after you click the Map or tab to it.</p>
      <dl>
        {#each MAP_KEYS as [keys, what] (keys)}<dt>{keys}</dt><dd>{what}</dd>{/each}
      </dl>
      <dl>
        {#each MAP_CANVAS_KEYS as [keys, what] (keys)}<dt>{keys}</dt><dd>{what}</dd>{/each}
      </dl>
    </section>
  </div>
</div>

<style>
  .fixed { padding: 12px 16px 20px; }
  .fixed h3 { margin: 0 0 4px; font-size: 13px; }
  .fixed p { margin: 0 0 8px; color: #999; }
  .fixed dl { display: grid; grid-template-columns: 160px 1fr; gap: 4px 12px; margin: 0 0 12px; }
  .fixed dd { margin: 0; }
  .kb { display: flex; flex-direction: column; height: 100%; min-height: 0; background: #1e1e1e; color: #ccc; font-size: 13px; position: relative; }
  .kb-head { padding: 10px 16px 8px; border-bottom: 1px solid #333; display: flex; flex-direction: column; gap: 6px; flex: none; }
  .row { display: flex; gap: 4px; align-items: center; }
  input { background: #2a2a2a; color: #ddd; border: 1px solid #3c3c3c; border-radius: 3px; font: inherit; font-size: 13px; }
  input:focus { outline: 1px solid #007fd4; border-color: #007fd4; }
  input.search { flex: 1; min-width: 0; padding: 5px 8px; }
  .count { color: #888; font-size: 12px; margin-left: 8px; white-space: nowrap; }
  .note, .meta { color: #888; font-size: 12px; }
  .mono { font-family: var(--mono, monospace); font-size: 12px; }
  .kb-body { flex: 1; min-height: 0; overflow: auto; padding: 0 16px 24px; }
  table { border-collapse: collapse; width: 100%; }
  th { position: sticky; top: 0; background: #1e1e1e; text-align: left; color: #888; font-weight: normal; font-size: 12px; padding: 6px 8px; border-bottom: 1px solid #333; }
  td { padding: 4px 8px; vertical-align: top; border-bottom: 1px solid #262626; }
  tr:hover td { background: #2a2d2e; }
  tr.user td:first-child { box-shadow: inset 2px 0 #0c7d9d; }
  .lbl { color: #e7e7e7; }
  .id { color: #777; font-size: 11px; }
  .src { color: #999; font-size: 12px; white-space: nowrap; }
  kbd { font-family: inherit; background: #333; border: 1px solid #444; border-bottom-color: #555; border-radius: 3px; padding: 1px 5px; color: #ddd; font-size: 12px; }
  .none { color: #666; font-style: italic; }
  .acts { white-space: nowrap; text-align: right; }
  .acts button { visibility: hidden; }
  tr:hover .acts button { visibility: visible; }
  .warn { color: #cca700; }
  .small { font-size: 11px; margin-top: 2px; }
  .err { color: #f48771; font-size: 12px; }
  button { background: transparent; color: #bbb; border: 1px solid transparent; border-radius: 3px; padding: 2px 6px; font-size: 12px; cursor: pointer; }
  button:hover:not(:disabled) { background: #333; color: #fff; }
  button:disabled { opacity: 0.5; cursor: default; }
  .keycell { padding: 1px 2px; }
  .json { border-color: #3c3c3c; }
  .ok { background: #0e639c; color: #fff; }
  .link { color: #4daafc; }
  .rec { position: absolute; top: 70px; left: 50%; transform: translateX(-50%); z-index: 5; background: #252526; border: 1px solid #007fd4; border-radius: 4px; padding: 12px 16px; display: flex; flex-direction: column; gap: 8px; min-width: 380px; box-shadow: 0 4px 16px rgba(0, 0, 0, 0.5); }
  .rec-keys { font-size: 20px; color: #fff; text-align: center; padding: 6px; border: 1px solid #3c3c3c; border-radius: 3px; background: #1e1e1e; }
</style>
