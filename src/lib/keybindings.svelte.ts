// Keyboard shortcuts: one table of defaults, the user's `gh-md-editor.keybindings`
// entries on top, and every place that matches or displays a shortcut reads
// from here.
//
// Entries use VS Code's keybindings.json shape:
//   { "key": "mod+k mod+s", "command": "workbench.action.openGlobalKeybindings",
//     "when"?: "editorTextFocus && !terminalFocus", "args"?: any, "mac"?: "cmd+k cmd+s" }
// - `mod` (alias `cmdorctrl`) is Cmd on macOS and Ctrl everywhere else, so one
//   synced entry works on a Mac and on a Linux or ChromeOS machine.
// - `cmd`, `meta`, `win`, `super` are the literal Meta key; `ctrl` is literal Ctrl.
// - On macOS a `mac` field wins over `key`.
// - `"-<command>"` removes matching default rules (by `key` and `when` when given).
// - Later entries win, and user entries come after the defaults. The server
//   concatenates the arrays from VS Code's user settings, this editor's user
//   file and the workspace file, in that order.

import { EditorView, keymap, ViewPlugin, type KeyBinding } from '@codemirror/view';
import { Compartment, Prec, type Extension } from '@codemirror/state';
import { editorSettings } from './lang-assoc.svelte';

export const KEYBINDINGS_KEY = 'gh-md-editor.keybindings';

// ---------------------------------------------------------------- platform

function detectMac(): boolean {
  if (typeof navigator === 'undefined') return false;
  try {
    // A manual override, for checking how a synced entry resolves on the other OS.
    const o = localStorage.getItem('gmd:kb-platform');
    if (o === 'mac') return true;
    if (o === 'other') return false;
  } catch { /* storage blocked */ }
  const p = ((navigator as any).userAgentData?.platform ?? navigator.platform ?? '') as string;
  // ChromeOS reports "CrOS" or "Chrome OS": it has no Cmd key, so it is non-Mac.
  return /mac|iphone|ipad/i.test(p) && !/cros|chrome os/i.test(p);
}

export const IS_MAC = detectMac();

// ---------------------------------------------------------------- model

export interface KeybindingEntry {
  key?: string;
  command: string;
  when?: string;
  args?: unknown;
  mac?: string;
}

export interface Chord { ctrl: boolean; shift: boolean; alt: boolean; meta: boolean; key: string }

export type RuleSource = 'default' | 'user';

export interface Rule {
  command: string;
  key: string;            // the entry's text as written (after the mac pick)
  chords: Chord[];        // resolved for this OS
  when?: string;
  args?: unknown;
  source: RuleSource;
  index: number;          // position in its list, for "later wins"
}

// What the app knows how to show in the Keyboard Shortcuts table and the palette.
export interface CommandInfo { id: string; label: string }

const titles = new Map<string, string>();
const runners = new Map<string, (args?: unknown) => void>();

// The app registers what runs a command when the window-level handler sees its key.
export function registerCommands(list: { id: string; label: string; run?: (args?: unknown) => void }[]): void {
  for (const c of list) {
    if (!titles.has(c.id)) titles.set(c.id, c.label);
    if (c.run) runners.set(c.id, c.run);
  }
}
export function commandTitle(id: string): string { return titles.get(id) ?? DEFAULT_TITLES[id] ?? id; }
export function knownCommands(): CommandInfo[] {
  const ids = new Set<string>([...titles.keys(), ...Object.keys(DEFAULT_TITLES), ...DEFAULTS.map((d) => d.command)]);
  return [...ids].map((id) => ({ id, label: commandTitle(id) }));
}

// ---------------------------------------------------------------- defaults
// Browser-reserved chords (Mod+W/T/N, Mod+Shift+T, Mod+Tab, Mod+P, Mod+Shift+P)
// are never defaults: a page cannot claim them, so each command uses an alternative.

