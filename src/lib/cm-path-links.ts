// Links inside a code tab: a file path written in a comment, a string or a
// docstring is underlined once the server says the file exists, and
// Cmd/Ctrl-click opens it (at the line for `a.py:10`, with the lines selected
// for `a.py:10-11`). Web addresses in the same places open in a browser tab.
// Shift-click opens either in a new window, and a right click gets the
// browser's link menu. A plain click still places the cursor.
import { Decoration, EditorView, ViewPlugin } from '@codemirror/view';
import type { DecorationSet, ViewUpdate } from '@codemirror/view';
import { StateEffect } from '@codemirror/state';
import type { EditorState, Extension, Range } from '@codemirror/state';
import { language, syntaxTree } from '@codemirror/language';
import { findPaths } from './term-links';
import { openExternal } from './open-external';
import { MOD_NAME, ideFileUrl, isMenuPress, linkGesture, offerLinkMenu } from './link-gestures';

type Source = {
  /** The file in the tab, as the server names it; '' when it has none. */
  file: () => string;
  /** The open workspace folder; '' for the served root. */
  workspace: () => string;
};
type Hit = { from: number; to: number; url?: string; path?: string; line?: number; endLine?: number };

const SETTLE_MS = 150;
// Matches the server's cap on one request.
const BATCH = 64;
// A minified line costs more to search than its links are worth.
const MAX_LINE = 2000;
// Long enough that scrolling back through a long file asks nothing again,
// short enough that a file created since then becomes a link.
const CACHE_MS = 60_000;
const MAX_CACHED = 4000;

// Shared by every tab, keyed by what the answer depends on.
const cache = new Map<string, { until: number; target: string | null }>();

function remember(key: string, target: string | null) {
  cache.delete(key);
  if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
  cache.set(key, { until: Date.now() + CACHE_MS, target });
}

// Node names across the grammars in use: String, TemplateString, LineComment,
// comment; HTML's AttributeValue; YAML's Literal, its plain unquoted string.
const TEXT_NODE = /comment|string|^AttributeValue$|^(Block|Quoted)?Literal/i;

function inText(state: EditorState, pos: number): boolean {
  const lang = state.facet(language);
  // Plain text and markdown are prose all the way through.
  if (!lang || lang.name === 'markdown') return true;
  for (let n: ReturnType<ReturnType<typeof syntaxTree>['resolveInner']> | null = syntaxTree(state).resolveInner(pos, 1); n; n = n.parent) {
    if (TEXT_NODE.test(n.name)) return true;
  }
  return false;
}

