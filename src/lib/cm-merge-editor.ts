// CodeMirror decorations for the three-way merge tab, shared by the read-only
// reference panes (Incoming, Current, Base) and the editable Result pane:
// the orange box around each conflict, the codelens strip above it, the tint
// on lines a side changed against the base, and the hatched spacer rows that
// keep Incoming and Current level with each other.

import { Decoration, EditorView, WidgetType } from '@codemirror/view';
import type { DecorationSet } from '@codemirror/view';
import { RangeSet } from '@codemirror/state';
import type { Text, Range } from '@codemirror/state';

export interface LensItem {
  label: string;
  title: string;
  run: () => void;
  disabled?: boolean;
  // Rendered as a checkbox: whether this side is part of the resolution.
  checkbox?: boolean;
  checked?: boolean;
  // Plain text rather than a link, such as the Result's state label.
  text?: boolean;
}

export interface LensRegion {
  from: number;
  to: number;
  active: boolean;
  // Drawn green-edged rather than orange once the conflict is handled.
  handled?: boolean;
  items: LensItem[];
}

export interface DecoInput {
  regions: LensRegion[];
  changed?: [number, number][];
  fillers?: { pos: number; lines: number; atEnd: boolean }[];
}

// A block widget rather than a Svelte element, so the strip takes part in
// CodeMirror's own layout and pushes the conflict down instead of covering it.
class LensWidget extends WidgetType {
  items: LensItem[];
  key: string;
  constructor(items: LensItem[], key: string) {
    super();
    this.items = items;
    this.key = key;
  }
  eq(other: LensWidget) { return other.key === this.key; }
  toDOM() {
    const strip = document.createElement('div');
    strip.className = 'cm-mrgLens';
    this.items.forEach((a, i) => {
      if (i > 0 && !a.checkbox && !this.items[i - 1].checkbox) {
        const sep = document.createElement('span');
        sep.className = 'cm-mrgSep';
        sep.textContent = '|';
        strip.appendChild(sep);
      }
      if (a.text) {
        const t = document.createElement('span');
        t.className = 'cm-mrgState';
        t.textContent = a.label;
        t.title = a.title;
        strip.appendChild(t);
        return;
      }
      if (a.checkbox) {
        const c = document.createElement('input');
        c.type = 'checkbox';
        c.className = 'cm-mrgCheck';
        c.checked = a.checked === true;
        c.title = a.title;
        c.addEventListener('mousedown', (e) => e.preventDefault());
        c.addEventListener('click', (e) => { e.preventDefault(); a.run(); });
        strip.appendChild(c);
        return;
      }
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = a.label;
      b.title = a.title;
      b.disabled = a.disabled === true;
      // The pane is read-only, but a mousedown would still move focus and
      // scroll the view before the click lands.
      b.addEventListener('mousedown', (e) => e.preventDefault());
      b.addEventListener('click', (e) => { e.preventDefault(); a.run(); });
      strip.appendChild(b);
    });
    return strip;
  }
  get estimatedHeight() { return 20; }
  ignoreEvent() { return true; }
}

class FillerWidget extends WidgetType {
  lines: number;
  constructor(lines: number) {
    super();
    this.lines = lines;
  }
  eq(other: FillerWidget) { return other.lines === this.lines; }
  toDOM(view: EditorView) {
    const d = document.createElement('div');
    d.className = 'cm-mrgFiller';
    d.style.height = `${this.lines * view.defaultLineHeight}px`;
    return d;
  }
  get estimatedHeight() { return this.lines * 18; }
  ignoreEvent() { return true; }
}

// Where an empty side's conflict would have been: a thin orange rule, so the
// box has somewhere to be even when the side contributes no lines.
class EmptyMarkWidget extends WidgetType {
  cls: string;
  constructor(cls: string) {
    super();
    this.cls = cls;
  }
  eq(other: EmptyMarkWidget) { return other.cls === this.cls; }
  toDOM() {
    const d = document.createElement('div');
    d.className = this.cls;
    return d;
  }
  ignoreEvent() { return true; }
}