const E = 'editorTextFocus';
export const DEFAULTS: KeybindingEntry[] = [
  { key: 'mod+s', command: 'workbench.action.files.save' },
  { key: 'alt+w', command: 'workbench.action.closeActiveEditor' },
  { key: 'alt+n', command: 'workbench.action.files.newUntitledFile' },
  { key: 'alt+z', command: 'editor.action.toggleWordWrap' },
  { key: 'mod+b', command: 'workbench.action.toggleSidebarVisibility' },
  { key: 'mod+l', command: 'workbench.action.toggleSidebarVisibility' },
  // The right panel holds Source Control and Chat, so the short chord toggles
  // the panel as it is; the shifted one still brings Source Control forward.
  { key: 'mod+g', command: 'workbench.action.toggleAuxiliaryBar' },
  { key: 'mod+shift+g', command: 'gmd.view.toggleSourceControl' },
  { key: 'mod+1', command: 'workbench.action.togglePanel' },
  { key: 'mod+5', command: 'workbench.action.terminal.focus' },
  { key: 'ctrl+alt+shift+f', mac: 'cmd+ctrl+shift+f', command: 'search.action.openNewEditor' },
  { key: 'mod+shift+h', command: 'workbench.action.replaceInFiles' },
  { key: 'f4', command: 'search.action.focusNextSearchResult', when: '!searchEditorActive' },
  { key: 'shift+f4', command: 'search.action.focusPreviousSearchResult', when: '!searchEditorActive' },
  { key: 'mod+shift+f', command: 'workbench.action.quickOpen' },
  { key: 'mod+shift+x', command: 'workbench.action.showCommands' },
  { key: 'mod+shift+`', command: 'workbench.action.terminal.new' },
  { key: 'mod+up', command: 'gmd.panel.grow', when: 'panelFocus' },
  { key: 'mod+down', command: 'gmd.panel.shrink', when: 'panelFocus' },
  { key: 'mod+k mod+s', command: 'workbench.action.openGlobalKeybindings' },
  { key: 'mod+k r', command: 'workbench.files.action.showActiveFileInExplorer' },
  // VS Code's Go Back / Go Forward. Ctrl is literal on every platform, as in
  // VS Code on macOS. Alt+Left/Right (VS Code on Windows) only outside text:
  // inside an editor CodeMirror already uses them (syntax jump, or word jump
  // on macOS), and on macOS they move by word in every text field.
  { key: 'ctrl+-', command: 'workbench.action.navigateBack' },
  { key: 'ctrl+shift+-', command: 'workbench.action.navigateForward' },
  { key: 'alt+left', command: 'workbench.action.navigateBack', when: '!isMac && !inputFocus' },
  { key: 'alt+right', command: 'workbench.action.navigateForward', when: '!isMac && !inputFocus' },
  // The current exercise or Map item in another view. A terminal keeps Alt+key
  // (App-server's onKey), and the search editor has its own Alt+L. On macOS
  // Option+letter types a character, so a text field or an editor keeps it.
  { key: 'alt+l', command: 'gmd.exercises.showInList', when: '!searchEditorActive && (!isMac || !textFieldFocus)' },
  { key: 'alt+m', command: 'gmd.exercises.showOnMap', when: '!isMac || !textFieldFocus' },
  { key: 'alt+o', command: 'gmd.exercises.openCurrent', when: '!isMac || !textFieldFocus' },
  // Editor (CodeMirror) bindings.
  // Grow and shrink never take the keys that select to the line end (Cmd+Shift+
  // Arrow on macOS) or by word (Ctrl+Shift+Arrow elsewhere, Alt on macOS).
  // GNOME takes Ctrl+Alt+Shift+Left/Right to move a window between workspaces,
  // so VS Code's own Alt+Shift+Arrow stays as a second pair off macOS. It comes
  // first because the last entry is the one shown in menus.
  { key: 'alt+shift+right', command: 'editor.action.smartSelect.expand', when: `${E} && !isMac` },
  { key: 'alt+shift+left', command: 'editor.action.smartSelect.shrink', when: `${E} && !isMac` },
  { key: 'ctrl+alt+shift+right', mac: 'ctrl+cmd+shift+right', command: 'editor.action.smartSelect.expand', when: E },
  { key: 'ctrl+alt+shift+left', mac: 'ctrl+cmd+shift+left', command: 'editor.action.smartSelect.shrink', when: E },
  { key: 'mod+shift+l', command: 'editor.action.selectHighlights', when: E },
  { key: 'mod+shift+d', command: 'editor.action.selectHighlights', when: E },
  { key: 'alt+f3', command: 'editor.action.dirtydiff.next', when: E },
  { key: 'shift+alt+f3', command: 'editor.action.dirtydiff.previous', when: E },
  { key: 'shift+alt+f', command: 'editor.action.formatDocument', when: E },
  { key: 'f12', command: 'editor.action.revealDefinition', when: E },
  { key: 'alt+f12', command: 'editor.action.peekDefinition', when: E },
  { key: 'shift+f12', command: 'editor.action.referenceSearch.trigger', when: E },
  { key: 'shift+alt+f12', command: 'editor.action.referenceSearch.trigger', when: E },
  { key: 'mod+.', command: 'editor.action.quickFix', when: E },
  { key: 'f2', command: 'editor.action.rename', when: E },
  { key: 'f8', command: 'editor.action.marker.next', when: E },
  { key: 'shift+f8', command: 'editor.action.marker.prev', when: E },
  { key: 'alt+f8', command: 'gmd.editor.showProblem', when: E },
];

