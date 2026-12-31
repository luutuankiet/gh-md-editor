<script lang="ts">
  // VS Code-style search editor: every result of a workspace search laid out
  // as one document. A CodeMirror view rather than a Svelte list so Ctrl+F,
  // find and replace, multiple cursors, copy, folding and the overview ruler
  // come for free.
  //
  // The text of a result or context line can be edited; Save (Ctrl/Cmd+S)
  // writes the edited lines back into their files. Headers and line numbers
  // are fixed. Enter inside a result line adds a continuation row under it
  // (marked '+'); the result line and its rows are written back as one file
  // line holding line breaks, so the file grows by those lines.
  //
  // The tab holds only the query. Results are re-derived on every mount (a
  // reload, a tab switch back) from /api/search, never cached.
  import { onDestroy, onMount, untrack } from 'svelte';
  import { EditorView, Decoration, WidgetType, keymap, drawSelection, type DecorationSet } from '@codemirror/view';
  import { Annotation, ChangeSet, EditorSelection, EditorState, Transaction, type SelectionRange, StateEffect, StateField, type ChangeSpec, type Range } from '@codemirror/state';
  import { codeFolding, foldGutter, foldKeymap, foldService, foldAll, foldedRanges, unfoldAll } from '@codemirror/language';
  import { highlightTree } from '@lezer/highlight';
  import type { LanguageSupport } from '@codemirror/language';
  import { searchKeymap } from '@codemirror/search';
  import { wordOccurrences } from '../../lib/editor-prefs';
  import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
  import { monokaiCodeBundle, monokaiCodeHighlight } from '../../lib/monokai-dimmed';
  import { describeFor } from '../../lib/lang-detect';
  import { fileIconUrl } from '../../lib/file-icons';
  import { overviewRuler, RULER_COLORS, type RulerMark } from '../../lib/cm-overview-ruler';
  import { readScrollAnchor, applyScrollAnchor } from '../../lib/cm-scroll-anchor';
  import { tabViewOf, patchTabView } from '../../lib/tab-view-state.svelte';
  import { DEFAULT_CONTEXT, IGNORED_HELP, searchParams, streamSearch, type SearchDone, type SearchOpts } from '../../lib/search-stream';
  import { tabDirty, syncTabFromDisk } from '../../lib/lsp/doc-share';
  import { toClipboard } from '../../lib/clipboard';
  import { isMenuPress } from '../../lib/link-gestures';
  import { info } from '../../lib/toasts.svelte';
  import { lineLink, serverRoot, absPath, contextOf, selectedLineSpan } from '../../lib/copy-link';
  import { pickLines, linesBody, type FilePick } from '../../lib/search-copy';
  import EditorMenu from './EditorMenu.svelte';

  let {
    search,
    folder = '',
    viewKey,
    autofocus = false,
    onFocused,
    onChange,
    onOpen,
    onDirty,
  }: {
    search: SearchOpts;
    folder?: string;
    viewKey: string;
    autofocus?: boolean;
    onFocused?: () => void;
    onChange: (next: SearchOpts) => void;
    onOpen: (path: string, line: number, col?: [number, number]) => void;
    onDirty?: (dirty: boolean) => void;
  } = $props();

  // Header fields are a local draft; Enter (or a toggle) commits them to the
  // tab, which is what the session snapshot persists.
  // svelte-ignore state_referenced_locally
  let draft = $state<SearchOpts>({ ...search });
  let qInput: HTMLInputElement | null = $state(null);
  let running = $state(false);
  let error = $state<string | null>(null);
  let summary = $state('');
  // Final record of the last run, for the caps and time-limit messages.
  let done = $state<SearchDone | null>(null);
  const MAX_LIMIT = 20000;
  const nextLimit = $derived((done?.limit ?? 2000) < 10000 ? 10000 : MAX_LIMIT);

  let host: HTMLDivElement;
  let view: EditorView | null = null;
  let ctrl: AbortController | null = null;
  let gen = 0;

  // Doc line (1-based) -> what it points at. Header and blank lines map to null.
  // pre and orig are set on lines that can be edited: the length of the
  // line-number prefix, and the file line's text as the search saw it. A
  // line shown cut down (a window into a long line) has neither.
  // cont: a row added by Enter under an editable line; it points at that
  // line's own entry and is written back as part of it.
  // head: a file header. part: set on a line not shown exactly as the file has
  // it; the piece the search sent, and where in the line it starts.
  type LineRef = { path: string; line: number; col?: [number, number]; pre?: number; orig?: string; cont?: LineRef; head?: boolean; part?: { text: string; off: number } };
  let lineMap: Array<LineRef | null> = [];
  // Doc line of the editable line that doc line n belongs to (n itself unless n is a continuation row).
  const headLine = (n: number) => { while (n > 1 && lineMap[n]?.cont) n--; return n; };
  // An editable line's text as it would be written: its own text plus its continuation rows.
  function entryText(doc: EditorState['doc'], n: number): string {
    const m = lineMap[n]!;
    let t = doc.line(n).text.slice(m.pre);
    for (let k = n + 1; k <= doc.lines && lineMap[k]?.cont === m; k++) t += '\n' + doc.line(k).text;
    return t;
  }
  // The doc line of every editable line in `refs`, in document order.
  function linesOf(refs: Set<LineRef>): Array<[number, LineRef]> {
    const out: Array<[number, LineRef]> = [];
    if (refs.size) lineMap.forEach((m, n) => { if (m && refs.has(m)) out.push([n, m]); });
    return out;
  }
  // Marks the document's own writes (the results streaming in), which the
  // edit filter lets through.
  const own = Annotation.define<boolean>();
  // Result paths come back relative to the server root; a workspace opened on
  // a subfolder shows them relative to that subfolder instead, as VS Code does.
  const shown = (p: string) => (folder && p.startsWith(folder + '/') ? p.slice(folder.length + 1) : p);
  // Doc line of each file header, in order, for the sticky header.
  let fileHeads: Array<{ ln: number; path: string; text: string }> = [];
  // Doc line of a header -> its index in fileHeads, for folding.
  const headIndex = new Map<number, number>();
  let sticky = $state<{ ln: number; path: string; text: string } | null>(null);
  let stickyNow: { ln: number; path: string; text: string } | null = null;
  // The header of the file whose lines sit at the top of the view stays pinned
  // there, so long context still says which file it belongs to. Hidden while
  // the real header line is itself the top line.
  function updateSticky() {
    if (!view) return;
    const top = view.lineBlockAtHeight(view.scrollDOM.scrollTop).from;
    const ln = view.state.doc.lineAt(Math.min(top, view.state.doc.length)).number;
    let lo = 0, hi = fileHeads.length - 1, at = -1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (fileHeads[m].ln <= ln) { at = m; lo = m + 1; } else hi = m - 1; }
    const h = at >= 0 && fileHeads[at].ln < ln ? fileHeads[at] : null;
    // Compared against a plain copy, never the state: this runs inside run()'s
    // dispatches, and reading the state there would make the search effect
    // depend on it and search again on every scroll.
    if (h !== stickyNow) sticky = stickyNow = h;
  }
  function jumpToSticky() {
    if (!view || !sticky) return;
    const from = view.state.doc.line(sticky.ln).from;
    view.dispatch({ effects: EditorView.scrollIntoView(from, { y: 'start' }) });
  }

  const addDecos = StateEffect.define<Range<Decoration>[]>();
  const clearDecos = StateEffect.define<null>();
  const decoField = StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(set, tr) {
      set = set.map(tr.changes);
      for (const e of tr.effects) {
        if (e.is(clearDecos)) set = Decoration.none;
        else if (e.is(addDecos)) set = set.update({ add: e.value, sort: true });
      }
      return set;
    },
    provide: (f) => EditorView.decorations.from(f),
  });

  // Edits are kept to the text of editable lines and their continuation
  // rows. Anything else in a user change (a line number, a header, a break
  // between two results) is dropped, so a Replace All over the whole
  // document touches only result text. A line break inside one result is
  // kept: it adds a continuation row.
  const editFilter = EditorState.transactionFilter.of((tr) => {
    if (!tr.docChanged || tr.annotation(own)) return tr;
    const doc = tr.startState.doc;
    const kept: ChangeSpec[] = [];
    let dropped = false;
    tr.changes.iterChanges((fromA, toA, _fb, _tb, ins) => {
      const ln = doc.lineAt(fromA);
      const h = headLine(ln.number);
      const m = lineMap[h];
      const ok = !!m && m.pre != null && m.orig != null && (h !== ln.number || fromA >= ln.from + m.pre) && headLine(doc.lineAt(toA).number) === h;
      if (!ok) { dropped = true; return; }
      kept.push({ from: fromA, to: toA, insert: ins });
    });
    if (!dropped) return tr;
    if (!kept.length) return [];
    const changes = ChangeSet.of(kept, doc.length);
    return { changes, selection: tr.startState.selection.map(changes, 1), userEvent: tr.annotation(Transaction.userEvent), scrollIntoView: tr.scrollIntoView };
  });

  // Doc lines whose text differs from the file. Recomputed for the lines a
  // change touched; `recheck` asks for every line after a save.
  const recheck = StateEffect.define<null>();
  // Holds the editable lines (their LineRef, which a doc line number is not:
  // continuation rows move every line under them) whose text differs from
  // the file.
  const isDirty = (doc: EditorState['doc'], n: number) => {
    const m = lineMap[n];
    return !!m && m.orig != null && m.pre != null && entryText(doc, n) !== m.orig;
  };
  // Keeps lineMap and the file header lines in step with rows added or
  // removed by a user change. The edit filter has already confined every
  // change to one editable line and its rows, so the rows a change adds or
  // removes are always that line's own continuation rows.
  function spliceRows(tr: Transaction) {
    const doc = tr.startState.doc;
    const list: Array<[number, number]> = [];
    tr.changes.iterChanges((fromA, toA, _fb, _tb, ins) => {
      const s = doc.lineAt(fromA).number;
      const delta = ins.lines - 1 - (doc.lineAt(toA).number - s);
      if (delta) list.push([s, delta]);
    });
    if (!list.length) return;
    // Bottom up, so each change's old line numbers still hold.
    for (const [s, delta] of list.reverse()) {
      const at = lineMap[s];
      const head = at?.cont ?? at;
      if (!head) continue;
      if (delta > 0) lineMap.splice(s + 1, 0, ...Array.from({ length: delta }, () => ({ path: head.path, line: head.line, cont: head })));
      else lineMap.splice(s + 1, -delta);
      for (const f of fileHeads) if (f.ln > s) f.ln += delta;
    }
    headIndex.clear();
    fileHeads.forEach((f, i) => headIndex.set(f.ln, i));
  }
  const dirtyDeco = Decoration.line({ class: 'cm-se-dirty' });
  class ContWidget extends WidgetType {
    w: number;
    constructor(w: number) { super(); this.w = w; }
    eq(o: ContWidget) { return o.w === this.w; }
    toDOM() {
      const s = document.createElement('span');
      s.className = 'cm-se-lno';
      s.textContent = '+'.padStart(this.w - 2) + '  ';
      return s;
    }
  }
  const dirtyField = StateField.define<Set<LineRef>>({
    create: () => new Set(),
    update(set, tr) {
      if (tr.effects.some((e) => e.is(clearDecos))) return new Set();
      if (tr.effects.some((e) => e.is(recheck))) {
        const next = new Set<LineRef>();
        for (const [n, m] of linesOf(set)) if (isDirty(tr.state.doc, n)) next.add(m);
        return next;
      }
      if (!tr.docChanged || tr.annotation(own)) return set;
      spliceRows(tr);
      const next = new Set(set);
      tr.changes.iterChangedRanges((_fa, _ta, fromB, toB) => {
        const doc = tr.state.doc;
        for (let n = doc.lineAt(fromB).number, end = doc.lineAt(toB).number; n <= end; n++) {
          const h = headLine(n);
          const m = lineMap[h];
          if (!m || m.pre == null || m.orig == null) continue;
          if (isDirty(doc, h)) next.add(m); else next.delete(m);
        }
      });
      return next;
    },
  });
  const dirtyDecos = EditorView.decorations.compute([dirtyField], (state) => {
    const set = state.field(dirtyField);
    const out: Range<Decoration>[] = [];
    lineMap.forEach((m, n) => {
      if (!m || n > state.doc.lines) return;
      const head = m.cont ?? m;
      const from = state.doc.line(n).from;
      if (set.has(head)) out.push(dirtyDeco.range(from));
      if (m.cont) out.push(Decoration.widget({ widget: new ContWidget(m.cont.pre ?? 0), side: -1 }).range(from));
    });
    return Decoration.set(out, true);
  });

  // Each file's results fold under its header line, as in VS Code.
  const foldFiles = foldService.of((state, from, to) => {
    const ln = state.doc.lineAt(from).number;
    const i = headIndex.get(ln);
    if (i == null) return null;
    const next = fileHeads[i + 1];
    const last = next ? next.ln - 2 : state.doc.lines;
    if (last <= ln) return null;
    return { from: to, to: state.doc.line(last).to };
  });

  const matchDeco = Decoration.mark({ class: 'cm-se-match' });
  const lnoDeco = Decoration.mark({ class: 'cm-se-lno' });
  const metaDeco = Decoration.line({ class: 'cm-se-meta' });
  const fileLineDeco = Decoration.line({ class: 'cm-se-file' });

  class IconWidget extends WidgetType {
    path: string;
    constructor(path: string) { super(); this.path = path; }
    eq(o: IconWidget) { return o.path === this.path; }
    toDOM() {
      const img = document.createElement('img');
      img.className = 'cm-se-icon';
      img.src = fileIconUrl(this.path.slice(this.path.lastIndexOf('/') + 1));
      img.alt = '';
      return img;
    }
  }

  // Ruler ticks for every match, read back out of the decoration field.
  const matchTicks = (state: EditorState): RulerMark[] => {
    const out: RulerMark[] = [];
    const set = state.field(decoField, false);
    if (!set) return out;
    set.between(0, state.doc.length, (from, to, d) => {
      if (d.spec.class === 'cm-se-match') out.push({ from, to, lane: 'center', color: RULER_COLORS.match });
    });
    return out;
  };

  // F4 / Shift+F4 select the next / previous match inside this editor and
  // leave the file closed, as VS Code's search editor does; Enter, F12 or a
  // double-click then opens it. Opening on every step put the file in front
  // of this tab, so the following F4 never reached it.
  function step(v: EditorView, dir: 1 | -1): boolean {
    const set = v.state.field(decoField, false);
    if (!set) return true;
    const ranges: [number, number][] = [];
    set.between(0, v.state.doc.length, (from, to, d) => { if (d.spec.class === 'cm-se-match') ranges.push([from, to]); });
    if (!ranges.length) return true;
    ranges.sort((a, b) => a[0] - b[0]);
    const sel = v.state.selection.main;
    const pick = dir > 0
      ? ranges.find(([from]) => from > sel.from) ?? ranges[0]
      : [...ranges].reverse().find(([from]) => from < sel.from) ?? ranges[ranges.length - 1];
    v.dispatch({ selection: { anchor: pick[0], head: pick[1] }, effects: EditorView.scrollIntoView(pick[0], { y: 'center' }) });
    return true;
  }

  // Every search match's range, in document order.
  function matchRanges(state: EditorState): Array<[number, number]> {
    const out: Array<[number, number]> = [];
    state.field(decoField, false)?.between(0, state.doc.length, (from, to, d) => { if (d.spec.class === 'cm-se-match') out.push([from, to]); });
    return out.sort((a, b) => a[0] - b[0]);
  }

  // Doc range [from, to] of the editable text doc line n belongs to, or null.
  function editableSpan(state: EditorState, n: number): [number, number] | null {
    const h = headLine(n);
    const m = lineMap[h];
    if (!m || m.pre == null || m.orig == null) return null;
    let last = h;
    while (last < state.doc.lines && lineMap[last + 1]?.cont === m) last++;
    return [state.doc.line(h).from + m.pre, state.doc.line(last).to];
  }

  // Ctrl/Cmd+Shift+L. With no selection, or with a search match selected, it
  // selects every search match, as VS Code's search editor does. Any other
  // selected text selects each occurrence of that text inside result text,
  // so every cursor it makes can edit.
  function selectAllMatches(v: EditorView): boolean {
    const st = v.state;
    const sel = st.selection.main;
    const hits = matchRanges(st);
    let ranges: Array<[number, number]>;
    if (sel.empty || hits.some(([a, b]) => a === sel.from && b === sel.to)) ranges = hits;
    else {
      const needle = st.sliceDoc(sel.from, sel.to);
      ranges = [];
      for (let n = 1; n <= st.doc.lines; n++) {
        const span = editableSpan(st, n);
        if (!span || headLine(n) !== n) continue;
        const text = st.sliceDoc(span[0], span[1]);
        for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + needle.length)) ranges.push([span[0] + i, span[0] + i + needle.length]);
      }
    }
    if (!ranges.length) return true;
    // The main selection stays where it was when it is one of them.
    const main = Math.max(0, ranges.findIndex(([a, b]) => a === sel.from && b === sel.to));
    v.dispatch({ selection: EditorSelection.create(ranges.map(([a, b]) => EditorSelection.range(a, b)), main), scrollIntoView: true, userEvent: 'select' });
    return true;
  }

  // Enter: a line break at each cursor inside result text, carrying over the
  // leading whitespace of the code line it breaks. Other cursors stay put.
  function newlineInResults(v: EditorView): boolean {
    const st = v.state;
    const inside = (r: SelectionRange) => {
      const span = editableSpan(st, st.doc.lineAt(r.from).number);
      return !!span && r.from >= span[0] && r.to <= span[1];
    };
    if (!st.selection.ranges.some(inside)) return true;
    v.dispatch(st.changeByRange((r) => {
      if (!inside(r)) return { range: r };
      const ln = st.doc.lineAt(r.from);
      const m = lineMap[ln.number];
      const start = ln.from + (m && !m.cont ? m.pre ?? 0 : 0);
      const indent = /^[ \t]*/.exec(st.sliceDoc(start, r.from))![0];
      const insert = '\n' + indent;
      return { changes: { from: r.from, to: r.to, insert }, range: EditorSelection.cursor(r.from + insert.length) };
    }), { scrollIntoView: true, userEvent: 'input' });
    return true;
  }

  function toggleContext() {
    commit({ context: (draft.context ?? DEFAULT_CONTEXT) ? 0 : DEFAULT_CONTEXT });
  }

  function openAt(pos: number): boolean {
    if (!view) return false;
    const ln = view.state.doc.lineAt(pos).number;
    const hit = lineMap[ln];
    if (!hit) return false;
    onOpen(hit.path, hit.line, hit.col);
    return true;
  }

  // Right-click menu. The lines it copies are settled when it opens, so
  // results still streaming in cannot change them under the pointer.
  type CopyFile = { path: string; lines: Array<{ line: number; text: string; part?: LineRef['part'] }> };
  let ctxMenu = $state.raw<{ x: number; y: number; files: CopyFile[] } | null>(null);

  function selectedFiles(v: EditorView): CopyFile[] {
    const { doc, selection } = v.state;
    const folded = new Set<number>();
    foldedRanges(v.state).between(0, doc.length, (from) => { folded.add(doc.lineAt(from).number); });
    const spans = selection.ranges.map((r) => selectedLineSpan(doc, [r])).filter((s) => s !== null);
    // Nothing selected: the line each cursor is on, as Copy does.
    if (!spans.length) for (const r of selection.ranges) { const n = doc.lineAt(r.head).number; spans.push([n, n]); }
    return pickLines(lineMap, spans, (n) => folded.has(n)).map(({ path, rows }: FilePick) => ({
      path,
      lines: rows.map((n) => {
        const m = lineMap[n]!;
        return m.part ? { line: m.line, text: '', part: m.part } : { line: m.line, text: entryText(doc, n) };
      }),
    }));
  }

  // Whether a click at pos lands in the selection. The start of the line after
  // a whole-line drag does not count: that line is not highlighted.
  const inSelection = (v: EditorView, pos: number) => v.state.selection.ranges.some((r) =>
    !r.empty && pos >= r.from && (pos < r.to || (pos === r.to && v.state.doc.lineAt(pos).from !== pos)));

  function openMenu(e: MouseEvent, v: EditorView, pos: number) {
    e.preventDefault();
    if (!inSelection(v, pos)) v.dispatch({ selection: EditorSelection.cursor(pos) });
    ctxMenu = { x: e.clientX, y: e.clientY, files: selectedFiles(v) };
  }

  // Listens on the whole editor, not through CodeMirror, which passes over
  // events on the widgets inside the text (file icons, '+' marks, a fold's
  // dots), in the gutter and on the ruler. The find panel keeps the browser's
  // menu, and the pinned header has its own handler.
  function menuEvents(el: HTMLElement) {
    const target = (e: MouseEvent) => ((e.target as Element).closest('.cm-panels, .se-sticky') ? null : view);
    const posOf = (e: MouseEvent, v: EditorView) => v.posAtCoords({ x: e.clientX, y: e.clientY }, false);
    const press = (e: MouseEvent) => {
      const v = target(e);
      // The browser would move its own caret here, which drops every
      // selection but one before the menu can read them.
      if (v && isMenuPress(e) && inSelection(v, posOf(e, v))) { e.preventDefault(); e.stopPropagation(); }
    };
    const menu = (e: MouseEvent) => { const v = target(e); if (v) openMenu(e, v, posOf(e, v)); };
    el.addEventListener('mousedown', press, true);
    el.addEventListener('contextmenu', menu);
    return { destroy() { el.removeEventListener('mousedown', press, true); el.removeEventListener('contextmenu', menu); } };
  }

  // The search cuts a long line down to a piece. Reads those lines whole from
  // the file; throws when a line no longer holds the piece shown, so neither a
  // cut line nor a different one is ever copied unannounced.
  async function fillCutLines(f: CopyFile): Promise<CopyFile> {
    if (!f.lines.some((l) => l.part)) return f;
    const res = await fetch(`/api/file/stream?path=${encodeURIComponent(f.path)}`);
    if (!res.ok) throw new Error(`${shown(f.path)} could not be read`);
    const disk = (await res.text()).split('\n');
    return { path: f.path, lines: f.lines.map((l) => {
      if (!l.part) return l;
      const text = disk[l.line - 1]?.replace(/\r$/, '');
      if (!text?.startsWith(l.part.text, l.part.off)) throw new Error(`${shown(f.path)} line ${l.line} changed since the search; search again`);
      return { line: l.line, text };
    }) };
  }

  async function copySelection(kind: 'text' | 'link' | 'context') {
    const files = ctxMenu?.files ?? [];
    ctxMenu = null;
    if (!view) return;
    view.focus();
    const say = (msg: string) => info(msg, { key: 'editor-copy', timeout: 3000 });
    const put = async (text: string, msg?: string) => {
      if (!(await toClipboard(text))) say('The browser did not allow the copy.');
      else if (msg) say(msg);
    };
    if (kind === 'text') {
      // What Ctrl/Cmd+C copies: the selections, or the cursors' whole lines.
      const st = view.state;
      const picked = st.selection.ranges.filter((r) => !r.empty).map((r) => st.sliceDoc(r.from, r.to));
      const rows = new Set(st.selection.ranges.map((r) => st.doc.lineAt(r.from).number));
      await put((picked.length ? picked : [...rows].map((n) => st.doc.line(n).text)).join(st.lineBreak));
      return;
    }
    const count = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;
    const urlOf = (f: CopyFile) => lineLink(folder, f.path, [f.lines[0].line, f.lines[f.lines.length - 1].line]);
    if (kind === 'link') {
      await put(files.map(urlOf).join('\n'), files.length === 1 ? 'Copied link to 1 file.' : `Copied links to ${files.length} files.`);
      return;
    }
    try {
      const root = await serverRoot();
      const whole = await Promise.all(files.map(fillCutLines));
      const blocks = whole.map((f) => {
        const { lines, body } = linesBody(f.lines);
        return { src: absPath(root, f.path), body, attrs: { lines, url: urlOf(f) } };
      });
      const total = whole.reduce((sum, f) => sum + f.lines.reduce((n, l) => n + l.text.split('\n').length, 0), 0);
      await put(contextOf(blocks), `Copied ${count(total, 'line')} from ${count(files.length, 'file')} as context.`);
    } catch (e) {
      say(`Nothing copied: ${(e as Error).message}.`);
    }
  }

  // Edited lines, and the save that writes them into their files.
  let dirtyCount = $state(0);
  let saving = $state(false);
  let saveNote = $state<string | null>(null);

  // Splits text into lines and the breaks between them, so a line can be
  // swapped without touching any line ending. Same split as the server's.
  const splitKeep = (t: string) => t.split(/(\r\n|\n|\r)/);

  // A file that changed since the search, and the choice to overwrite it.
  // drift: lines whose disk text is no longer what the search showed, with
  // that text now. dirtyTab: an open tab holds unsaved edits of this file.
  type Conflict = { path: string; dirtyTab: boolean; drift: Array<{ line: number; now: string }> };
  let ask = $state<{ conflicts: Conflict[]; resolve: (overwrite: boolean) => void } | null>(null);
  let askCancel = $state<HTMLButtonElement | null>(null);
  $effect(() => { if (askCancel) askCancel.focus(); });

  type Wire = { path: string; lines: Array<{ line: number; from: string; to: string }> };
  type WireResult = { path: string; error?: string; skippedLines?: Array<{ line: number; reason: string; now?: string }> };
  async function postEdits(files: Wire[], flags: { dryRun?: boolean; force?: boolean }): Promise<WireResult[]> {
    const res = await fetch('/api/edit-lines', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ files, ...flags }) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
    return body.files ?? [];
  }
  const DRIFT = 'the line changed on disk since the search';

  // Writes every edited line into its file, on disk, through the server, which
  // writes a line only while it still reads as the search showed it. First a
  // dry run: a line changed on disk since the search, or a file open in a tab
  // with unsaved edits, opens a dialog naming them, and nothing is written
  // until the user picks Overwrite; Cancel writes nothing. Either way the edits
  // stay here. After the write each open tab of a written file reads it again:
  // a clean tab shows the new text, a dirty tab keeps its own unsaved edits on
  // top of it. A line that still cannot be written is reported, never dropped.
  async function saveEdits(): Promise<boolean> {
    if (!view || saving || ask) return true;
    const v = view;
    const set = v.state.field(dirtyField);
    if (!set.size && !waiting.length) return true;
    // n: the doc line showing the edit; absent for an edit held off screen.
    type Edit = { n?: number; line: number; from: string; to: string; held?: Held };
    const byPath = new Map<string, Edit[]>();
    const add = (path: string, e: Edit) => { const list = byPath.get(path) ?? []; list.push(e); byPath.set(path, list); };
    const shownKeys = new Set<string>();
    for (const [n, m] of linesOf(set)) {
      if (m.pre == null || m.orig == null) continue;
      shownKeys.add(heldKey(m));
      add(m.path, { n, line: m.line, from: m.orig, to: entryText(v.state.doc, n) });
    }
    for (const h of waiting) if (!shownKeys.has(heldKey(h))) add(h.path, { line: h.line, from: h.orig, to: h.to, held: h });
    saving = true;
    saveNote = null;
    let written = 0;
    const writtenFiles = new Set<string>();
    const keptTabs = new Set<string>();
    const skips: Array<{ path: string; line: number; why: string }> = [];
    // Lines now in the file: their shown text becomes the new original, so
    // they stop reading as edited.
    const landedHeld = new Set<Held>();
    // Per file: [file line, lines it grew by] for each written line that now
    // holds line breaks; every later line of that file moved down.
    const grew = new Map<string, Array<[number, number]>>();
    const landed = (path: string, l: Edit) => {
      const extra = l.to.split('\n').length - 1;
      if (extra) { const g = grew.get(path) ?? []; g.push([l.line, extra]); grew.set(path, g); }
      if (l.held) { landedHeld.add(l.held); return; }
      const m = l.n == null ? null : lineMap[l.n];
      if (m) m.orig = l.to;
    };
    const s = (n: number) => (n === 1 ? '' : 's');
    const files: Wire[] = [...byPath].map(([path, lines]) => ({ path, lines: lines.map(({ line, from, to }) => ({ line, from, to })) }));
    let cancelled: Conflict[] | null = null;
    try {
      const check = await postEdits(files, { dryRun: true });
      const conflicts: Conflict[] = [];
      for (const path of byPath.keys()) {
        const r = check.find((x) => x.path === path);
        const drift = (r?.skippedLines ?? []).filter((k) => k.reason === DRIFT).map((k) => ({ line: k.line, now: k.now ?? '' }));
        const dirtyTab = tabDirty(path);
        if (drift.length || dirtyTab) conflicts.push({ path, dirtyTab, drift });
      }
      let force = false;
      if (conflicts.length) {
        force = await new Promise<boolean>((resolve) => { ask = { conflicts, resolve }; });
        ask = null;
        if (!force) cancelled = conflicts;
      }
      if (!cancelled) {
        const dirtyBefore = new Set([...byPath.keys()].filter((p) => tabDirty(p)));
        for (const r of await postEdits(files, { force })) {
          const lines = byPath.get(r.path) ?? [];
          const bad = new Map<number, string>((r.skippedLines ?? []).map((k) => [k.line, k.reason]));
          const ok: Edit[] = [];
          for (const l of lines) {
            const why = r.error ?? bad.get(l.line);
            if (why) skips.push({ path: r.path, line: l.line, why });
            else { landed(r.path, l); ok.push(l); written++; writtenFiles.add(r.path); }
          }
          if (!ok.length) continue;
          // A dirty tab gets each written line in its buffer where that line
          // still reads as the search showed it; a line the tab changed itself
          // keeps the tab's text, unsaved. Same split as the server's.
          const apply = (buf: string) => {
            const parts = splitKeep(buf);
            for (const l of ok) {
              const idx = (l.line - 1) * 2;
              if (parts[idx] === l.from) parts[idx] = l.to.split('\n').join(parts[idx + 1] || parts[idx - 1] || '\n');
            }
            return parts.join('');
          };
          if (await syncTabFromDisk(r.path, apply) && dirtyBefore.has(r.path)) keptTabs.add(r.path);
        }
      }
    } catch (e) {
      skips.push({ path: '', line: 0, why: String((e as Error)?.message ?? e) });
    } finally {
      saving = false;
      ask = null;
    }
    const parts: string[] = [];
    if (cancelled) {
      const n = dirtyCount + waiting.length;
      parts.push(`Nothing written: ${cancelled.length} file${s(cancelled.length)} changed since the search (${cancelled.slice(0, 3).map((c) => shown(c.path)).join(', ')}${cancelled.length > 3 ? ', ...' : ''}). Your ${n} edited line${s(n)} are kept; Apply again to overwrite, or Discard to search again`);
    } else {
      parts.push(`Wrote ${written} line${s(written)} in ${writtenFiles.size} file${s(writtenFiles.size)}`);
      if (keptTabs.size) parts.push(`${keptTabs.size} open tab${s(keptTabs.size)} kept ${keptTabs.size === 1 ? 'its' : 'their'} own unsaved edits`);
    }
    if (skips.length) {
      const why = skips.slice(0, 3).map((k) => (k.path ? `${shown(k.path)}:${k.line} ${k.why}` : k.why)).join('; ');
      parts.push(`${skips.length} skipped (${why}${skips.length > 3 ? '; ...' : ''}); skipped lines stay marked`);
    }
    const note = parts.join('. ') + '.';
    if (landedHeld.size) waiting = waiting.filter((h) => !landedHeld.has(h));
    // Lines under a written line that grew now sit lower in the file; move
    // what this editor points at with them, so a later write lands right.
    if (grew.size) {
      const shift = (e: { path: string; line: number }) => {
        for (const [at, k] of grew.get(e.path) ?? []) if (e.line > at) e.line += k;
      };
      const seen = new Set<LineRef>();
      for (const m of lineMap) { const h = m?.cont ?? m; if (h && !seen.has(h)) { seen.add(h); shift(h); } }
      for (const m of lineMap) if (m?.cont) m.line = m.cont.line;
      waiting.forEach(shift);
    }
    if (view !== v) return true;
    v.dispatch({ effects: recheck.of(null) });
    // Nothing left unsaved: search again so the results show the files as
    // they now are. A skipped or cancelled edit keeps the results as they
    // are, so the edit is not lost; Discard searches again.
    if (!v.state.field(dirtyField).size && !waiting.length && written) run();
    saveNote = note;
    if (written) window.dispatchEvent(new CustomEvent('gmd:git-refresh'));
    return true;
  }

  // Edited lines not in the document right now: edits made before the tab
  // was left (the editor is destroyed on every tab switch and searches again
  // on mount), and edits carried across a new search. Each search lays them
  // back onto any line that shows the same file line with the same original
  // text; the rest stay here, still counted as unsaved and still written by
  // Apply. Only Discard drops them.
  type Held = { path: string; line: number; orig: string; to: string };
  // svelte-ignore state_referenced_locally
  let waiting = $state<Held[]>(tabViewOf(viewKey)?.edits ?? []);
  const heldKey = (e: { path: string; line: number }) => `${e.path}\n${e.line}`;
  function pendingEdits(v: EditorView): Held[] {
    const out: Held[] = [];
    for (const [n, m] of linesOf(v.state.field(dirtyField))) {
      if (m.pre != null && m.orig != null) out.push({ path: m.path, line: m.line, orig: m.orig, to: entryText(v.state.doc, n) });
    }
    return out;
  }
  // Every unsaved edit, in the document or not; a line in the document wins.
  function allEdits(v: EditorView | null): Held[] {
    const byKey = new Map<string, Held>();
    for (const e of waiting) byKey.set(heldKey(e), e);
    if (v) for (const e of pendingEdits(v)) byKey.set(heldKey(e), e);
    return [...byKey.values()];
  }
  function layBackEdits(v: EditorView) {
    if (!waiting.length) return;
    const at = new Map<string, number>();
    lineMap.forEach((m, n) => { if (m && m.pre != null && m.orig != null) at.set(heldKey(m), n); });
    const changes: ChangeSpec[] = [];
    const rest: Held[] = [];
    for (const e of waiting) {
      const n = at.get(heldKey(e));
      const m = n == null ? null : lineMap[n];
      if (n == null || !m || m.orig !== e.orig) { rest.push(e); continue; }
      const ln = v.state.doc.line(n);
      changes.push({ from: ln.from + m.pre!, to: ln.to, insert: e.to });
    }
    waiting = rest;
    // Not undoable: undo would otherwise step back past the restore and
    // silently drop edits made before the search ran again.
    if (changes.length) v.dispatch({ changes, annotations: Transaction.addToHistory.of(false) });
  }
  // The tab's dirty dot: any unsaved edit, shown or held.
  let wasDirty = false;
  $effect(() => {
    const d = dirtyCount + waiting.length > 0;
    if (d !== wasDirty) { wasDirty = d; onDirty?.(d); }
  });

  // One cache per page load: a grammar loads once however many tabs ask.
  const langCache = new Map<string, Promise<LanguageSupport | null>>();
  function langFor(path: string): Promise<LanguageSupport | null> {
    const desc = describeFor(path);
    if (!desc) return Promise.resolve(null);
    let p = langCache.get(desc.name);
    if (!p) {
      p = desc.load().catch(() => null);
      langCache.set(desc.name, p);
    }
    return p;
  }

  function flagsLine(o: SearchOpts): string {
    const f = [o.matchCase && 'CaseSensitive', o.word && 'WordMatch', o.regex && 'RegExp', o.ignored && 'IgnoreExcludeSettings'].filter(Boolean);
    return f.join(' ');
  }

  function header(o: SearchOpts): string[] {
    const out = [`# Query: ${o.q}`];
    const fl = flagsLine(o);
    if (fl) out.push(`# Flags: ${fl}`);
    if (o.include.trim()) out.push(`# Including: ${o.include.trim()}`);
    if (o.exclude.trim()) out.push(`# Excluding: ${o.exclude.trim()}`);
    out.push('');
    return out;
  }

  // ctx marks a context line around a match: openable, never counted or ticked.
  // at: the first match in whole-line columns, for selecting it on open.
  // exact: text is the whole file line, unaltered, so it can be edited.
  type Hit = { line: number; text: string; cols: [number, number][]; ctx?: boolean; at?: [number, number]; exact?: boolean; part?: LineRef['part'] };
  // cut: the server stopped at its per-file cap; the file has more matches.
  type FileHits = { path: string; hits: Hit[]; cut?: number };

  // discard: drop every unsaved edit; any other search keeps them (above).
  function run(discard = false) {
    if (!view) return;
    waiting = discard ? [] : allEdits(view);
    if (discard) patchTabView(viewKey, { edits: undefined });
    ctrl?.abort();
    const my = ++gen;
    const o = { ...search };
    error = null;
    done = null;
    lineMap = [null];
    fileHeads = [];
    headIndex.clear();
    saveNote = null;
    sticky = stickyNow = null;
    const head = header(o);
    // Line after the header block holds the running count; its line number
    // never moves, so later appends can address it by number.
    const countLine = head.length + 1;
    const docText = [...head, o.q.trim() ? 'Searching...' : 'Type a query above and press Enter.'].join('\n');
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: docText }, effects: clearDecos.of(null), annotations: own.of(true) });
    for (let i = 0; i < head.length + 1; i++) lineMap.push(null);
    view.dispatch({ effects: addDecos.of(head.filter((l) => l).map((_, i) => metaDeco.range(view!.state.doc.line(i + 1).from))) });
    summary = '';
    if (!o.q.trim()) { running = false; return; }

    const c = new AbortController();
    ctrl = c;
    running = true;
    const files: FileHits[] = [];
    let emitted = 0;
    let total = 0;
    let shownFiles = 0;
    let lastFlush = 0;
    let restored = false;

    const countText = (done: boolean, truncated = false) =>
      total === 0 && done
        ? 'No results found.'
        : `${total} result${total === 1 ? '' : 's'} - ${shownFiles} file${shownFiles === 1 ? '' : 's'}${truncated ? ' (truncated)' : ''}${done ? '' : ' ...'}`;

    const appendFiles = (upto: number, done: boolean, truncated = false) => {
      if (!view || my !== gen) return;
      const v = view;
      const add: string[] = [];
      const decos: Array<{ ln: number; build: (from: number) => Range<Decoration>[] }> = [];
      let ln = v.state.doc.lines;
      const pending: Array<{ f: FileHits; lns: number[]; prefix: number[] }> = [];
      for (; emitted < upto; emitted++) {
        const f = files[emitted];
        shownFiles++;
        const headText = f.cut ? `${shown(f.path)}: (first ${f.cut} matches shown, more in the file)` : `${shown(f.path)}:`;
        add.push('', headText);
        lineMap.push(null);
        ln += 2;
        lineMap.push({ path: f.path, line: 1, head: true });
        const fileLn = ln;
        headIndex.set(fileLn, fileHeads.length);
        fileHeads.push({ ln: fileLn, path: f.path, text: headText });
        decos.push({ ln: fileLn, build: (from) => [fileLineDeco.range(from), Decoration.widget({ widget: new IconWidget(f.path), side: -1 }).range(from)] });
        const w = String(f.hits.reduce((m, h) => Math.max(m, h.line), 0)).length;
        const prefix: number[] = [];
        const lns: number[] = [];
        let prev = -1;
        for (const h of f.hits) {
          // A gap between context groups gets a blank line, like VS Code.
          if (prev >= 0 && h.line > prev + 1) { add.push(''); ln++; lineMap.push(null); }
          prev = h.line;
          const pre = `  ${String(h.line).padStart(w)}${h.ctx ? ' ' : ':'} `;
          add.push(pre + h.text);
          ln++;
          lns.push(ln);
          lineMap.push(h.exact ? { path: f.path, line: h.line, col: h.at, pre: pre.length, orig: h.text } : { path: f.path, line: h.line, col: h.at, part: h.part });
          prefix.push(pre.length);
          const cols = h.cols;
          decos.push({
            ln,
            build: (from) => [
              lnoDeco.range(from, from + pre.length - 1),
              ...cols.filter(([s, e]) => e > s && e <= h.text.length).map(([s, e]) => matchDeco.range(from + pre.length + s, from + pre.length + e)),
            ],
          });
        }
        pending.push({ f, lns, prefix });
      }
      const cl = v.state.doc.line(countLine);
      const changes = [{ from: cl.from, to: cl.to, insert: countText(done, truncated) }];
      if (add.length) changes.push({ from: v.state.doc.length, to: v.state.doc.length, insert: '\n' + add.join('\n') });
      // The leading newline ends the current last line, so the first appended
      // entry (a blank separator) lands on doc.lines + 1, as `ln` counted.
      v.dispatch({ changes, annotations: own.of(true) });
      if (done) summary = countText(true, truncated);
      const doc = v.state.doc;
      v.dispatch({ effects: addDecos.of(decos.flatMap((d) => d.build(doc.line(d.ln).from))) });
      for (const p of pending) void highlightFile(my, p.f, p.lns, p.prefix);
      if (done && !restored) {
        restored = true;
        layBackEdits(v);
        const a = tabViewOf(viewKey)?.anchor;
        if (a) requestAnimationFrame(() => view && my === gen && applyScrollAnchor(view, a));
      }
    };

    void streamSearch(
      searchParams(o, folder, true),
      {
        onFile: (path) => files.push({ path, hits: [] }),
        onHit: (line, text, cols, x) => {
          const f = files[files.length - 1];
          if (!f) return;
          // One result per doc line: a stray newline would shift every map entry.
          const whole = text.replace(/\r?\n$/, '');
          let t = whole.replace(/[\r\n]/g, ' ');
          const exact = t === whole && !x.off && !x.more && !(x.len && text.length < x.len);
          // A long line arrives as a window starting at x.off; cols address the
          // whole line, so shift them onto the window (plus the leading
          // ellipsis), or the deco filter below drops every match on it.
          const off = x.off ?? 0;
          const shift = off ? 1 - off : 0;
          const cut = cols.map(([a, b]): [number, number] => [a + shift, b + shift]);
          if (off) t = '…' + t;
          if (x.len && off + text.length < x.len) t += '…';
          if (x.more) t += `  (+${x.more} more on this line)`;
          f.hits.push({ line, text: t, cols: cut, at: cols[0], exact, part: { text: whole, off } });
          total++;
        },
        onCut: (path, max) => {
          const f = files[files.length - 1];
          if (f && f.path === path) f.cut = max;
        },
        onContext: (line, text, len) => {
          const f = files[files.length - 1];
          if (!f) return;
          const whole = text.replace(/\r?\n$/, '');
          const t = whole.replace(/[\r\n]/g, ' ');
          f.hits.push({ line, text: t, cols: [], ctx: true, exact: t === whole && !len, part: { text: whole, off: 0 } });
        },
        onChunk: () => {
          const now = performance.now();
          if (now - lastFlush < 150) return;
          lastFlush = now;
          // The last file may still be receiving hits; hold it back.
          appendFiles(Math.max(emitted, files.length - 1), false);
        },
        onDone: (truncated, d) => {
          if (my === gen) done = d;
          appendFiles(files.length, true, truncated);
        },
        onError: (msg) => { if (my === gen) error = msg; },
      },
      c.signal,
    ).finally(() => {
      if (my === gen) {
        running = false;
        ctrl = null;
      }
    });
  }

  async function highlightFile(my: number, f: FileHits, lns: number[], prefix: number[]) {
    const lang = await langFor(f.path);
    if (!lang || !view || my !== gen) return;
    const text = f.hits.map((h) => h.text).join('\n');
    let tree;
    try { tree = lang.language.parser.parse(text); } catch { return; }
    const starts: number[] = [];
    let off = 0;
    for (const h of f.hits) { starts.push(off); off += h.text.length + 1; }
    const doc = view.state.doc;
    if (!lns.length || lns[lns.length - 1] > doc.lines) return;
    const out: Range<Decoration>[] = [];
    let i = 0;
    highlightTree(tree, monokaiCodeHighlight, (from, to, cls) => {
      while (i + 1 < starts.length && starts[i + 1] <= from) i++;
      // Tokens spanning several isolated lines are split per line.
      for (let j = i; j < starts.length && starts[j] < to; j++) {
        const s = Math.max(from, starts[j]) - starts[j];
        const e = Math.min(to, starts[j] + f.hits[j].text.length) - starts[j];
        if (e <= s) continue;
        const base = doc.line(lns[j]).from + prefix[j];
        out.push(Decoration.mark({ class: cls }).range(base + s, base + e));
      }
    });
    if (out.length && view && my === gen) view.dispatch({ effects: addDecos.of(out) });
  }

  // Any change other than raising the cap drops a raised cap back to default.
  function commit(patch: Partial<SearchOpts> = {}) {
    draft = { ...draft, limit: undefined, ...patch };
    onChange({ ...draft });
  }

  // Re-run whenever the committed query changes (Enter, a toggle, a reload).
  $effect(() => {
    search.q; search.matchCase; search.word; search.regex; search.include; search.exclude; search.ignored; search.context; search.limit;
    // Untracked: run() reads the held edits, which must not trigger a search.
    if (view) untrack(() => run());
  });

  onMount(() => {
    view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: '',
        extensions: [
          monokaiCodeBundle,
          decoField,
          editFilter,
          dirtyField,
          dirtyDecos,
          history(),
          // Ctrl/Cmd+D adds the next occurrence as another cursor; Alt+click
          // adds a cursor (Ctrl/Cmd+click opens the result instead). Copy
          // with several selections copies each, one per line.
          EditorState.allowMultipleSelections.of(true),
          EditorView.clickAddsSelectionRange.of((e) => e.altKey),
          drawSelection(),
          foldFiles,
          codeFolding({ placeholderText: '…' }),
          foldGutter(),
          wordOccurrences(),
          overviewRuler([matchTicks]),
          keymap.of([
            // Enter breaks the line at every cursor inside result text (a
            // continuation row, written back with it); elsewhere it does
            // nothing, and never opens the file. Mod+Enter opens, beside
            // F12, a double-click and Mod+click.
            { key: 'Enter', run: newlineInResults },
            // VS Code's Select All Matches (Ctrl/Cmd+Shift+L); Shift+D is the
            // same chord the other editors bind to select all occurrences.
            { key: 'Mod-Shift-l', preventDefault: true, run: selectAllMatches },
            { key: 'Mod-Shift-d', preventDefault: true, run: selectAllMatches },
            { key: 'Mod-Enter', run: (v) => openAt(v.state.selection.main.head) },
            { key: 'F12', run: (v) => openAt(v.state.selection.main.head) },
            // VS Code's search editor keys: F4 selects matches (context lines
            // skipped), Ctrl+Shift+R searches again, Alt+L toggles context.
            { key: 'F4', run: (v) => step(v, 1), shift: (v) => step(v, -1) },
            { key: 'Mod-Shift-r', run: () => { run(); return true; } },
            { key: 'Alt-l', run: () => { toggleContext(); return true; } },
            { key: 'Mod-s', run: () => { void saveEdits(); return true; } },
            ...foldKeymap,
            ...searchKeymap,
            ...historyKeymap,
            ...defaultKeymap,
          ]),
          EditorView.updateListener.of((u) => {
            if (u.docChanged || u.viewportChanged || u.geometryChanged) updateSticky();
            const n = u.state.field(dirtyField).size;
            if (n !== dirtyCount) dirtyCount = n;
          }),
          EditorView.domEventHandlers({
            scroll: () => { updateSticky(); return false; },
            mousedown: (e, v) => {
              // Ctrl+click on a Mac is a right-click: the menu, not the file.
              if (!(e.metaKey || e.ctrlKey) || e.button !== 0 || isMenuPress(e)) return false;
              const pos = v.posAtCoords({ x: e.clientX, y: e.clientY });
              // Claim the event before CodeMirror reads it as a multi-cursor click.
              if (pos != null && openAt(pos)) { e.preventDefault(); return true; }
              return false;
            },
            dblclick: (e, v) => {
              const pos = v.posAtCoords({ x: e.clientX, y: e.clientY });
              if (pos != null && openAt(pos)) { e.preventDefault(); return true; }
              return false;
            },
          }),
          EditorView.theme({
            '&': { height: '100%' },
            '.cm-scroller': { fontFamily: 'var(--mono, ui-monospace, monospace)' },
            '.cm-se-meta': { color: '#8b8b8b' },
            '.cm-se-file': { color: '#e0e0e0', fontWeight: '600' },
            '.cm-se-lno': { color: '#7a7a7a' },
            '.cm-se-match': { backgroundColor: 'rgba(234,92,0,0.33)', outline: '1px solid rgba(234,92,0,0.6)', borderRadius: '2px' },
            '.cm-se-dirty': { backgroundColor: 'rgba(27,129,168,0.18)', boxShadow: 'inset 3px 0 0 #1b81a8' },
            '.cm-foldGutter .cm-gutterElement': { cursor: 'pointer', color: '#c5c5c5' },
            '.cm-gutters': { backgroundColor: 'transparent', border: 'none' },
            '.cm-se-icon': { width: '14px', height: '14px', verticalAlign: '-2px', marginRight: '6px' },
          }),
        ],
      }),
    });
    run();
    // A freshly opened editor puts the cursor in its query box, text selected
    // so a seeded query is overtyped. A timeout, not a frame: a frame callback
    // never runs while the browser tab is in the background.
    if (autofocus) setTimeout(() => { qInput?.focus(); qInput?.select(); onFocused?.(); });
  });

  onDestroy(() => {
    ctrl?.abort();
    gen++;
    if (view) {
      const anchor = readScrollAnchor(view);
      if (anchor) patchTabView(viewKey, { anchor });
      const edits = allEdits(view);
      patchTabView(viewKey, { edits: edits.length ? edits : undefined });
      view.destroy();
      view = null;
    }
  });

  // Search on type, same as the sidebar; Enter still commits at once.
  let typeTimer: ReturnType<typeof setTimeout> | null = null;
  function onTypeInput() {
    if (typeTimer) clearTimeout(typeTimer);
    typeTimer = setTimeout(() => { typeTimer = null; commit(); }, 300);
  }
  function onKeyInput(e: KeyboardEvent) {
    if (e.key === 'Enter') { e.preventDefault(); if (typeTimer) clearTimeout(typeTimer); commit(); }
    else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.code === 'KeyR') { e.preventDefault(); commit(); run(); }
    else if (e.altKey && !e.ctrlKey && e.code === 'KeyL') { e.preventDefault(); toggleContext(); }
  }