const URL_RE = /\bhttps?:\/\/[^\s"'`<>\\]+/gi;

// The address without what the sentence put after it: a full stop, or a
// closing bracket the address never opened.
function trimUrl(url: string): string {
  for (;;) {
    const last = url.at(-1)!;
    const unopened = (last === ')' && !url.includes('(')) || (last === ']' && !url.includes('['));
    if (!/[.,;:!?*]/.test(last) && !unopened) return url;
    url = url.slice(0, -1);
  }
}

function hitsIn(view: EditorView): Hit[] {
  const { state } = view;
  const out: Hit[] = [];
  let seen = -1;
  for (const { from, to } of view.visibleRanges) {
    for (let pos = from; pos <= to;) {
      const line = state.doc.lineAt(pos);
      pos = line.to + 1;
      // Two visible ranges share a line when part of it is folded.
      if (line.from <= seen || line.length > MAX_LINE) continue;
      seen = line.from;
      for (const m of line.text.matchAll(URL_RE)) {
        const url = trimUrl(m[0]);
        const at = line.from + m.index!;
        if (inText(state, at)) out.push({ from: at, to: at + url.length, url });
      }
      for (const p of findPaths(line.text)) {
        const at = line.from + p.start;
        if (!inText(state, at)) continue;
        // `:10-11` is a range here only: no compiler prints it, so the shared
        // parser stops at the first number.
        const range = p.line && !p.col ? /^-(\d+)(?!\w)/.exec(line.text.slice(p.end)) : null;
        out.push({
          from: at, to: line.from + p.end + (range?.[0].length ?? 0),
          path: p.path, line: p.line, endLine: range ? Number(range[1]) : undefined,
        });
      }
    }
  }
  return out;
}

const redraw = StateEffect.define<null>();
const hint = `${MOD_NAME}+click to open, Shift+click for a new window`;

export function pathLinks(source: Source): Extension {
  const plugin = ViewPlugin.fromClass(class {
    decorations: DecorationSet = Decoration.none;
    timer: ReturnType<typeof setTimeout> | undefined;
    asking = false;
    dead = false;

    constructor(readonly view: EditorView) { this.schedule(); }

    update(u: ViewUpdate) {
      if (u.docChanged) this.decorations = this.decorations.map(u.changes);
      if (u.docChanged || u.viewportChanged || u.focusChanged || syntaxTree(u.startState) !== syntaxTree(u.state)) this.schedule();
    }

    destroy() { this.dead = true; clearTimeout(this.timer); }

    schedule() {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.scan(), SETTLE_MS);
    }

    scan() {
      if (this.dead) return;
      const file = source.file();
      const ws = source.workspace();
      // Every file in a folder resolves the same way, so they share answers.
      const scope = `${ws}\n${file && file.slice(0, file.lastIndexOf('/') + 1)}\n${file ? 1 : 0}\n`;
      const now = Date.now();
      const ask = new Set<string>();
      const marks: Range<Decoration>[] = [];
      for (const h of hitsIn(this.view)) {
        let target = h.url ?? null;
        if (h.path) {
          const known = cache.get(scope + h.path);
          if (!known || known.until < now) ask.add(h.path);
          // An expired answer stays on screen until the new one replaces it.
          target = known?.target ?? null;
        }
        if (target) marks.push(Decoration.mark({ class: 'cm-pathLink', attributes: { title: hint }, hit: h, target }).range(h.from, h.to));
      }
      this.decorations = Decoration.set(marks, true);
      this.view.dispatch({ effects: redraw.of(null) });
      if (ask.size && !this.asking) void this.ask(scope, file, ws, [...ask].slice(0, BATCH));
    }

    async ask(scope: string, from: string, ws: string, paths: string[]) {
      this.asking = true;
      let found: Record<string, string> = {};
      try {
        const r = await fetch('/api/resolve-paths', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ from, ws, paths }),
        });
        if (r.ok) found = (await r.json()).found ?? {};
      } catch { /* server away: remembered as missing, asked again later */ }
      for (const p of paths) remember(scope + p, found[p] ?? null);
      this.asking = false;
      // Draws the answers, and asks for what did not fit or scrolled in since.
      this.scan();
    }

    open(event: MouseEvent): boolean {
      const how = linkGesture(event);
      const menu = isMenuPress(event);
      if (!how && !menu) return false;
      // With text selected, Shift-click is the editor's own: it extends it.
      if (how === 'window' && !this.view.state.selection.main.empty) return false;
      // Asked of the element, not only the position: a click in the blank
      // space after a line maps to its last character.
      if (!(event.target as Element | null)?.closest?.('.cm-pathLink')) return false;
      const pos = this.view.posAtCoords({ x: event.clientX, y: event.clientY });
      if (pos == null) return false;
      let spec: { hit: Hit; target: string } | null = null;
      this.decorations.between(pos, pos, (_from, _to, d) => { spec = d.spec; return false; });
      if (!spec) return false;
      const { hit, target } = spec as { hit: Hit; target: string };
      const page = () => hit.url ?? ideFileUrl(source.workspace(), target, hit);
      if (menu) { offerLinkMenu(page()); return true; }
      event.preventDefault();
      if (hit.url || how === 'window') openExternal(page(), how!);
      else window.dispatchEvent(new CustomEvent('gmd:open-request', { detail: { kind: 'file', path: target, line: hit.line, endLine: hit.endLine } }));
      return true;
    }
  }, {
    decorations: (p) => p.decorations,
    eventHandlers: { mousedown(event) { return this.open(event); } },
  });
  return [plugin, EditorView.baseTheme({
    '.cm-pathLink': { textDecoration: 'underline', textDecorationThickness: '1px', textUnderlineOffset: '3px' },
    '.cm-pathLink:hover': { textDecorationThickness: '2px' },
  })];
}