const DEFAULT_TITLES: Record<string, string> = {
  'editor.action.smartSelect.expand': 'Expand Selection',
  'editor.action.smartSelect.shrink': 'Shrink Selection',
  'editor.action.selectHighlights': 'Select All Occurrences',
  'editor.action.dirtydiff.next': 'Show Next Change',
  'editor.action.dirtydiff.previous': 'Show Previous Change',
  'editor.action.formatDocument': 'Format Document',
  'editor.action.revealDefinition': 'Go to Definition',
  'editor.action.peekDefinition': 'Peek Definition',
  'editor.action.referenceSearch.trigger': 'Find References',
  'editor.action.quickFix': 'Quick Fix',
  'editor.action.rename': 'Rename Symbol',
  'editor.action.marker.next': 'Go to Next Problem',
  'editor.action.marker.prev': 'Go to Previous Problem',
  'gmd.editor.showProblem': 'View Problem',
  'gmd.panel.grow': 'Grow Bottom Panel',
  'gmd.panel.shrink': 'Shrink Bottom Panel',
  'workbench.action.openGlobalKeybindings': 'Preferences: Open Keyboard Shortcuts',
};

// ---------------------------------------------------------------- parsing

const KEY_ALIASES: Record<string, string> = {
  esc: 'escape', return: 'enter', arrowleft: 'left', arrowright: 'right', arrowup: 'up', arrowdown: 'down',
  del: 'delete', ins: 'insert', plus: '=', option: 'alt', backquote: '`',
};

function parseChord(text: string, mac = IS_MAC): Chord | null {
  const c: Chord = { ctrl: false, shift: false, alt: false, meta: false, key: '' };
  // `+` separates; `-` does too (VS Code accepts both) unless it is the key itself.
  const parts = text.trim().toLowerCase().split(/\+|-(?!$)/).filter((p) => p !== '');
  if (!parts.length) return null;
  for (let i = 0; i < parts.length; i++) {
    const p = KEY_ALIASES[parts[i]] ?? parts[i];
    const last = i === parts.length - 1;
    if (p === 'ctrl' || p === 'control') c.ctrl = true;
    else if (p === 'shift') c.shift = true;
    else if (p === 'alt' || p === 'opt') c.alt = true;
    else if (p === 'meta' || p === 'cmd' || p === 'win' || p === 'super' || p === 'command') c.meta = true;
    else if (p === 'mod' || p === 'cmdorctrl' || p === 'ctrlcmd') { if (mac) c.meta = true; else c.ctrl = true; }
    else if (last) c.key = p.replace(/^\[(.+)\]$/, (_, code) => codeToKey(code) ?? code.toLowerCase());
    else return null;
  }
  return c.key ? c : null;
}

