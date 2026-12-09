// dbt engine state for server mode. One status fetch at startup; nothing else runs until the user
// starts dbt (choice toast, the dbt panel, or autoStart in the launch settings).
import { tick } from 'svelte';
import { DBT_API } from './api';
import { choice, error as errorToast, progress } from '../toasts.svelte';

// focus: path of the dbt SQL file last focused in an editor (the lineage canvas follows it); openLineage: bump to show it.
export const dbt = $state<{ present: boolean; missing: boolean; state: string; openPanel: number; target: string | null; targets: string[]; version: string | null; workspace: string; focus: string; openLineage: number; engine: string | null; saved: number; reparse: string }>({ present: false, missing: false, state: 'off', openPanel: 0, target: null, targets: [], version: null, workspace: '', focus: '', openLineage: 0, engine: null, saved: 0 , reparse: ''});

// Run mode for live compile, kept per browser. Target is not here: changing it restarts the engine.
export type DbtMode = { incremental: 'auto' | 'on' | 'off'; warehouse: '' | 'cache' | 'block'; defer: boolean; favorState: boolean };
const MODE_KEY = 'gmd:dbt-mode';
export const dbtMode = $state<DbtMode>({ incremental: 'auto', warehouse: '', defer: false, favorState: true, ...(() => { try { return JSON.parse(localStorage.getItem(MODE_KEY) || '{}'); } catch { return {}; } })() });
// Preview request: bumping req makes the Preview tab run it. sql is a selected fragment ('' = the model).
export const dbtPreview = $state<{ req: number; path: string; text: string; sql: string; what: string }>({ req: 0, path: '', text: '', sql: '', what: '' });
export function requestPreview(path: string, text: string, sql = '', what = '') { Object.assign(dbtPreview, { path, text, sql, what, req: dbtPreview.req + 1 }); }
export function saveMode() { try { localStorage.setItem(MODE_KEY, JSON.stringify(dbtMode)); } catch {} }

// The one dbt bottom tab and its segments; the last segment is kept per browser. openDbt(seg) shows
// the dbt tab on that segment (App-server watches `open`). openPanel, openLineage and a preview
// request route there too: Info, Lineage and Preview.
export type DbtSeg = 'lineage' | 'preview' | 'macros' | 'info';
const SEG_KEY = 'gmd:dbt-segment';
const SEGS: DbtSeg[] = ['lineage', 'preview', 'macros', 'info'];
const savedSeg = (): DbtSeg => { try { const v = localStorage.getItem(SEG_KEY) as DbtSeg; return SEGS.includes(v) ? v : 'lineage'; } catch { return 'lineage'; } };
export const dbtTab = $state<{ seg: DbtSeg; open: number }>({ seg: savedSeg(), open: 0 });
export function setDbtSeg(seg: DbtSeg) { dbtTab.seg = seg; try { localStorage.setItem(SEG_KEY, seg); } catch {} }
export function openDbt(seg: DbtSeg) { setDbtSeg(seg); dbtTab.open++; }

function noteInfo(info: { state?: string; target?: string | null; targets?: string[]; dbtVersion?: string | null; workspace?: string; engine?: string | null }) {
  if (info.workspace) dbt.workspace = info.workspace;
  if (info.engine !== undefined) dbt.engine = info.engine;
  if (info.state) dbt.state = info.state;
  dbt.reparse = (info as { reparse?: string | null }).reparse || '';
  dbt.target = info.target ?? null; dbt.targets = info.targets ?? []; dbt.version = info.dbtVersion ?? null;
}

// Target switch: saved to the launch settings, then the engine restarts on it.
export async function switchTarget(target: string) {
  await fetch(DBT_API + 'settings', { method: 'PUT', body: JSON.stringify({ target }), headers: { 'content-type': 'application/json' } });
  return startDbt(true);
}

export async function refreshDbtInfo() {
  try { noteInfo(await (await fetch(DBT_API + 'info', { cache: 'no-store' })).json()); } catch {}
}

