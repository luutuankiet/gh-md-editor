// Compiled SQL as its own editor tab, keyed `dbt-compiled:<model path>`. App-server owns it like any
// other tab (move, split, close, restore) and refreshes its text through compiledText() when the tab
// opens, as the model's unsaved buffer changes (dbt-core; Fusion compiles the saved file), when any dbt
// file is saved, and when the engine, target or run mode changes. The text is editable as a scratch
// copy: never written to disk, and a refresh leaves edits alone until they are discarded.
import { DBT_API } from './api';
import { dbt, dbtMode } from './state.svelte';

export const COMPILED_PREFIX = 'dbt-compiled:';
export const compiledTabKey = (src: string) => COMPILED_PREFIX + src;
export const compiledSource = (key: string) => (key.startsWith(COMPILED_PREFIX) ? key.slice(COMPILED_PREFIX.length) : null);
/** Jinja delimiters pair up: a half-typed `{{` would only produce a compile error, so it is not sent. */
export function jinjaBalanced(t: string) {
  const n = (re: RegExp) => (t.match(re) || []).length;
  return n(/\{\{/g) === n(/\}\}/g) && n(/\{%/g) === n(/%\}/g) && n(/\{#/g) === n(/#\}/g);
}
export const compiledTabName = (src: string) => (src.split('/').pop() || src) + ' (compiled)';

function stamp(d: Date) {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** Header comment + compiled SQL for `src`, compiled from `text` (dbt-core) or the saved file (Fusion).
 *  Returns null when a newer compile of the same path superseded this one. */
export async function compiledText(src: string, text: string, signal?: AbortSignal): Promise<string | null> {
  const head = (lines: string[]) => lines.map((l) => '-- ' + l).join('\n') + '\n\n';
  if (dbt.state !== 'ready') return head([`Compiled SQL of ${src}`, 'dbt is not running: start it from the dbt panel; this tab fills in once it is ready.']);
  const r = await fetch(DBT_API + 'compile', { method: 'POST', signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: src, text, mode: $state.snapshot(dbtMode) }) });
  const j = await r.json().catch(() => ({}));
  if (j.superseded) return null;
  const fusion = !!j.onSave;
  const lines = [
    `Source model:  ${src}`,
    `Compiled path: ${j.compiledPath || '(unknown)'}${fusion ? '' : ' (where dbt compile writes it; this view compiles in memory)'}`,
    `Last updated:  ${stamp(new Date())} (${fusion ? 'refreshes on save' : 'follows unsaved edits to the model'})`,
    'Scratch copy: edit freely, it is never written to disk.',
    `Engine: ${fusion ? 'dbt Fusion' : 'dbt-core'} ${j.dbtVersion || '?'} | target: ${j.target || 'default'}${fusion ? ' | compiled from the saved file' : ' | incremental: ' + dbtMode.incremental + ' | defer: ' + (j.defer ? 'on' : 'off')}`,
  ];
  if (!r.ok || j.sql == null) return head([...lines, '', 'Compile failed:', ...String(j.error || r.statusText || 'unknown error').split('\n')]);
  return head(lines) + j.sql;
}