export function parseKey(text: string | undefined, mac = IS_MAC): Chord[] | null {
  if (!text || typeof text !== 'string') return null;
  const chords = text.trim().split(/\s+/).map((t) => parseChord(t, mac));
  if (!chords.length || chords.length > 2 || chords.some((c) => !c)) return null;
  return chords as Chord[];
}

const CODE_KEYS: Record<string, string> = {
  Backquote: '`', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Backslash: '\\',
  Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/', IntlBackslash: '\\',
  ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down', Space: 'space',
  NumpadAdd: 'numpad_add', NumpadSubtract: 'numpad_subtract', NumpadMultiply: 'numpad_multiply',
  NumpadDivide: 'numpad_divide', NumpadDecimal: 'numpad_decimal', NumpadEnter: 'enter',
};

function codeToKey(code: string): string | null {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
  if (/^Digit\d$/.test(code)) return code.slice(5);
  if (/^Numpad\d$/.test(code)) return 'numpad' + code.slice(6);
  if (/^F\d{1,2}$/.test(code)) return code.toLowerCase();
  if (CODE_KEYS[code]) return CODE_KEYS[code];
  if (/^[A-Z][a-zA-Z]+$/.test(code)) return code.toLowerCase(); // Enter, Escape, Tab, Home, PageUp ...
  return null;
}

const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'OS', 'AltGraph', 'CapsLock', 'Fn']);

// The physical key, so macOS Option combinations (Option+Z types Ω) still match.
export function eventChord(e: KeyboardEvent): Chord | null {
  if (MODIFIER_KEYS.has(e.key)) return null;
  const key = (e.code && codeToKey(e.code)) || (e.key.length === 1 ? e.key.toLowerCase() : e.key.toLowerCase());
  if (!key) return null;
  return { ctrl: e.ctrlKey, shift: e.shiftKey, alt: e.altKey, meta: e.metaKey, key };
}

const same = (a: Chord, b: Chord) =>
  a.key === b.key && a.ctrl === b.ctrl && a.shift === b.shift && a.alt === b.alt && a.meta === b.meta;

// ---------------------------------------------------------------- labels

const GLYPH: Record<string, string> = {
  left: '←', right: '→', up: '↑', down: '↓', enter: '↵', escape: 'Esc', space: 'Space', tab: 'Tab',
  backspace: '⌫', delete: 'Del', pageup: 'PgUp', pagedown: 'PgDn', home: 'Home', end: 'End',
};

function keyName(k: string, mac: boolean): string {
  if (mac && GLYPH[k]) return GLYPH[k];
  if (!mac && ['left', 'right', 'up', 'down'].includes(k)) return k[0].toUpperCase() + k.slice(1);
  if (GLYPH[k] && !['left', 'right', 'up', 'down', 'enter', 'backspace'].includes(k)) return GLYPH[k];
  if (/^f\d+$/.test(k) || k.length === 1) return k.toUpperCase();
  return k[0].toUpperCase() + k.slice(1);
}

export function chordLabel(c: Chord, mac = IS_MAC): string {
  if (mac) return (c.ctrl ? '⌃' : '') + (c.alt ? '⌥' : '') + (c.shift ? '⇧' : '') + (c.meta ? '⌘' : '') + keyName(c.key, true);
  const mods = [c.ctrl && 'Ctrl', c.meta && 'Meta', c.alt && 'Alt', c.shift && 'Shift'].filter(Boolean);
  return [...mods, keyName(c.key, false)].join('+');
}

