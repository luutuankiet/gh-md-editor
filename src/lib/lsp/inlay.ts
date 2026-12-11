// Inlay hints (`textDocument/inlayHint`): parameter names and inferred types
// drawn inline. A file up to WHOLE_DOC_LINES lines is asked for in one go, a
// longer one in a wide band around the viewport. Each answer is merged into
// the hints already shown rather than replacing them, so scrolling back to a
// part of the file seen before draws it as it was, with no shift. VS Code's
// editor.inlayHints.enabled decides per language; the palette's Toggle Inlay
// Hints flips that for the session. What a server puts in its hints
// (typescript.inlayHints.* and the like) is its own setting, delivered through
// workspace/configuration.
import { LSPPlugin } from '@codemirror/lsp-client';
import { RangeSetBuilder, StateEffect, StateField, type Extension, type Range } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { languageIdFor, pathForUri } from './client';
import { editorSetting } from '../lang-assoc.svelte';

type Hint = {
  position: { line: number; character: number };
  label: string | { value: string; tooltip?: unknown }[];
  paddingLeft?: boolean; paddingRight?: boolean;
  tooltip?: string | { value: string };
};

export const INLAY_CHANGED = 'gmd:inlay-hints-changed';

// Toggle Inlay Hints inverts the setting for this page load, as VS Code's does.
let flipped = false;
export function toggleInlayHints() {
  flipped = !flipped;
  window.dispatchEvent(new CustomEvent(INLAY_CHANGED));
}

/** "on" and "onUnlessPressed" (no press-and-hold here) are on; the default is on. */
function settingOn(v: unknown): boolean {
  return !(v === false || v === 'off' || v === 'offUnlessPressed');
}

function enabledFor(uri: string): boolean {
  const path = pathForUri(uri);
  const lang = path == null ? null : languageIdFor(path);
  return settingOn(editorSetting('editor.inlayHints.enabled', lang)) !== flipped;
}

// VS Code's editor.inlayHints.maximumLength: hints longer than this many
// characters are cut with an ellipsis and the full label shows on hover.
// 0 turns the limit off.
function maxLength(uri: string): number {
  const path = pathForUri(uri);
  const lang = path == null ? null : languageIdFor(path);
  // Unset (undefined) or not a number falls back to VS Code's default.
  const v = editorSetting('editor.inlayHints.maximumLength', lang);
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 43;
}

function trim(text: string, max: number): string {
  return max > 0 && text.length > max ? text.slice(0, max).trimEnd() + '\u2026' : text;
}

class HintWidget extends WidgetType {
  constructor(readonly text: string, readonly title: string, readonly padL: boolean, readonly padR: boolean) { super(); }
  eq(o: HintWidget) { return o.text === this.text && o.title === this.title && o.padL === this.padL && o.padR === this.padR; }
  toDOM() {
    const el = document.createElement('span');
    el.className = 'cm-inlay-hint';
    el.textContent = this.text;
    if (this.title) el.title = this.title;
    if (this.padL) el.style.marginLeft = '0.3em';
    if (this.padR) el.style.marginRight = '0.3em';
    return el;
  }
  ignoreEvent() { return false; }
}

// `set` holds the hints for `from`..`to`; hints outside that span stay as
// they are. `null` clears every hint.
const setHints = StateEffect.define<{ set: DecorationSet; from: number; to: number } | null>();

const hintField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(set, tr) {
    set = set.map(tr.changes);
    for (const e of tr.effects) {
      if (!e.is(setHints)) continue;
      if (!e.value) { set = Decoration.none; continue; }
      const { from, to } = e.value;
      const add: Range<Decoration>[] = [];
      for (const it = e.value.set.iter(); it.value; it.next()) add.push(it.value.range(it.from, it.to));
      set = set.update({ filter: (f) => f < from || f > to, add });
    }
    return set;
  },
  provide: (f) => EditorView.decorations.from(f),
});

const textOf = (t: unknown) => (typeof t === 'string' ? t : (t as { value?: string } | undefined)?.value ?? '');

const DEBOUNCE_MS = 300;
// A file this short is asked for whole: every hint is in place before its
// line is first scrolled to.
const WHOLE_DOC_LINES = 5000;
// Lines asked for beyond the viewport in a longer file.
const MARGIN_LINES = 500;

