// The code editor's settings.json-driven extensions, built fresh from the
// current values each time. CodeTab holds each group in a Compartment and
// reconfigures it when a setting changes, so an open editor follows an edit to
// settings.json without being reopened.

import {
  EditorView,
  GutterMarker,
  drawSelection,
  gutter,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  highlightTrailingWhitespace,
  highlightWhitespace,
  keymap,
  layer,
  lineNumbers,
  scrollPastEnd,
  type LayerMarker,
} from '@codemirror/view';
import { EditorState, Prec, type Extension, type Text } from '@codemirror/state';
import { bracketMatching, codeFolding, foldGutter, foldService, indentUnit } from '@codemirror/language';
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import { indentationMarkers } from '@replit/codemirror-indentation-markers';
import { overviewRulerSource, wordSource } from './cm-overview-ruler';
import { cursorWordOccurrences, occurrenceTrigger, wordHighlight } from './word-highlight';
import { setting } from './settings-schema.svelte';
import { indentFoldService } from './fold-indent';
import { indentRainbow } from './indent-rainbow';
import { stickyScroll } from './sticky-scroll';

// ---- indentation ---------------------------------------------------------

/** The file's own indentation, or null when it has too few indented lines to tell. */
export function detectIndent(doc: Text): { tabs: boolean; size: number } | null {
  let tabs = 0;
  let spaced = 0;
  let prev = 0;
  const steps = new Map<number, number>();
  const last = Math.min(doc.lines, 2000);
  for (let n = 1; n <= last; n++) {
    const text = doc.line(n).text;
    if (!text.trim()) continue;
    if (text[0] === '\t') { tabs++; prev = 0; continue; }
    const width = text.length - text.trimStart().length;
    if (width) spaced++;
    // The step between a line and the one before it is what one indent is.
    const step = Math.abs(width - prev);
    if (step >= 2 && step <= 8) steps.set(step, (steps.get(step) ?? 0) + 1);
    prev = width;
  }
  if (tabs + spaced < 3) return null;
  if (tabs > spaced) return { tabs: true, size: 0 };
  let best = 0;
  let count = 0;
  for (const [step, c] of steps) if (c > count || (c === count && step < best)) { best = step; count = c; }
  return best ? { tabs: false, size: best } : null;
}

export function indentExtensions(lang: string | null, doc: Text): Extension {
  const size = setting<number>('editor.tabSize', lang);
  let spaces = setting<boolean>('editor.insertSpaces', lang);
  let unit = size;
  if (setting<boolean>('editor.detectIndentation', lang)) {
    const found = detectIndent(doc);
    if (found?.tabs) spaces = false;
    else if (found) { spaces = true; unit = found.size; }
  }
  return [EditorState.tabSize.of(size), indentUnit.of(spaces ? ' '.repeat(unit) : '\t')];
}

// ---- line numbers and folding (the gutter slot) -------------------------

class NumberMarker extends GutterMarker {
  constructor(readonly text: string) { super(); }
  eq(other: NumberMarker) { return other.text === this.text; }
  toDOM() { return document.createTextNode(this.text); }
}

// VS Code's "relative": the cursor's line shows its own number, the rest
// their distance from it. Redrawn on every cursor move.
const relativeNumbers = gutter({
  class: 'cm-lineNumbers',
  lineMarker(view, block) {
    const doc = view.state.doc;
    const n = doc.lineAt(block.from).number;
    const cur = doc.lineAt(view.state.selection.main.head).number;
    return new NumberMarker(String(n === cur ? n : Math.abs(n - cur)));
  },
  lineMarkerChange: (u) => u.selectionSet,
  initialSpacer: (view) => new NumberMarker(String(view.state.doc.lines)),
});

export function gutterExtensions(): Extension {
  const out: Extension[] = [];
  const mode = setting<string>('editor.lineNumbers');
  if (mode === 'on') out.push(lineNumbers());
  else if (mode === 'relative') out.push(relativeNumbers);
  if (setting<boolean>('editor.folding')) {
    // The fallback is registered before the grammar's own fold info is
    // consulted, so it defers to it internally; it covers grammars with none.
    out.push(codeFolding(), foldGutter(), foldService.of(indentFoldService));
  }
  return out;
}

export function stickyExtensions(): Extension {
  return setting<boolean>('editor.stickyScroll.enabled') ? stickyScroll(setting<number>('editor.stickyScroll.maxLineCount')) : [];
}

// ---- rulers ---------------------------------------------------------------

function rulerColumns(v: unknown): { col: number; color?: string }[] {
  if (!Array.isArray(v)) return [];
  const out: { col: number; color?: string }[] = [];
  for (const r of v) {
    if (typeof r === 'number' && r > 0) out.push({ col: r });
    else if (r && typeof r === 'object' && typeof (r as { column?: unknown }).column === 'number') {
      const c = r as { column: number; color?: unknown };
      out.push({ col: c.column, color: typeof c.color === 'string' ? c.color : undefined });
    }
  }
  return out;
}

class RulerMarker implements LayerMarker {
  constructor(readonly left: number, readonly height: number, readonly color: string | undefined) {}
  draw() {
    const el = document.createElement('div');
    el.className = 'cm-ruler';
    this.adjust(el);
    return el;
  }
  update(el: HTMLElement, prev: LayerMarker) {
    if (!(prev instanceof RulerMarker)) return false;
    this.adjust(el);
    return true;
  }
  eq(other: LayerMarker): boolean {
    return other instanceof RulerMarker && other.left === this.left && other.height === this.height && other.color === this.color;
  }
  private adjust(el: HTMLElement) {
    el.style.cssText = `position:absolute;top:0;width:0;left:${this.left}px;height:${this.height}px;border-left:1px solid ${this.color ?? 'var(--gmd-ruler-line, rgba(255,255,255,0.12))'};pointer-events:none`;
  }
}

