// One word-wrap preference, shared by every text surface in the app: the
// markdown cockpit, the code editor, both diff panes and the four merge panes.
// The search results deliberately never wrap and do not read it.
//
// These used to be four independent localStorage keys with three different
// value encodings, so turning wrap on in the diff left the code editor
// unwrapped and the choice a user had just made looked like it was ignored.
//
// A module-level rune rather than a Svelte store: every consumer already runs
// in runes mode, so `wrapPref.on` reads directly in markup and effects with no
// subscribe/unsubscribe bookkeeping.

import { editorSetting } from './lang-assoc.svelte';

const KEY = 'ghmd.wrap';

// Superseded keys with the encodings they used, in adoption order. Read once at
// startup so an existing preference survives the merge rather than silently
// resetting, then deleted so this cannot run a second time.
const LEGACY: [string, (v: string) => boolean][] = [
  ['gmd:wrap', (v) => v !== 'off'],
  ['ghmd.codeWrap', (v) => v === 'on'],
  ['ghmd.mergeWrap', (v) => v === 'on'],
  ['ghmd.diffWrap', (v) => v === '1'],
];

function load(): boolean {
  try {
    const stored = localStorage.getItem(KEY);
    if (stored !== null) return stored === 'on';
    let seeded: boolean | null = null;
    for (const [key, decode] of LEGACY) {
      const old = localStorage.getItem(key);
      if (old !== null && seeded === null) seeded = decode(old);
      localStorage.removeItem(key);
    }
    if (seeded !== null) {
      localStorage.setItem(KEY, seeded ? 'on' : 'off');
      return seeded;
    }
  } catch {
    // Private mode, or no DOM at all: fall through to the default.
  }
  // Off by default: most tabs are code, diffs and merges, where wrapped lines
  // break column alignment and hide indentation. A stored `ghmd.wrap` still
  // wins, so anyone who already chose keeps their choice; the palette command
  // "Toggle Word Wrap Default" flips this app-wide value.
  return false;
}

let on = $state(load());

// editor.wordWrap in settings.json wins once it is set; the palette's
// "Toggle Word Wrap Default" writes it there. Until then the older browser-kept
// value stands, so a choice made before the setting existed is kept.
function current(): boolean {
  const v = editorSetting('editor.wordWrap');
  if (v === 'off') return false;
  if (v === 'on' || v === 'wordWrapColumn' || v === 'bounded') return true;
  return on;
}

function set(next: boolean) {
  if (next === current()) return;
  on = next;
  try { localStorage.setItem(KEY, next ? 'on' : 'off'); } catch { /* private mode */ }
  void import('./settings-schema.svelte').then((m) => m.writeUserSetting('editor.wordWrap', next ? 'on' : 'off')).catch(() => {});
}

// A second tab on the same workspace is the same person with the same
// preference. `storage` fires only in the tabs that did not do the writing,
// which is exactly the set that needs telling.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key === KEY && e.newValue !== null) on = e.newValue === 'on';
  });
}

export const wrapPref = {
  get on() { return current(); },
  set,
  toggle() { set(!current()); },
};