export function chordsLabel(chords: Chord[] | null, mac = IS_MAC): string {
  return chords ? chords.map((c) => chordLabel(c, mac)).join(' ') : '';
}

// The key text as it resolves on the other OS, for the recorder's note.
export function otherOsLabel(entry: { key?: string; mac?: string }): string {
  const mac = !IS_MAC;
  const text = mac ? entry.mac ?? entry.key : entry.key;
  return `${chordsLabel(parseKey(text, mac), mac)} on ${mac ? 'macOS' : 'Linux, ChromeOS and Windows'}`;
}

// ---------------------------------------------------------------- rules

function userEntries(): KeybindingEntry[] {
  const v = editorSettings.all[KEYBINDINGS_KEY];
  return Array.isArray(v) ? v.filter((e) => e && typeof e === 'object' && typeof e.command === 'string') : [];
}

function toRule(e: KeybindingEntry, source: RuleSource, index: number): Rule | null {
  const key = IS_MAC ? e.mac ?? e.key : e.key;
  const chords = parseKey(key);
  if (!chords) return null;
  return { command: e.command, key: key!, chords, when: e.when?.trim() || undefined, args: e.args, source, index };
}

let cacheFor: unknown = Symbol();
let cache: Rule[] = [];

// Defaults minus removals, then user rules, in the order "later wins".
export function rules(): Rule[] {
  const raw = editorSettings.all[KEYBINDINGS_KEY];
  if (raw === cacheFor) return cache;
  const user = userEntries();
  const removals = user.filter((u) => u.command.startsWith('-'));
  const defs: Rule[] = [];
  DEFAULTS.forEach((d, i) => {
    const r = toRule(d, 'default', i);
    if (!r) return;
    const removed = removals.some((u) => {
      if (u.command.slice(1) !== d.command) return false;
      const uk = IS_MAC ? u.mac ?? u.key : u.key;
      if (uk) { const c = parseKey(uk); if (!c || c.length !== r.chords.length || !c.every((x, j) => same(x, r.chords[j]))) return false; }
      if (u.when && u.when.trim() !== (d.when ?? '')) return false;
      return true;
    });
    if (!removed) defs.push(r);
  });
  const mine = user
    .filter((u) => !u.command.startsWith('-'))
    .map((u, i) => toRule(u, 'user', i))
    .filter((r): r is Rule => !!r);
  cache = [...defs, ...mine];
  cacheFor = raw;
  return cache;
}

export function rulesFor(command: string): Rule[] { return rules().filter((r) => r.command === command); }

// The binding shown for a command: its last (winning) rule.
export function keyFor(command: string): Rule | null {
  const list = rulesFor(command);
  return list.length ? list[list.length - 1] : null;
}

// `Ctrl+Shift+F` or `⌘⇧F`, empty when the command has no key.
export function label(command: string): string { return chordsLabel(keyFor(command)?.chords ?? null); }
// " (Ctrl+Shift+F)" for tooltips, empty when unbound.
export function labelSuffix(command: string): string { const l = label(command); return l ? ` (${l})` : ''; }

// ---------------------------------------------------------------- when

export type WhenContext = Record<string, boolean | string | undefined>;

export function domContext(target?: EventTarget | null): WhenContext {
  const el = (target instanceof Element ? target : null) ?? (typeof document !== 'undefined' ? document.activeElement : null);
  const inEl = (sel: string) => !!el?.closest?.(sel);
  return {
    editorTextFocus: inEl('.cm-content'),
    editorFocus: inEl('.cm-editor'),
    terminalFocus: inEl('.xterm'),
    explorerFocus: inEl('.tree'),
    filesExplorerFocus: inEl('.tree'),
    inputFocus: !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || (el as HTMLElement).isContentEditable),
    // Narrower than inputFocus: a checkbox or a slider takes no typed text.
    textFieldFocus: !!el && (el.tagName === 'TEXTAREA' || (el as HTMLElement).isContentEditable || (el.tagName === 'INPUT' && !/^(checkbox|radio|range|button|submit|color|file)$/.test((el as HTMLInputElement).type))),
    searchViewletFocus: inEl('.spanel'),
    panelFocus: inEl('.bottompanel'),
    isMac: IS_MAC,
    isLinux: !IS_MAC && /linux|cros/i.test(typeof navigator !== 'undefined' ? navigator.platform : ''),
    isWindows: !IS_MAC && /win/i.test(typeof navigator !== 'undefined' ? navigator.platform : ''),
  };
}