</script>

<div class="se">
  <div class="se-head">
    <div class="row">
      <input class="q" placeholder="Search" bind:this={qInput} bind:value={draft.q} onkeydown={onKeyInput} oninput={onTypeInput} spellcheck="false" />
      <button class:on={draft.matchCase} title="Match Case" onclick={() => commit({ matchCase: !draft.matchCase })}>Aa</button>
      <button class:on={draft.word} title="Match Whole Word" onclick={() => commit({ word: !draft.word })}><u>ab</u></button>
      <button class:on={draft.regex} title="Use Regular Expression" onclick={() => commit({ regex: !draft.regex })}>.*</button>
      <button title="Search again" onclick={() => (search.q === draft.q ? run() : commit())}>&#x21bb;</button>
    </div>
    <div class="row">
      <input placeholder="files to include" bind:value={draft.include} onkeydown={onKeyInput} oninput={onTypeInput} spellcheck="false" />
      <input placeholder="files to exclude" bind:value={draft.exclude} onkeydown={onKeyInput} oninput={onTypeInput} spellcheck="false" />
      <button class:on={draft.ignored} title={'Include ignored files: ' + IGNORED_HELP} aria-label="Include ignored files" aria-pressed={draft.ignored} onclick={() => commit({ ignored: !draft.ignored })}>+ignored</button>
      <input
        class="ctx"
        type="number"
        min="0"
        max="10"
        title="Context lines around each match"
        value={draft.context ?? DEFAULT_CONTEXT}
        onchange={(e) => commit({ context: Math.min(10, Math.max(0, parseInt((e.currentTarget as HTMLInputElement).value, 10) || 0)) })}
      />
    </div>
    <div class="status">
      {#if error}<span class="err">{error}</span>{:else if running}Searching...{:else}{summary}{/if}
      {#if !running && done?.truncated}
        {#if done.timedOut}<span>Stopped at the time limit; narrow the folder or files to include.</span>
        {:else if done.preempted}<span>Stopped because newer searches took its slot. <button class="link" onclick={() => run()}>Search again</button></span>
        {:else if done.limit < MAX_LIMIT}<span>Showing the first {done.limit.toLocaleString()}. <button class="link" onclick={() => commit({ limit: nextLimit })}>Search again showing up to {nextLimit.toLocaleString()}</button></span>
        {:else}<span>Showing the first {done.limit.toLocaleString()}, the most a search returns.</span>{/if}
      {/if}
      {#if dirtyCount + waiting.length}
        <span class="dirty">{dirtyCount + waiting.length} edited line{dirtyCount + waiting.length === 1 ? '' : 's'}{#if waiting.length && !running} ({waiting.length} not shown by this search){/if}
          <button class="apply" disabled={saving} title="Write the edited lines into their files (Ctrl/Cmd+S)" onclick={() => void saveEdits()}>{saving ? 'Applying...' : 'Apply'}</button>
          <button class="link" disabled={saving} title="Drop every unsaved edit and search again" onclick={() => run(true)}>Discard</button></span>
      {/if}
      <!-- Shown beside the edited-line count too: a note naming a skipped or
           cancelled line is the only sign that Apply left it unwritten. -->
      {#if saveNote}<span class="note" class:warn={dirtyCount + waiting.length > 0}>{saveNote}</span>{/if}
      <span class="hint">
        <button class="link" title="Collapse all files (Ctrl+Alt+[)" onclick={() => view && foldAll(view)}>Collapse all</button>
        <button class="link" title="Expand all files (Ctrl+Alt+])" onclick={() => view && unfoldAll(view)}>Expand all</button>
        Double-click, F12 or Ctrl/Cmd+Enter to open; edit result text, then Apply or Ctrl/Cmd+S to write it into the files</span>
    </div>
  </div>
  <div class="se-body" bind:this={host} use:menuEvents>
    {#if sticky}
      <button type="button" class="se-sticky" title="Scroll to this file's header" onclick={jumpToSticky}
        oncontextmenu={(e) => { if (view && sticky) openMenu(e, view, view.state.doc.line(sticky.ln).from); }}>
        <img alt="" aria-hidden="true" src={fileIconUrl(sticky.path.slice(sticky.path.lastIndexOf('/') + 1))} />{sticky.text}
      </button>
    {/if}
  </div>
  {#if ctxMenu}
    <EditorMenu x={ctxMenu.x} y={ctxMenu.y} onclose={() => { ctxMenu = null; }}>
      <button role="menuitem" onclick={() => void copySelection('text')}>Copy</button>
      {#if ctxMenu.files.length}
        <button role="menuitem" onclick={() => void copySelection('link')}>Copy Lines as Link</button>
        <button role="menuitem" onclick={() => void copySelection('context')}>Copy Lines as Context</button>
      {/if}
    </EditorMenu>
  {/if}
  {#if ask}
    <!-- Not a native confirm(): it lists what would be overwritten, and the
         edits must stay in this editor whatever the answer. -->
    <div class="ovw-back" role="presentation" onkeydown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); ask?.resolve(false); } }}>
      <div class="ovw" role="dialog" aria-modal="true" aria-label="Files changed since the search">
        <div class="ovw-title">{ask.conflicts.length === 1 ? '1 file changed' : `${ask.conflicts.length} files changed`} since the search</div>
        <ul class="ovw-list">
          {#each ask.conflicts.slice(0, 8) as c (c.path)}
            <li><span class="p">{shown(c.path)}</span>
              {#if c.dirtyTab}<div>open in a tab with unsaved changes</div>{/if}
              {#each c.drift.slice(0, 3) as d (d.line)}<div>line {d.line} on disk now: <code>{d.now.length > 80 ? d.now.slice(0, 80) + '...' : d.now}</code></div>{/each}
              {#if c.drift.length > 3}<div>...and {c.drift.length - 3} more changed lines</div>{/if}
            </li>
          {/each}
          {#if ask.conflicts.length > 8}<li class="more">...and {ask.conflicts.length - 8} more</li>{/if}
        </ul>
        <div class="ovw-help">Overwrite writes the search editor's text into those lines on disk. A tab with unsaved changes keeps them, unsaved, on top of the new file; where it changed the same line, it keeps its own text. Cancel writes nothing. Your edits stay in the search editor either way.</div>
        <div class="ovw-btns">
          <button type="button" bind:this={askCancel} onclick={() => ask?.resolve(false)}>Cancel</button>
          <button type="button" class="primary" onclick={() => ask?.resolve(true)}>Overwrite with search editor text</button>
        </div>
      </div>
    </div>
  {/if}
</div>

<style>
  .se { display: flex; flex-direction: column; height: 100%; min-height: 0; background: #1e1e1e; }
  .se-head { padding: 6px 10px; border-bottom: 1px solid #333; display: flex; flex-direction: column; gap: 4px; flex: none; }
  .row { display: flex; gap: 4px; align-items: center; }
  input { flex: 1; min-width: 0; background: #2a2a2a; color: #ddd; border: 1px solid #3c3c3c; border-radius: 3px; padding: 3px 6px; font: inherit; font-size: 13px; }
  input.ctx { flex: none; width: 46px; }
  input:focus { outline: 1px solid #007fd4; border-color: #007fd4; }
  button { background: transparent; color: #bbb; border: 1px solid transparent; border-radius: 3px; padding: 2px 6px; font-size: 12px; cursor: pointer; min-width: 26px; }
  button:hover { background: #333; }
  button.on { border-color: #007fd4; background: rgba(0, 127, 212, 0.25); color: #fff; }
  .status { font-size: 12px; color: #888; display: flex; gap: 12px; }
  .status .hint { margin-left: auto; display: flex; gap: 8px; align-items: center; }
  .status .dirty { color: #4daafc; display: flex; gap: 8px; align-items: center; }
  .status .apply { background: #0e639c; color: #fff; border-color: #0e639c; padding: 0 8px; }
  .status .apply:hover { background: #1177bb; }
  .status .apply:disabled { opacity: 0.6; cursor: default; }
  .err { color: #f48771; white-space: pre-wrap; font-family: var(--mono, monospace); }
  .status .link { background: none; border: 0; padding: 0; color: #4daafc; cursor: pointer; font: inherit; text-decoration: underline; }
  .se-body { flex: 1; min-height: 0; position: relative; }
  .se-sticky {
    position: absolute; top: 0; left: 0; right: 14px; z-index: 5;
    display: flex; align-items: center; gap: 6px;
    padding: 0 6px; border: 0; border-bottom: 1px solid #3c3c3c; border-radius: 0;
    background: var(--se-sticky-bg, #1e1e1e); color: #e0e0e0; font-family: var(--mono, ui-monospace, monospace);
    font-weight: 600; font-size: inherit; line-height: 1.4; text-align: left; cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    box-shadow: 0 2px 4px rgba(0, 0, 0, 0.4);
  }
  .se-sticky img { width: 14px; height: 14px; flex: none; }
  .status .note.warn { color: #cca700; }
  .ovw-back { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.45); display: flex; align-items: center; justify-content: center; z-index: 40; }
  .ovw { width: 520px; max-width: calc(100vw - 32px); background: #272727; border: 1px solid #505050; border-radius: 4px; padding: 12px 14px; color: #c5c8c6; box-shadow: 0 4px 12px rgba(0, 0, 0, 0.5); font-size: 13px; }
  .ovw-title { margin-bottom: 8px; }
  .ovw-list { max-height: 220px; overflow: auto; margin: 0 0 10px; padding-left: 16px; color: #949494; font-size: 12px; }
  .ovw-list .p { color: #c5c8c6; }
  .ovw-list code { font-family: var(--mono, monospace); color: #ce9178; white-space: pre; }
  .ovw-list .more { list-style: none; margin-left: -16px; }
  .ovw-help { color: #949494; font-size: 12px; margin-bottom: 12px; }
  .ovw-btns { display: flex; justify-content: flex-end; gap: 8px; }
  .ovw-btns button { background: #2d2d2d; border: 1px solid #505050; border-radius: 3px; color: #c5c8c6; padding: 4px 12px; font-size: 12px; cursor: pointer; }
  .ovw-btns button:hover { background: #3a3a3a; }
  .ovw-btns button.primary { background: #0e639c; border-color: #0e639c; color: #ffffff; }
  .ovw-btns button.primary:hover { background: #1177bb; }
</style>
