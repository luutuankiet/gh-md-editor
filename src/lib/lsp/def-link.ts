// Cmd/Ctrl+hover link, as in VS Code: while Mod is held over an identifier the
// language server can resolve, the word is underlined and the cursor becomes a
// pointer, so Mod+click (handled in CodeTab) is visibly a jump before it
// happens. The server is asked at most once per word occurrence until the
// document changes, and only after the mouse rests for a moment, so sweeping
// across a file with Mod held does not flood it with definition requests.

import { StateEffect, StateField, type Extension } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, type DecorationSet } from '@codemirror/view';
import { lspDefinition } from './actions';
import type { Conn } from './client';

const REST_MS = 150;

const setLink = StateEffect.define<{ from: number; to: number } | null>();

const linkField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(set, tr) {
    // Any edit invalidates the answer; the next mouse move asks again.
    let next = tr.docChanged ? Decoration.none : set;
    for (const e of tr.effects) {
      if (!e.is(setLink)) continue;
      next = e.value ? Decoration.set([Decoration.mark({ class: 'cm-defLink' }).range(e.value.from, e.value.to)]) : Decoration.none;
    }
    return next;
  },
  provide: (f) => EditorView.decorations.from(f),
});

const isMod = (e: MouseEvent | KeyboardEvent) => e.metaKey || e.ctrlKey;

/** `lsp` returns the tab's current server connection, or null when it has none. */
export function defLink(lsp: () => { conn: Conn; uri: string } | null): Extension {
  const plugin = ViewPlugin.fromClass(class {
    // Word start + text -> whether the server has a definition. Cleared on
    // every edit, which is what "document version" means here.
    cache = new Map<string, boolean>();
    timer: ReturnType<typeof setTimeout> | undefined;
    last: { x: number; y: number } | null = null;
    shown = '';
    asking = '';
    // Mod as of the last mouse or key event.
    held = false;

    constructor(readonly view: EditorView) {}

    update(u: { docChanged: boolean }) {
      if (u.docChanged) { this.cache.clear(); this.shown = ''; }
    }

    clear() {
      clearTimeout(this.timer);
      if (!this.shown) return;
      this.shown = '';
      this.view.dispatch({ effects: setLink.of(null) });
    }

    schedule() {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => void this.resolve(), REST_MS);
    }

    async resolve() {
      const view = this.view;
      const ls = lsp();
      const at = this.last;
      if (!ls || !at) return this.clear();
      const pos = view.posAtCoords(at);
      const w = pos == null ? null : view.state.wordAt(pos);
      const text = w ? view.state.sliceDoc(w.from, w.to) : '';
      if (!w || !/^[A-Za-z_$][\w$]*$/.test(text)) return this.clear();
      const key = `${w.from}:${text}`;
      if (key === this.shown) return;
      let has = this.cache.get(key);
      if (has === undefined) {
        // One request in flight at a time; the mouse resting elsewhere after
        // it lands schedules the next word.
        if (this.asking) return;
        this.asking = key;
        const doc = view.state.doc;
        try { has = (await lspDefinition(ls.conn, ls.uri, view, w.from)).length > 0; } catch { has = false; }
        this.asking = '';
        // An edit while waiting makes the answer describe another text.
        if (view.state.doc !== doc) return;
        this.cache.set(key, has);
      }
      // Only show it while Mod is still held over the same word.
      const now = this.last && view.posAtCoords(this.last);
      const still = now != null && now >= w.from && now <= w.to;
      if (!has || !still || !this.held) return this.clear();
      this.shown = key;
      view.dispatch({ effects: setLink.of({ from: w.from, to: w.to }) });
    }

    destroy() { clearTimeout(this.timer); }
  }, {
    eventHandlers: {
      mousemove(e) {
        this.last = { x: e.clientX, y: e.clientY };
        this.held = isMod(e);
        if (!this.held) return this.clear();
        // The underline follows the mouse: leaving the shown word hides it at
        // once, and the next word is asked about after the rest.
        if (this.shown) {
          const pos = this.view.posAtCoords(this.last);
          const w = pos == null ? null : this.view.state.wordAt(pos);
          if (!w || `${w.from}:${this.view.state.sliceDoc(w.from, w.to)}` !== this.shown) this.clear();
        }
        this.schedule();
      },
      // Pressing Mod with the mouse already resting over a word.
      keydown(e) {
        if ((e.key === 'Meta' || e.key === 'Control') && this.last) { this.held = true; this.schedule(); }
      },
      keyup(e) {
        if (!isMod(e)) { this.held = false; this.clear(); }
      },
      mouseleave() { this.last = null; this.held = false; this.clear(); },
      blur() { this.held = false; this.clear(); },
    },
  });
  return [
    linkField,
    plugin,
    EditorView.baseTheme({ '.cm-defLink': { textDecoration: 'underline', cursor: 'pointer' } }),
  ];
}