// `!`, `&&`, `||`, `==`, `!=`, parentheses. An unknown key is false; a clause
// that does not parse is false, so a typo disables one rule instead of throwing.
export function evalWhen(when: string | undefined, ctx: WhenContext): boolean {
  if (!when) return true;
  const toks = when.match(/\(|\)|&&|\|\||!=|==|!|'[^']*'|"[^"]*"|[^\s()!&|=]+/g) ?? [];
  let i = 0;
  const val = (t: string) => (/^['"]/.test(t) ? t.slice(1, -1) : t);
  const primary = (): boolean => {
    const t = toks[i++];
    if (t === '!') return !primary();
    if (t === '(') { const v = or(); if (toks[i++] !== ')') throw 0; return v; }
    if (t === undefined || /^(&&|\|\||\)|==|!=)$/.test(t)) throw 0;
    if (t === 'true') return true;
    if (t === 'false') return false;
    if (toks[i] === '==' || toks[i] === '!=') {
      const op = toks[i++]; const rhs = toks[i++];
      if (rhs === undefined) throw 0;
      const eq = String(ctx[t] ?? '') === val(rhs);
      return op === '==' ? eq : !eq;
    }
    return !!ctx[t];
  };
  const and = (): boolean => { let v = primary(); while (toks[i] === '&&') { i++; const r = primary(); v = v && r; } return v; };
  const or = (): boolean => { let v = and(); while (toks[i] === '||') { i++; const r = and(); v = v || r; } return v; };
  try { const v = or(); return i === toks.length ? v : false; } catch { return false; }
}

// ---------------------------------------------------------------- matching

let pending: Chord | null = null;
let pendingTimer: ReturnType<typeof setTimeout> | undefined;
let recording = false;

export function setRecording(on: boolean): void { recording = on; pending = null; }
export function isRecording(): boolean { return recording; }
export function pendingChord(): Chord | null { return pending; }

export type Resolution = { kind: 'none' } | { kind: 'pending' } | { kind: 'rule'; rule: Rule };

// Which rule a keypress selects, keeping chord state between the two steps.
export function resolve(e: KeyboardEvent, ctx: WhenContext = domContext(e.target)): Resolution {
  const c = eventChord(e);
  if (!c) return pending ? { kind: 'pending' } : { kind: 'none' };
  const list = rules();
  if (pending) {
    const first = pending;
    pending = null;
    clearTimeout(pendingTimer);
    for (let i = list.length - 1; i >= 0; i--) {
      const r = list[i];
      if (r.chords.length === 2 && same(r.chords[0], first) && same(r.chords[1], c) && evalWhen(r.when, ctx)) return { kind: 'rule', rule: r };
    }
    return { kind: 'none' };
  }
  for (let i = list.length - 1; i >= 0; i--) {
    const r = list[i];
    if (!same(r.chords[0], c) || !evalWhen(r.when, ctx)) continue;
    if (r.chords.length === 1) return { kind: 'rule', rule: r };
    pending = c;
    clearTimeout(pendingTimer);
    pendingTimer = setTimeout(() => { pending = null; }, 3000);
    return { kind: 'pending' };
  }
  return { kind: 'none' };
}

// Runs a command registered with registerCommands. False when nothing runs it
// at window level (an editor command, left for CodeMirror's own keymap).
export function runCommand(id: string, args?: unknown): boolean {
  const run = runners.get(id);
  if (!run) return false;
  run(args);
  return true;
}
export function hasRunner(id: string): boolean { return runners.has(id); }

// True when a keypress is (or starts) one of the user's or default bindings for
// these commands; used by surfaces with their own key handlers.
export function matches(e: KeyboardEvent, command: string): boolean {
  const c = eventChord(e);
  if (!c) return false;
  return rulesFor(command).some((r) => r.chords.length === 1 && same(r.chords[0], c));
}

// ---------------------------------------------------------------- recording and conflicts

// A recorded keypress as entry text. On macOS Cmd is saved as `mod` and a
// physical Ctrl stays `ctrl`; elsewhere Ctrl is saved as `mod`. So a key
// recorded on one machine lands on the primary modifier of the other.
export function recordChord(e: KeyboardEvent): string | null {
  const c = eventChord(e);
  if (!c) return null;
  const parts: string[] = [];
  if (IS_MAC) { if (c.ctrl) parts.push('ctrl'); if (c.meta) parts.push('mod'); }
  else { if (c.ctrl) parts.push('mod'); if (c.meta) parts.push('meta'); }
  if (c.alt) parts.push('alt');
  if (c.shift) parts.push('shift');
  parts.push(c.key);
  return parts.join('+');
}

// Chords a page cannot take, or that ChromeOS keeps for itself.
const RESERVED_OTHER = ['ctrl+w', 'ctrl+t', 'ctrl+n', 'ctrl+shift+t', 'ctrl+shift+n', 'ctrl+shift+w', 'ctrl+tab', 'ctrl+shift+tab', 'ctrl+shift+q', 'ctrl+p', 'ctrl+shift+p', 'ctrl+pagedown', 'ctrl+pageup'];
const RESERVED_MAC = ['cmd+w', 'cmd+t', 'cmd+n', 'cmd+q', 'cmd+h', 'cmd+m', 'cmd+shift+t', 'cmd+shift+n', 'cmd+tab', 'cmd+p', 'cmd+shift+p'];

function reservedIn(key: string | undefined, mac: boolean): string | null {
  const chords = parseKey(key, mac);
  if (!chords) return null;
  const list = (mac ? RESERVED_MAC : RESERVED_OTHER).map((k) => parseKey(k, mac)![0]);
  return list.some((r) => same(r, chords[0])) ? chordLabel(chords[0], mac) : null;
}

// Two `when` clauses can both hold unless one is the plain negation of the other.
function whensOverlap(a?: string, b?: string): boolean {
  if (!a || !b) return true;
  const n = (s: string) => s.replace(/\s+/g, '');
  const x = n(a), y = n(b);
  return !(x === `!${y}` || y === `!${x}`);
}

export interface Conflict { kind: 'binding'; rule: Rule }
export interface ReservedWarning { kind: 'reserved'; label: string; os: string }

// What else the key does here, plus a reserved-chord warning for either OS.
export function conflictsFor(entry: { key?: string; mac?: string; when?: string; command: string }): (Conflict | ReservedWarning)[] {
  const out: (Conflict | ReservedWarning)[] = [];
  const mine = parseKey(IS_MAC ? entry.mac ?? entry.key : entry.key);
  if (mine) {
    for (const r of rules()) {
      if (r.command === entry.command || r.chords.length !== mine.length) continue;
      if (!r.chords.every((c, i) => same(c, mine[i]))) continue;
      if (whensOverlap(r.when, entry.when)) out.push({ kind: 'binding', rule: r });
    }
  }
  const here = reservedIn(IS_MAC ? entry.mac ?? entry.key : entry.key, IS_MAC);
  if (here) out.push({ kind: 'reserved', label: here, os: IS_MAC ? 'macOS' : 'this browser' });
  const there = reservedIn(!IS_MAC ? entry.mac ?? entry.key : entry.key, !IS_MAC);
  if (there) out.push({ kind: 'reserved', label: there, os: IS_MAC ? 'Linux and ChromeOS' : 'macOS' });
  return out;
}

// ---------------------------------------------------------------- CodeMirror

const CM_KEY: Record<string, string> = {
  left: 'ArrowLeft', right: 'ArrowRight', up: 'ArrowUp', down: 'ArrowDown', enter: 'Enter', escape: 'Escape',
  space: 'Space', tab: 'Tab', backspace: 'Backspace', delete: 'Delete', home: 'Home', end: 'End',
  pageup: 'PageUp', pagedown: 'PageDown', insert: 'Insert',
};

function cmChord(c: Chord): string {
  const k = CM_KEY[c.key] ?? (/^f\d+$/.test(c.key) ? c.key.toUpperCase() : c.key);
  return (c.ctrl ? 'Ctrl-' : '') + (c.alt ? 'Alt-' : '') + (c.meta ? 'Meta-' : '') + (c.shift ? 'Shift-' : '') + k;
}

// CodeMirror bindings for these commands, from the current rules. A rule with
// a `when` other than plain editor focus is checked when the key fires.
export function cmBindings(handlers: Record<string, (view: EditorView) => boolean>): KeyBinding[] {
  const out: KeyBinding[] = [];
  for (const r of rules()) {
    const h = handlers[r.command];
    if (!h) continue;
    out.push({
      key: r.chords.map(cmChord).join(' '),
      preventDefault: true,
      run: (view) => (evalWhen(r.when, { ...domContext(view.contentDOM), editorTextFocus: true, editorFocus: true }) ? h(view) : false),
    });
  }
  // Later rules win: CodeMirror tries bindings in order, so put the last first.
  return out.reverse();
}

const KB_EVENT = 'gmd:keybindings-changed';

// A keymap that rebuilds when the shortcuts change, with no editor reload.
export function rebindableKeymap(handlers: Record<string, (view: EditorView) => boolean>, prec: 'highest' | 'high' | 'default' = 'default'): Extension {
  const comp = new Compartment();
  const wrap = (b: KeyBinding[]) => {
    const k = keymap.of(b);
    return prec === 'highest' ? Prec.highest(k) : prec === 'high' ? Prec.high(k) : k;
  };
  const sync = ViewPlugin.define((view) => {
    const on = () => view.dispatch({ effects: comp.reconfigure(wrap(cmBindings(handlers))) });
    window.addEventListener(KB_EVENT, on);
    return { destroy: () => window.removeEventListener(KB_EVENT, on) };
  });
  return [comp.of(wrap(cmBindings(handlers))), sync];
}

// Fired after settings reload so open editors rebuild their keymaps.
if (typeof window !== 'undefined') {
  window.addEventListener('gmd:settings-changed', () => {
    cacheFor = Symbol();
    window.dispatchEvent(new CustomEvent(KB_EVENT));
  });
}

// ---------------------------------------------------------------- writing

// The entries in ~/.config/gh-md-editor/settings.json only, which is the one
// file this UI writes; the merged list also holds VS Code's and the workspace's.
export async function readUserLayer(workspace: string): Promise<{ user: KeybindingEntry[]; layers: { file: string; scope: string; entries: KeybindingEntry[] }[]; userFile: string }> {
  const r = await fetch(`/api/settings?workspace=${encodeURIComponent(workspace)}`, { cache: 'no-store' });
  if (!r.ok) throw new Error(`settings: HTTP ${r.status}`);
  const body = await r.json();
  const layers = ((body.layers ?? []) as { file: string; scope: string; values: Record<string, unknown> }[]).map((l) => ({
    file: l.file,
    scope: l.scope,
    entries: Array.isArray(l.values?.[KEYBINDINGS_KEY]) ? (l.values[KEYBINDINGS_KEY] as KeybindingEntry[]) : [],
  }));
  const userFile = body.files?.user as string;
  return { user: layers.find((l) => l.scope === 'user')?.entries ?? [], layers, userFile };
}