function rulers(cols: { col: number; color?: string }[]): Extension {
  return layer({
    above: false,
    class: 'cm-rulers',
    markers(view) {
      // Column 0 is the content's left edge plus a line's own left padding.
      const s = view.scrollDOM.getBoundingClientRect();
      const c = view.contentDOM.getBoundingClientRect();
      const line = view.contentDOM.querySelector('.cm-line');
      const pad = line ? parseFloat(getComputedStyle(line).paddingLeft) || 0 : 6;
      const x0 = c.left - s.left + view.scrollDOM.scrollLeft + pad;
      const h = Math.max(view.contentHeight, view.scrollDOM.clientHeight);
      return cols.map((c) => new RulerMarker(Math.round(x0 + c.col * view.defaultCharacterWidth), h, c.color));
    },
    update: (u) => u.geometryChanged || u.viewportChanged || u.docChanged,
  });
}

// ---- everything else -----------------------------------------------------

// Clicking into a word marks its other copies exactly as double-clicking it
// does: the word highlight (word-highlight.ts) and its ruler ticks treat the
// word around a plain cursor as selected. The setting turns that off; the
// double-click highlight stays either way. gh-md-editor.occurrencesHighlight.trigger
// picks whether only a mouse click, or any caret move, lights the word up;
// typing never does.
export function occurrenceHighlight(lang: string | null = null): Extension {
  if (setting<boolean>('editor.occurrencesHighlight', lang) === false) return [];
  const trigger = setting<string>('gh-md-editor.occurrencesHighlight.trigger') === 'cursor' ? 'cursor' : 'click';
  return [cursorWordOccurrences.of(true), occurrenceTrigger.of(trigger)];
}

// For panes built without editingCore(): the word highlight itself, its ticks
// on an overviewRuler(), and the single-click switch.
export function wordOccurrences(): Extension {
  return [wordHighlight, overviewRulerSource.of(wordSource), occurrenceHighlight()];
}

export function prefsExtensions(lang: string | null): Extension {
  const out: Extension[] = [];
  const hl = setting<string>('editor.renderLineHighlight');
  if (hl === 'line' || hl === 'all') out.push(highlightActiveLine());
  if (hl === 'gutter' || hl === 'all') out.push(highlightActiveLineGutter());
  out.push(drawSelection({ cursorBlinkRate: setting<string>('editor.cursorBlinking') === 'solid' ? 0 : 1200 }));
  if (setting<string>('editor.matchBrackets') !== 'never') out.push(bracketMatching());
  // Clicking into a word marks its other occurrences, as VS Code does.
  out.push(occurrenceHighlight(lang));
  if (setting<string>('editor.autoClosingBrackets', lang) !== 'never') {
    out.push(closeBrackets(), Prec.high(keymap.of(closeBracketsKeymap)));
  }
  if (setting<boolean>('editor.guides.indentation')) {
    out.push(indentationMarkers({
      highlightActiveBlock: setting<boolean>('editor.guides.highlightActiveIndentation'),
      hideFirstIndent: false,
      colors: { light: '#d0d7de', dark: '#3c3c3c', activeLight: '#606060', activeDark: '#949494' },
    }));
  }
  // Beside the guides, not instead of them: the guides say which block a
  // line belongs to, the tint says how deep it is.
  if (setting<boolean>('gh-md-editor.editor.indentRainbow')) out.push(indentRainbow);
  const ws = setting<string>('editor.renderWhitespace');
  if (ws === 'all' || ws === 'boundary') out.push(highlightWhitespace());
  else if (ws === 'trailing') out.push(highlightTrailingWhitespace());
  if (setting<boolean>('editor.renderControlCharacters')) out.push(highlightSpecialChars());
  if (setting<boolean>('editor.scrollBeyondLastLine')) out.push(scrollPastEnd());
  const cols = rulerColumns(setting('editor.rulers', lang));
  if (cols.length) out.push(rulers(cols));
  return out;
}

// ---- save-time edits ------------------------------------------------------

/** files.trimTrailingWhitespace, files.insertFinalNewline, files.trimFinalNewlines as one set of changes. */
export function saveTrims(view: EditorView, lang: string | null): { from: number; to: number; insert: string }[] {
  const trimWs = setting<boolean>('files.trimTrailingWhitespace', lang);
  const finalNl = setting<boolean>('files.insertFinalNewline', lang);
  const trimNl = setting<boolean>('files.trimFinalNewlines', lang);
  if (!trimWs && !finalNl && !trimNl) return [];
  const doc = view.state.doc;
  const changes: { from: number; to: number; insert: string }[] = [];
  // Where the text ends once the trailing empty lines are gone: just after
  // the first newline that follows the last character of text.
  let end = doc.length;
  if (trimNl) {
    const txt = doc.toString();
    let i = txt.length;
    while (i > 0 && /\s/.test(txt[i - 1])) i--;
    const nl = txt.indexOf('\n', i);
    if (nl >= 0 && nl + 1 < txt.length) {
      end = nl + 1;
      changes.push({ from: end, to: txt.length, insert: '' });
    }
  }
  if (trimWs) {
    for (let n = 1; n <= doc.lines; n++) {
      const line = doc.line(n);
      if (line.from >= end) break;
      const m = /[ \t]+$/.exec(line.text);
      if (m) changes.push({ from: line.from + m.index, to: line.to, insert: '' });
    }
  }
  if (finalNl && end && doc.sliceString(end - 1, end) !== '\n') {
    changes.push({ from: doc.length, to: doc.length, insert: '\n' });
  }
  return changes;
}
