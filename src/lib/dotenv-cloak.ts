import { Decoration, EditorView, ViewPlugin, WidgetType } from '@codemirror/view';
import type { DecorationSet, ViewUpdate } from '@codemirror/view';
import { RangeSetBuilder, StateEffect, StateField, Transaction } from '@codemirror/state';
import type { EditorState, Extension } from '@codemirror/state';

// Hides the value half of every `KEY=value` line behind a pill, so a .env file
// can be opened on a shared screen without leaking the secrets in it. Purely
// visual: the document is untouched, so copying, searching and saving all still
// see the real text. Anything else would be a lie the editor could not keep.

// Whether the whole file is cloaked. Dispatched by the editor when the filename
// says .env, and by the palette toggle.
export const setCloak = StateEffect.define<boolean>();
// One line back into the clear, from clicking its pill.
export const revealCloakLine = StateEffect.define<number>();

// `live` turns true once the person has moved a cursor or typed since the cloak
// was armed. Until then the cursor is wherever the editor put it (line 1 on
// open, the target line in a peek), and uncovering that line would show a
// secret nobody asked to see.
type CloakState = { on: boolean; revealed: ReadonlySet<number>; live: boolean };

export const cloakState = StateField.define<CloakState>({
  create: () => ({ on: false, revealed: new Set<number>(), live: false }),
  update(value, tr) {
    let next = value;
    let touched = false;
    for (const e of tr.effects) {
      // Re-cloaking forgets every reveal: leaving them remembered would mean a
      // file that looks protected while three lines are still readable.
      if (e.is(setCloak)) { next = { on: e.value, revealed: new Set<number>(), live: false }; touched = true; }
      else if (e.is(revealCloakLine)) {
        const revealed = new Set(next.revealed);
        if (revealed.has(e.value)) revealed.delete(e.value);
        else revealed.add(e.value);
        next = { on: next.on, revealed, live: next.live };
        touched = true;
      }
    }
    // Any user-made selection or edit counts (clicks, arrow keys, typing,
    // added cursors); a cursor set by code, such as a restored view or a peek
    // jumping to its hit, does not.
    if (next.on && !next.live && !touched && tr.annotation(Transaction.userEvent) !== undefined) {
      next = { on: next.on, revealed: next.revealed, live: true };
    }

    // A reveal lasts exactly as long as the cursor stays on the line it
    // uncovered. Without this the file quietly accumulates readable lines: one
    // click each, none of them ever covered again until the whole file is
    // toggled. Skipped on the transaction that did the revealing, whose
    // selection is the one being moved onto the line.
    if (!touched && next.revealed.size && (tr.selection || tr.docChanged)) {
      const live = new Set<number>();
      for (const r of tr.state.selection.ranges) {
        const n = tr.state.doc.lineAt(r.head).number;
        if (next.revealed.has(n)) live.add(n);
      }
      if (live.size !== next.revealed.size) next = { on: next.on, revealed: live, live: next.live };
    }
    return next;
  },
});

export function isCloaked(state: { field: (f: typeof cloakState, req: false) => CloakState | undefined }): boolean {
  return state.field(cloakState, false)?.on ?? false;
}

class CloakWidget extends WidgetType {
  constructor(readonly len: number) {
    super();
  }
  eq(other: CloakWidget) {
    return other.len === this.len;
  }
  toDOM(view: EditorView) {
    const span = document.createElement('span');
    span.className = 'cm-env-cloak';
    // Length is suggested, not mirrored: a pill exactly as wide as the secret
    // leaks its length, and one fixed width makes a file of short flags look
    // like a file of long keys.
    span.textContent = '•'.repeat(Math.min(10, Math.max(3, Math.round(this.len / 3))));
    span.title = 'Value hidden: click to reveal';
    span.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const pos = view.posAtDOM(span);
      // The reveal is anchored to the cursor, so the click has to place one —
      // otherwise the value would uncover under a cursor parked on some other
      // line and vanish again on the very next keystroke.
      view.dispatch({
        effects: revealCloakLine.of(view.state.doc.lineAt(pos).number),
        selection: { anchor: pos },
        userEvent: 'select.pointer',
      });
      view.focus();
    });
    return span;
  }
  // The widget handles its own click; CodeMirror must not also try to place a
  // cursor inside a range that is not really there.
  ignoreEvent() {
    return true;
  }
}