const hintPlugin = ViewPlugin.fromClass(class {
  timer: ReturnType<typeof setTimeout> | undefined;
  seq = 0;
  // Spans of the current document whose hints are up to date. An edit empties
  // it; the hints themselves stay, mapped through the edit, until the answer
  // for the new text replaces them.
  covered: { from: number; to: number }[] = [];
  readonly onChanged: () => void;

  constructor(readonly view: EditorView) {
    this.onChanged = () => { this.covered = []; this.schedule(0); };
    window.addEventListener(INLAY_CHANGED, this.onChanged);
    this.schedule(DEBOUNCE_MS);
  }

  update(u: ViewUpdate) {
    if (u.docChanged) { this.covered = []; this.schedule(DEBOUNCE_MS); return; }
    // Setting the hints can itself report a viewport change; only a scroll
    // into a span not asked for yet needs a new request.
    const vp = u.view.viewport;
    if (u.viewportChanged && !this.covered.some((c) => c.from <= vp.from && c.to >= vp.to)) this.schedule(DEBOUNCE_MS);
  }

  schedule(ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.run(), ms);
  }

  clear() {
    if (this.view.state.field(hintField, false)?.size) this.view.dispatch({ effects: setHints.of(null) });
  }

  async run() {
    const view = this.view;
    const seq = ++this.seq;
    const plugin = LSPPlugin.get(view);
    // Attached before the server finished initializing: ask again shortly.
    if (plugin && !plugin.client.serverCapabilities) { this.schedule(1000); return; }
    if (!plugin || !plugin.client.serverCapabilities?.inlayHintProvider || !enabledFor(plugin.uri)) {
      this.covered = [];
      this.clear();
      return;
    }
    const doc = view.state.doc;
    let range = { from: 0, to: doc.length };
    if (doc.lines > WHOLE_DOC_LINES) {
      const from = doc.lineAt(view.viewport.from).number;
      const to = doc.lineAt(view.viewport.to).number;
      range = { from: doc.line(Math.max(1, from - MARGIN_LINES)).from, to: doc.line(Math.min(doc.lines, to + MARGIN_LINES)).to };
    }
    plugin.client.sync();
    const hints = await plugin.client.request<unknown, Hint[] | null>('textDocument/inlayHint', {
      textDocument: { uri: plugin.uri },
      range: { start: plugin.toPosition(range.from), end: plugin.toPosition(range.to) },
    }).catch(() => null);
    if (seq !== this.seq || LSPPlugin.get(view) !== plugin) return;
    // Edited while the server answered: the edit has already asked again, and
    // the hints shown meanwhile are mapped through it.
    if (view.state.doc !== doc) return;
    // A failed request keeps what is shown; the next scroll or edit asks again.
    if (!hints) return;
    const len = plugin.syncedDoc.length;
    const max = maxLength(plugin.uri);
    const out = hints.map((h) => {
      let at: number;
      try { at = plugin.fromPosition(h.position, plugin.syncedDoc); } catch { at = len; }
      at = plugin.unsyncedChanges.mapPos(Math.min(Math.max(at, 0), len));
      const full = typeof h.label === 'string' ? h.label : h.label.map((p) => p.value).join('');
      const text = trim(full, max);
      const tip = textOf(h.tooltip) || (Array.isArray(h.label) ? h.label.map((p) => textOf(p.tooltip)).filter(Boolean).join('\n') : '');
      const title = text === full ? tip : [full.trim(), tip].filter(Boolean).join('\n\n');
      return { at, w: new HintWidget(text, title, !!h.paddingLeft, !!h.paddingRight) };
    }).filter((x) => x.w.text).sort((a, b) => a.at - b.at);
    const b = new RangeSetBuilder<Decoration>();
    for (const x of out) b.add(x.at, x.at, Decoration.widget({ widget: x.w, side: 1 }));
    this.covered.push(range);
    view.dispatch({ effects: setHints.of({ set: b.finish(), ...range }) });
  }

  destroy() {
    clearTimeout(this.timer);
    window.removeEventListener(INLAY_CHANGED, this.onChanged);
  }
});

const theme = EditorView.baseTheme({
  '.cm-inlay-hint': {
    color: '#969696', backgroundColor: 'rgba(128,128,128,0.15)', borderRadius: '3px',
    padding: '0 3px', fontSize: '0.9em', fontStyle: 'normal', fontWeight: 'normal',
  },
});

export const inlayHints: Extension = [hintField, hintPlugin, theme];
