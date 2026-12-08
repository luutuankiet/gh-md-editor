// dbt engine state for server mode. One status fetch at startup; nothing else runs until the user
// starts dbt (choice toast, the dbt panel, or autoStart in the launch settings).
import { choice, error as errorToast, progress } from '../toasts.svelte';

export const dbt = $state<{ present: boolean; state: string; openPanel: number }>({ present: false, state: 'off', openPanel: 0 });

async function post(p: string, body: unknown, signal?: AbortSignal) {
  const r = await fetch('/api/dbt/' + p, { method: 'POST', body: JSON.stringify(body ?? {}), signal, headers: { 'content-type': 'application/json' } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}

function showLogs() { dbt.openPanel++; }

function fail(title: string, msg: string) {
  errorToast(title + ': ' + msg, [{ label: 'Show logs', run: showLogs }], { key: 'dbt-error' });
}

export async function startDbt(restart = false) {
  let deps = false;
  try {
    const s = await (await fetch('/api/dbt/status', { cache: 'no-store' })).json();
    if (s.needsDeps) deps = (await choice('dbt packages are missing: install them with dbt deps?', ['Install', 'Skip'], { key: 'dbt-deps' })) === 'Install';
    dbt.state = 'parsing';
    const info = await progress(restart ? 'Restarting dbt' : 'Starting dbt (parsing the project)', (signal) => post(restart ? 'restart' : 'start', { deps }, signal), { key: 'dbt-start' });
    dbt.state = info.state;
    if (info.state === 'error') fail('dbt failed to start', info.error);
    return info;
  } catch (e) {
    dbt.state = 'off';
    if ((e as Error).name !== 'AbortError') fail('dbt failed to start', (e as Error).message);
  }
}

export async function runDeps() {
  try {
    await progress('Running dbt deps', (signal) => post('deps', {}, signal), { key: 'dbt-deps-run' });
  } catch (e) {
    if ((e as Error).name !== 'AbortError') fail('dbt deps failed', (e as Error).message);
  }
}

export async function dbtBoot() {
  try {
    const s = await (await fetch('/api/dbt/status', { cache: 'no-store' })).json();
    dbt.present = !!s.present; dbt.state = s.state;
    if (!s.present || s.state !== 'off') return;
    if (s.autoStart) { void startDbt(); return; }
    if ((await choice('dbt project detected: start dbt?', ['Start dbt', 'Not now'], { key: 'dbt-detected' })) === 'Start dbt') void startDbt();
  } catch {}
}