// The lines that hold a cursor (each selection range's head), shown in the
// clear like a normal editor so a value can be read while it is typed. Empty
// until the person has moved or typed; see `live` above.
function cursorLines(state: EditorState): Set<number> {
  const out = new Set<number>();
  const st = state.field(cloakState, false);
  if (!st?.on || !st.live) return out;
  for (const r of state.selection.ranges) out.add(state.doc.lineAt(r.head).number);
  return out;
}

// Order-free comparison of two cursor-line sets, so a cursor moving within its
// line, or the ranges reordering, rebuilds nothing.
function sameLines(a: Set<number>, b: Set<number>): boolean {
  if (a.size !== b.size) return false;
  for (const n of a) if (!b.has(n)) return false;
  return true;
}

function build(view: EditorView, open: Set<number>): DecorationSet {
  const st = view.state.field(cloakState, false);
  if (!st?.on) return Decoration.none;
  const builder = new RangeSetBuilder<Decoration>();

  for (const { from, to } of view.visibleRanges) {
    let pos = from;
    while (pos <= to) {
      const line = view.state.doc.lineAt(pos);
      pos = line.to + 1;
      if (st.revealed.has(line.number) || open.has(line.number)) continue;

      const text = line.text;
      const lead = text.trimStart();
      if (!lead || lead.startsWith('#')) continue;
      const eq = text.indexOf('=');
      if (eq === -1) continue;

      // Keys stay visible — knowing which variables a file defines is the
      // reason to open it at all. Only the right-hand side is covered.
      let start = eq + 1;
      while (start < text.length && (text.charCodeAt(start) === 32 || text.charCodeAt(start) === 9)) start++;
      let end = text.length;
      while (end > start && (text.charCodeAt(end - 1) === 32 || text.charCodeAt(end - 1) === 9)) end--;
      if (end <= start) continue;

      builder.add(line.from + start, line.from + end, Decoration.replace({ widget: new CloakWidget(end - start) }));
    }
  }
  return builder.finish();
}

const theme = EditorView.baseTheme({
  '.cm-env-cloak': {
    padding: '0 5px',
    borderRadius: '3px',
    background: '#3a3a3a',
    color: '#949494',
    letterSpacing: '1px',
    cursor: 'pointer',
  },
  '.cm-env-cloak:hover': { background: '#505050', color: '#c5c8c6' },
  '&light .cm-env-cloak': { background: '#dcdcdc', color: '#6e7681' },
});

const cloakPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    open: Set<number>;
    constructor(view: EditorView) {
      this.open = cursorLines(view.state);
      this.decorations = build(view, this.open);
    }
    update(u: ViewUpdate) {
      // The field allocates a new value only when the cloak really changed, so
      // identity is the whole test: it catches the toggle, a click, and a
      // reveal expiring because the cursor walked off its line.
      const moved = u.startState.field(cloakState, false) !== u.state.field(cloakState, false);
      // A selection change alone rebuilds only when the set of cursor lines
      // changed; moving along a line or extending a selection on it does not,
      // so the pills do not flicker while typing or arrowing.
      let linesMoved = false;
      if (u.selectionSet || u.docChanged || moved) {
        const open = cursorLines(u.state);
        if (!sameLines(open, this.open)) { this.open = open; linesMoved = true; }
      }
      if (u.docChanged || u.viewportChanged || moved || linesMoved) this.decorations = build(u.view, this.open);
    }
  },
  { decorations: (v) => v.decorations },
);

export const dotenvCloak = [cloakState, cloakPlugin, theme];

// The same cloak for an editor whose file is known when its state is created,
// such as the peek's code pane: armed from the first frame, with no dispatch
// afterwards and so no flash of plain values. Use instead of `dotenvCloak`.
export function dotenvCloakArmed(on: boolean): Extension {
  return [
    cloakState.init(() => ({ on, revealed: new Set<number>(), live: false })),
    cloakPlugin,
    theme,
  ];
}
