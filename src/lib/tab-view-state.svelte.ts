// Per-tab view state for the IDE shell: word wrap, diff view mode and scroll
// position, remembered per tab and persisted per workspace.
//
// The shell renders a group's active tab inside a `{#key}` block, so switching
// tabs destroys the component and rebuilds it from the buffer text. Everything
// the editor itself owns dies with it — the scroll offset, the current value of
// the wrap compartment, the fold state. Keeping the parts worth remembering out
// here, keyed by the tab's path, is what lets them survive both a tab switch
// and a reload.
//
// Wrap and diff view mode are stored as OVERRIDES. A tab nobody has toggled
// reads the app-wide default instead (`wrap-pref.svelte.ts`, `ghmd.diffView`),
// so a fresh workspace still behaves as one shared setting right up to the
// point where the user disagrees with it on a specific tab.
//
// Deliberately a separate localStorage key from the session snapshot: that
// snapshot re-serializes every open tab including up to half a megabyte of
// unsaved draft per tab, and scroll fires far more often than keystrokes.

import { wrapPref } from './wrap-pref.svelte';

export type DiffViewMode = 'split' | 'inline' | 'hunks';

export interface TabViewState {
  // Absent means "follow the app-wide default", which is not the same as false.
  wrap?: boolean;
  diffView?: DiffViewMode;
  /** Diff tabs: unchanged regions folded (default) or expanded and shaded. */
  foldUnchanged?: boolean;
  // A syntax language picked by hand, which outranks whatever the filename
  // implies. Load-bearing for a buffer that has no filename yet: the pick is
  // the only thing recording what the text is, so losing it on a tab switch
  // dropped the whole document back to plain text.
  //
  // Absent means the tab is in auto mode ("Auto Detect"): the language comes
  // from the filename, or failing that from `autoLang`. Present means pinned,
  // and detection leaves the tab alone until it is un-pinned again.
  lang?: string;
  // The language content detection last settled on (shebang or model), a
  // `LANGS` name. Only read while `lang` is absent and the filename maps to
  // nothing. Kept even when a pin covers it, so un-pinning returns straight to
  // the last guess instead of flashing plain text until detection re-runs.
  autoLang?: string;
  // A document line plus the pixel remainder inside it, for CodeMirror
  // surfaces. A raw pixel offset stops pointing at the same text the moment
  // wrap or font size changes, and wrap is now per-tab and can differ from what
  // it was when the offset was written.
  anchor?: { line: number; off: number };
  // Search editor: result lines edited and not yet written to their files.
  // The editor is destroyed on every tab switch and its results re-run on
  // mount, so the edits wait here and are laid back onto any line that still
  // shows the same original text.
  edits?: Array<{ path: string; line: number; orig: string; to: string }>;
  // Plain-DOM scrollers with no document behind them — the markdown preview,
  // the hunk columns, the commit rows — have nothing to anchor to, so they keep
  // pixels. `aux` is the second scroller in the tabs that have two.
  px?: number;
  aux?: number;
  // Which commit the graph tab has open in its details pane, and which folders
  // are folded shut in that commit's file tree. Stored rather than re-derived
  // because there is nothing to re-derive them from: a selection is a thing the
  // reader did, and the pane it opens is the whole reason the tab was left.
  sha?: string;
  folds?: string[];
  // Graph search mode. Absent means highlight, the default.
  graphFilter?: boolean;
  // Whether the merge tab shows the common ancestor as a third pane between
  // Incoming and Current. Off by default, as in VS Code: the changed-line tint
  // on each side already says what moved relative to it.
  showBase?: boolean;
  // Which conflict the merge tab had selected. Without it, a tab returned to
  // announces "Conflict 1 of N" and reveals the first one no matter which was
  // being worked on, while the result pane comes back where it was left.
  conflict?: number;
}

interface Stored {
  v: 1;
  order: string[];
  tabs: Record<string, TabViewState>;
}

// Set once by the IDE shell. The GitHub Pages and VS Code builds never call
// init, so every lookup there misses and falls through to the app-wide default,
// which is exactly the behaviour they had before any of this existed.
let scope: string | null = null;
let tabs = $state<Record<string, TabViewState>>({});
// Least-recently-touched first. A workspace accumulates one entry per file ever
// opened, and the origin's whole localStorage budget is a few megabytes.
let order: string[] = [];
const CAP = 300;

function storageKey() {
  return `ghmd.tabview:${scope ?? ''}`;
}