export function mergeDecorations(doc: Text, input: DecoInput): DecorationSet {
  const ranges: Range<Decoration>[] = [];
  const clamp = (n: number) => Math.min(Math.max(0, n), doc.length);
  for (const [a, b] of input.changed ?? []) {
    const from = clamp(a);
    const to = clamp(b);
    if (to < from) continue;
    const deco = Decoration.line({ class: 'cm-mrgChanged' });
    for (let n = doc.lineAt(from).number, end = doc.lineAt(Math.max(from, to > from ? to - 1 : to)).number; n <= end; n++) {
      ranges.push(deco.range(doc.line(n).from));
    }
  }
  for (const f of input.fillers ?? []) {
    const pos = clamp(f.pos);
    const at = f.atEnd ? pos : doc.lineAt(pos).from;
    ranges.push(Decoration.widget({ widget: new FillerWidget(f.lines), block: true, side: f.atEnd ? 1 : -3 }).range(at));
  }
  for (const r of input.regions) {
    const from = clamp(r.from);
    const to = clamp(Math.max(r.from, r.to));
    const startLine = doc.lineAt(from);
    const state = `${r.active ? ' cm-mrgActive' : ''}${r.handled ? ' cm-mrgHandled' : ''}`;
    if (r.items.length) {
      const key = `${r.active}|${r.handled}|${r.items.map((i) => `${i.label}${i.disabled ? '-' : '+'}${i.checked ? 'x' : 'o'}`).join(',')}`;
      ranges.push(Decoration.widget({ widget: new LensWidget(r.items, key), block: true, side: -2 }).range(startLine.from));
    }
    if (to > from) {
      const last = doc.lineAt(to - 1).number;
      for (let n = startLine.number; n <= last; n++) {
        const cls = `cm-mrgBox${n === startLine.number ? ' cm-mrgBoxTop' : ''}${n === last ? ' cm-mrgBoxBottom' : ''}${state}`;
        ranges.push(Decoration.line({ class: cls }).range(doc.line(n).from));
      }
    } else {
      ranges.push(Decoration.widget({ widget: new EmptyMarkWidget(`cm-mrgEmpty${state}`), block: true, side: -1 }).range(startLine.from));
    }
  }
  return RangeSet.of(ranges, true);
}

const ORANGE = 'rgba(229, 133, 32, 0.55)';
const ORANGE_ON = 'rgba(229, 133, 32, 1)';
const GREEN = 'rgba(129, 201, 149, 0.6)';

export const mergeTheme = EditorView.theme({
  '.cm-mrgChanged': { backgroundColor: 'rgba(129, 201, 149, 0.16)' },
  '.cm-mrgBox': { boxShadow: `inset 1px 0 0 ${ORANGE}, inset -1px 0 0 ${ORANGE}`, backgroundColor: 'rgba(229, 133, 32, 0.13)' },
  '.cm-mrgBoxTop': { borderTop: `1px solid ${ORANGE}` },
  '.cm-mrgBoxBottom': { borderBottom: `1px solid ${ORANGE}` },
  '.cm-mrgBox.cm-mrgActive': { boxShadow: `inset 2px 0 0 ${ORANGE_ON}, inset -1px 0 0 ${ORANGE_ON}`, backgroundColor: 'rgba(229, 133, 32, 0.22)' },
  '.cm-mrgBoxTop.cm-mrgActive': { borderTopColor: ORANGE_ON },
  '.cm-mrgBoxBottom.cm-mrgActive': { borderBottomColor: ORANGE_ON },
  '.cm-mrgBox.cm-mrgHandled': { boxShadow: `inset 1px 0 0 ${GREEN}, inset -1px 0 0 ${GREEN}`, backgroundColor: 'transparent' },
  '.cm-mrgBoxTop.cm-mrgHandled': { borderTopColor: GREEN },
  '.cm-mrgBoxBottom.cm-mrgHandled': { borderBottomColor: GREEN },
  '.cm-mrgEmpty': { height: '0', borderTop: `2px solid ${ORANGE}` },
  '.cm-mrgEmpty.cm-mrgActive': { borderTopColor: ORANGE_ON },
  '.cm-mrgEmpty.cm-mrgHandled': { borderTopColor: GREEN },
  '.cm-mrgFiller': {
    backgroundImage: 'repeating-linear-gradient(-45deg, rgba(255,255,255,0.06) 0 1px, transparent 1px 6px)',
  },
  '.cm-mrgLens': {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    padding: '1px 8px',
    fontSize: '11px',
    lineHeight: '18px',
    color: '#949494',
    fontFamily: 'system-ui, sans-serif',
  },
  '.cm-mrgLens button': {
    font: 'inherit',
    color: '#949494',
    background: 'transparent',
    border: 'none',
    padding: '0',
    cursor: 'pointer',
  },
  '.cm-mrgLens button:hover:not(:disabled)': { color: '#3794ff', textDecoration: 'underline' },
  '.cm-mrgLens button:disabled': { color: '#5a5a5a', cursor: 'default' },
  '.cm-mrgSep': { color: '#5a5a5a' },
  '.cm-mrgState': { color: '#c5c8c6' },
  '.cm-mrgCheck': { margin: '0 2px 0 0', accentColor: '#e58520', cursor: 'pointer' },
});
