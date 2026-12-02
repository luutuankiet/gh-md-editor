// Inlay hints (`textDocument/inlayHint`): parameter names and inferred types
// drawn inline, for the visible lines only. VS Code's editor.inlayHints.enabled
// decides per language; the palette's Toggle Inlay Hints flips that for the
// session. What a server puts in its hints (typescript.inlayHints.* and the
// like) is its own setting, delivered through workspace/configuration.

import { LSPPlugin } from '@codemirror/lsp-client';
import { RangeSetBuilder, StateEffect, StateField, type Extension } from '@codemirror/state';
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

const setHints = StateEffect.define<DecorationSet>();

const hintField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(set, tr) {
    set = set.map(tr.changes);
    for (const e of tr.effects) if (e.is(setHints)) set = e.value;
    return set;
  },
  provide: (f) => EditorView.decorations.from(f),
});

const textOf = (t: unknown) => (typeof t === 'string' ? t : (t as { value?: string } | undefined)?.value ?? '');

const DEBOUNCE_MS = 300;
// Lines asked for beyond the viewport, so a short scroll needs no new request.
const MARGIN_LINES = 40;

const hintPlugin = ViewPlugin.fromClass(class {
  timer: ReturnType<typeof setTimeout> | undefined;
  seq = 0;
  asked: { from: number; to: number } | null = null;
  readonly onChanged: () => void;

  constructor(readonly view: EditorView) {
    this.onChanged = () => { this.asked = null; this.schedule(0); };
    window.addEventListener(INLAY_CHANGED, this.onChanged);
    this.schedule(DEBOUNCE_MS);
  }

  update(u: ViewUpdate) {
    if (u.docChanged) { this.asked = null; this.schedule(DEBOUNCE_MS); return; }
    // Setting the hints can itself report a viewport change; only a scroll
    // past what was already asked for needs a new request.
    const vp = u.view.viewport;
    if (u.viewportChanged && (!this.asked || vp.from < this.asked.from || vp.to > this.asked.to)) this.schedule(DEBOUNCE_MS);
  }

  schedule(ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.run(), ms);
  }

  clear() {
    if (this.view.state.field(hintField, false)?.size) this.view.dispatch({ effects: setHints.of(Decoration.none) });
  }

  async run() {
    const view = this.view;
    const seq = ++this.seq;
    const plugin = LSPPlugin.get(view);
    // Attached before the server finished initializing: ask again shortly.
    if (plugin && !plugin.client.serverCapabilities) { this.schedule(1000); return; }
    if (!plugin || !plugin.client.serverCapabilities?.inlayHintProvider || !enabledFor(plugin.uri)) {
      this.asked = null;
      this.clear();
      return;
    }
    const doc = view.state.doc;
    const from = doc.lineAt(view.viewport.from).number;
    const to = doc.lineAt(view.viewport.to).number;
    const range = { from: doc.line(Math.max(1, from - MARGIN_LINES)).from, to: doc.line(Math.min(doc.lines, to + MARGIN_LINES)).to };
    plugin.client.sync();
    const hints = await plugin.client.request<unknown, Hint[] | null>('textDocument/inlayHint', {
      textDocument: { uri: plugin.uri },
      range: { start: plugin.toPosition(range.from), end: plugin.toPosition(range.to) },
    }).catch(() => null);
    if (seq !== this.seq || LSPPlugin.get(view) !== plugin) return;
    if (!hints) { this.clear(); return; }
    const len = plugin.syncedDoc.length;
    const out = hints.map((h) => {
      let at: number;
      try { at = plugin.fromPosition(h.position, plugin.syncedDoc); } catch { at = len; }
      at = plugin.unsyncedChanges.mapPos(Math.min(Math.max(at, 0), len));
      const text = typeof h.label === 'string' ? h.label : h.label.map((p) => p.value).join('');
      const title = textOf(h.tooltip) || (Array.isArray(h.label) ? h.label.map((p) => textOf(p.tooltip)).filter(Boolean).join('\n') : '');
      return { at, w: new HintWidget(text, title, !!h.paddingLeft, !!h.paddingRight) };
    }).filter((x) => x.w.text).sort((a, b) => a.at - b.at);
    const b = new RangeSetBuilder<Decoration>();
    for (const x of out) b.add(x.at, x.at, Decoration.widget({ widget: x.w, side: 1 }));
    this.asked = range;
    view.dispatch({ effects: setHints.of(b.finish()) });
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