function adopt(raw: string) {
  const parsed = JSON.parse(raw) as Stored;
  if (parsed?.v !== 1 || !parsed.tabs) return;
  tabs = parsed.tabs;
  order = (parsed.order ?? Object.keys(parsed.tabs)).filter((k) => k in parsed.tabs);
}

export function initTabViewState(folder: string) {
  if (scope === folder) return;
  scope = folder;
  tabs = {};
  order = [];
  try {
    const raw = localStorage.getItem(storageKey());
    if (raw) adopt(raw);
  } catch {
    // Private mode, or a torn write from an older version: start clean rather
    // than take the whole shell down over a cache.
    tabs = {};
    order = [];
  }
}

let timer: ReturnType<typeof setTimeout> | undefined;
function persist() {
  if (scope === null) return;
  clearTimeout(timer);
  timer = setTimeout(() => {
    const payload: Stored = { v: 1, order, tabs };
    try { localStorage.setItem(storageKey(), JSON.stringify(payload)); } catch { /* quota — drop */ }
  }, 300);
}

// Called on every write so the eviction order reflects use, not creation.
function touch(key: string) {
  const at = order.indexOf(key);
  if (at !== -1) order.splice(at, 1);
  order.push(key);
  while (order.length > CAP) {
    const evicted = order.shift();
    if (evicted !== undefined && evicted !== key) delete tabs[evicted];
  }
}

export function patchTabView(key: string, patch: Partial<TabViewState>) {
  if (!key || scope === null) return;
  tabs[key] = { ...(tabs[key] ?? {}), ...patch };
  touch(key);
  persist();
}

export function tabViewOf(key: string): TabViewState | undefined {
  return key ? tabs[key] : undefined;
}

// Reactive: reads `tabs`, so a toggle anywhere settles every pane in that tab.
export function wrapFor(key: string): boolean {
  const own = key ? tabs[key]?.wrap : undefined;
  return own ?? wrapPref.on;
}

export function setWrapFor(key: string, on: boolean) {
  // No tab to attach the override to — the surfaces outside the IDE shell, and
  // the sidebar panels — so this is the app-wide default being set directly.
  if (!key || scope === null) { wrapPref.set(on); return; }
  patchTabView(key, { wrap: on });
}

export function toggleWrapFor(key: string) {
  setWrapFor(key, !wrapFor(key));
}

export function diffViewFor(key: string, fallback: DiffViewMode): DiffViewMode {
  const own = key ? tabs[key]?.diffView : undefined;
  return own ?? fallback;
}

// Language mode. Reactive like wrapFor: they read `tabs`, so an editor that
// resolves its grammar from them re-resolves the moment any caller (the
// picker, the palette) changes the pin.
export function pinnedLangFor(key: string): string | undefined {
  return key ? tabs[key]?.lang : undefined;
}

export function autoLangFor(key: string): string | undefined {
  return key ? tabs[key]?.autoLang : undefined;
}

// Pick a language by hand. The tab stops following detection.
export function pinLangFor(key: string, lang: string) {
  patchTabView(key, { lang });
}

// "Auto Detect": drop the pin, so the filename or detection decides again.
export function unpinLangFor(key: string) {
  if (!key || tabs[key]?.lang === undefined) return;
  patchTabView(key, { lang: undefined });
}

export function setAutoLangFor(key: string, autoLang: string) {
  if (!key || tabs[key]?.autoLang === autoLang) return;
  patchTabView(key, { autoLang });
}

// Save As turns a synthetic `untitled:` key into a real path. Carrying the
// state across keeps the tab from visibly resetting the moment it gains a name.
// The whole entry moves, so the pin (`lang`) and the last detected language
// (`autoLang`) both travel with it; deciding which of them still applies once
// the file has an extension is the caller's business.
export function renameTabView(from: string, to: string) {
  const state = from ? tabs[from] : undefined;
  if (!state || from === to) return;
  tabs[to] = state;
  delete tabs[from];
  const at = order.indexOf(from);
  if (at !== -1) order[at] = to;
  persist();
}

// A second browser tab on the same workspace is the same person, same as the
// app-wide default already assumes. `storage` fires only in the tabs that did
// not do the writing, which is the set that needs telling.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (scope === null || e.key !== storageKey() || e.newValue === null) return;
    try { adopt(e.newValue); } catch { /* torn write — keep what we have */ }
  });
}