async function post(p: string, body: unknown, signal?: AbortSignal) {
  const r = await fetch(DBT_API + p, { method: 'POST', body: JSON.stringify(body ?? {}), signal, headers: { 'content-type': 'application/json' } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}

function showLogs() { dbt.openPanel++; openDbt('info'); }

export const DBT_MISSING = 'dbt project detected, but dbt not found: no .venv or venv with dbt here and none on PATH. Set the dbt executable or Python in the dbt launch settings, or a launch prefix such as "uv run".';

function fail(title: string, msg: string) {
  errorToast(title + ': ' + msg, [{ label: 'Show logs', run: showLogs }], { key: 'dbt-error' });
}

export async function startDbt(restart = false) {
  let deps = false;
  try {
    const s = await (await fetch(DBT_API + 'status', { cache: 'no-store' })).json();
    if (s.needsDeps) deps = (await choice('dbt packages are missing: install them with dbt deps?', ['Install', 'Skip'], { key: 'dbt-deps' })) === 'Install';
    dbt.state = 'parsing';
    const info = await progress(restart ? 'Restarting dbt' : 'Starting dbt (parsing the project)', (signal) => post(restart ? 'restart' : 'start', { deps }, signal), { key: 'dbt-start' });
    noteInfo(info);
    if (info.state === 'error') fail('dbt failed to start', info.error);
    return info;
  } catch (e) {
    dbt.state = 'off';
    if ((e as Error).name !== 'AbortError') fail('dbt failed to start', (e as Error).message);
  }
}

// reparse: after deps, dbt-core reparses and Fusion restarts, so new package macros and nodes show up.
export async function runDeps(reparse = false) {
  try {
    const r = await progress(reparse ? 'Running dbt deps, then reparsing' : 'Running dbt deps', (signal) => post('deps', { reparse }, signal), { key: 'dbt-deps-run' });
    if (r?.info) noteInfo(r.info);
  } catch (e) {
    if ((e as Error).name !== 'AbortError') fail('dbt deps failed', (e as Error).message);
  }
}

// A branch move that changed packages.yml, dependencies.yml or package-lock.yml: the server sets pkgChanged
// (a counter per change); the browser asks once per change. "Not now" clears it on the server too.
let pkgAsked = 0;
async function offerDeps(p: { branch: string; gen: number } | null | undefined) {
  if (!p || p.gen === pkgAsked) return;
  pkgAsked = p.gen;
  const a = await choice('Packages changed on ' + p.branch + ': run dbt deps?', ['Run', 'Not now'], { key: 'dbt-pkg-changed' });
  if (a === 'Run') await runDeps(true);
  else if (a === 'Not now') void fetch(DBT_API + 'deps-dismiss', { method: 'POST' }).catch(() => {});
}

export async function dbtBoot() {
  try {
    const s = await (await fetch(DBT_API + 'status', { cache: 'no-store' })).json();
    dbt.present = !!s.present; dbt.missing = !!s.missing; dbt.state = s.state;
    // Baseline the follow counter here, not at the first poll: a page loaded in a hidden tab does not poll,
    // and a checkout finished before it turns visible would otherwise become the baseline and never reload.
    followGen = s.branchGen ?? 0;
    followGit();
    void offerDeps(s.pkgChanged);
    if (s.state === 'ready') void refreshDbtInfo();
    if (!s.present || s.state !== 'off') return;
    // A dbt project with no dbt to run: say so instead of offering a start that cannot work.
    if (s.missing) { errorToast(DBT_MISSING, [{ label: 'Open dbt settings', run: showLogs }], { key: 'dbt-missing' }); return; }
    if (s.autoStart) { void startDbt(); return; }
    if ((await choice('dbt project detected: start dbt?', ['Start dbt', 'Not now'], { key: 'dbt-detected' })) === 'Start dbt') void startDbt();
  } catch {}
}

// Not-ready text for the dbt views: while the server re-parses after a git branch move, say so instead of
// "start dbt", so no view shows the last branch's graph as current. Only a branch the server names counts:
// a restart the user started is plain 'parsing' and keeps the usual text.
export const dbtWaitText = (what: string) => dbt.state === 'reparsing' && dbt.reparse ? 'Re-parsing dbt for branch ' + dbt.reparse + '...' : 'Start dbt to see ' + what + '.';

// Follow git branch moves: while an engine runs and the tab is visible, ask the server for its state every
// 2 s, and at once on a git refresh event. The timer exists only in that window: cleared when dbt stops
// or the tab is hidden, set again when both hold. The server notices the checkout itself; this only
// carries 'reparsing' and the return to 'ready' (which every view keys its reload on) to the browser.
const LIVE = ['ready', 'reparsing', 'parsing', 'detecting'];
let followTimer: ReturnType<typeof setInterval> | null = null, followArmed = false, followGen = -1;
const following = () => LIVE.includes(dbt.state) && !document.hidden;
async function followStatus() {
  if (!following()) return;
  try {
    const s = await (await fetch(DBT_API + 'status', { cache: 'no-store' })).json();
    // A Fusion follow can finish between two polls: ready -> ready, but the counter moved. Show the
    // reparsing state for one flush so every view still reloads on the return to ready.
    const missed = followGen >= 0 && s.branchGen !== followGen && s.state === 'ready' && dbt.state === 'ready';
    followGen = s.branchGen ?? 0;
    if (missed) { dbt.reparse = s.branchLast || ''; dbt.state = 'reparsing'; await tick(); }
    dbt.reparse = s.reparse || '';
    void offerDeps(s.pkgChanged);
    if (s.state !== dbt.state) { dbt.state = s.state; if (s.state === 'ready') void refreshDbtInfo(); }
  } catch {}
}
function syncFollow() {
  const on = following();
  if (on && !followTimer) followTimer = setInterval(followStatus, 2000);
  else if (!on && followTimer) { clearInterval(followTimer); followTimer = null; }
}
export function followGit() {
  if (followArmed || typeof window === 'undefined') return;
  followArmed = true;
  $effect.root(() => { $effect(() => { void dbt.state; syncFollow(); }); });
  document.addEventListener('visibilitychange', () => { syncFollow(); if (!document.hidden) void followStatus(); });
  window.addEventListener('gmd:git-refresh', () => void followStatus());
}
