<script lang="ts">
  // VS Code-style search editor: every result of a workspace search laid out
  // as one document. A CodeMirror view rather than a Svelte list so Ctrl+F,
  // find and replace, multiple cursors, copy, folding and the overview ruler
  // come for free.
  //
  // The text of a result or context line can be edited; Save (Ctrl/Cmd+S)
  // writes the edited lines back into their files. Headers, line numbers and
  // line breaks are fixed, so the document keeps one line per file line and
  // every doc line keeps pointing at the file line it came from.
  //
  // The tab holds only the query. Results are re-derived on every mount (a
  // reload, a tab switch back) from /api/search, never cached.
  import { onDestroy, onMount } from 'svelte';
  import { EditorView, Decoration, WidgetType, keymap, drawSelection, type DecorationSet } from '@codemirror/view';
  import { Annotation, ChangeSet, EditorState, Transaction, StateEffect, StateField, type ChangeSpec, type Range } from '@codemirror/state';
  import { codeFolding, foldGutter, foldKeymap, foldService, foldAll, unfoldAll } from '@codemirror/language';
  import { highlightTree } from '@lezer/highlight';
  import type { LanguageSupport } from '@codemirror/language';
  import { searchKeymap, highlightSelectionMatches } from '@codemirror/search';
  import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
  import { monokaiCodeBundle, monokaiCodeHighlight } from '../../lib/monokai-dimmed';
  import { describeFor } from '../../lib/lang-detect';
  import { fileIconUrl } from '../../lib/file-icons';
  import { overviewRuler, RULER_COLORS, type RulerMark } from '../../lib/cm-overview-ruler';
  import { readScrollAnchor, applyScrollAnchor } from '../../lib/cm-scroll-anchor';
  import { tabViewOf, patchTabView } from '../../lib/tab-view-state.svelte';
  import { DEFAULT_CONTEXT, IGNORED_HELP, searchParams, streamSearch, type SearchDone, type SearchOpts } from '../../lib/search-stream';

  let {
    search,
    folder = '',
    viewKey,
    autofocus = false,
    onFocused,
    onChange,
    onOpen,
  }: {
    search: SearchOpts;
    folder?: string;
    viewKey: string;
    autofocus?: boolean;
    onFocused?: () => void;
    onChange: (next: SearchOpts) => void;
    onOpen: (path: string, line: number, col?: [number, number]) => void;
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
  type LineRef = { path: string; line: number; col?: [number, number]; pre?: number; orig?: string };
  let lineMap: Array<LineRef | null> = [];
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

  // Edits are kept to the text of editable lines. Anything else in a user
  // change (a line number, a header, a line break) is dropped, so a Replace
  // All over the whole document touches only result text.
  const editFilter = EditorState.transactionFilter.of((tr) => {
    if (!tr.docChanged || tr.annotation(own)) return tr;
    const doc = tr.startState.doc;
    const kept: ChangeSpec[] = [];
    let dropped = false;
    tr.changes.iterChanges((fromA, toA, _fb, _tb, ins) => {
      const ln = doc.lineAt(fromA);
      const m = lineMap[ln.number];
      if (ins.lines > 1 || toA > ln.to || !m || m.pre == null || fromA < ln.from + m.pre) { dropped = true; return; }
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
  const isDirty = (doc: EditorState['doc'], n: number) => {
    const m = lineMap[n];
    return !!m && m.orig != null && m.pre != null && doc.line(n).text.slice(m.pre) !== m.orig;
  };
  const dirtyDeco = Decoration.line({ class: 'cm-se-dirty' });
  const dirtyField = StateField.define<Set<number>>({
    create: () => new Set(),
    update(set, tr) {
      if (tr.effects.some((e) => e.is(clearDecos))) return new Set();
      if (tr.effects.some((e) => e.is(recheck))) {
        const next = new Set<number>();
        for (const n of set) if (isDirty(tr.state.doc, n)) next.add(n);
        return next;
      }
      if (!tr.docChanged || tr.annotation(own)) return set;
      const next = new Set(set);
      tr.changes.iterChangedRanges((_fa, _ta, fromB, toB) => {
        const doc = tr.state.doc;
        for (let n = doc.lineAt(fromB).number, end = doc.lineAt(toB).number; n <= end; n++) {
          if (isDirty(doc, n)) next.add(n); else next.delete(n);
        }
      });
      return next;
    },
  });
  const dirtyDecos = EditorView.decorations.compute([dirtyField], (state) =>
    Decoration.set([...state.field(dirtyField)].sort((a, b) => a - b).map((n) => dirtyDeco.range(state.doc.line(n).from))));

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

  // Edited lines, and the save that writes them into their files.
  let dirtyCount = $state(0);
  let saving = $state(false);
  let saveNote = $state<string | null>(null);

  async function saveEdits(): Promise<boolean> {
    if (!view || saving) return true;
    const v = view;
    const set = v.state.field(dirtyField);
    if (!set.size) return true;
    const byPath = new Map<string, Array<{ n: number; line: number; from: string; to: string }>>();
    for (const n of set) {
      const m = lineMap[n];
      if (!m || m.pre == null || m.orig == null) continue;
      const to = v.state.doc.line(n).text.slice(m.pre);
      const list = byPath.get(m.path) ?? [];
      list.push({ n, line: m.line, from: m.orig, to });
      byPath.set(m.path, list);
    }
    saving = true;
    saveNote = null;
    try {
      const files = [...byPath].map(([path, lines]) => ({ path, lines: lines.map(({ line, from, to }) => ({ line, from, to })) }));
      const res = await fetch('/api/edit-lines', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ files }) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) { saveNote = body?.error ?? `HTTP ${res.status}`; return true; }
      // A line the server wrote now reads as the file does. A skipped line
      // stays marked, so it is not lost.
      let skipped = 0;
      for (const r of body.files ?? []) {
        const lines = byPath.get(r.path) ?? [];
        if (r.skipped || r.error) { skipped += r.skipped ?? lines.length; continue; }
        for (const l of lines) { const m = lineMap[l.n]; if (m) m.orig = l.to; }
      }
      if (view === v) v.dispatch({ effects: recheck.of(null) });
      const nFiles = (body.files ?? []).filter((f: any) => f.changed).length;
      saveNote = `Saved ${body.changed} line${body.changed === 1 ? '' : 's'} in ${nFiles} file${nFiles === 1 ? '' : 's'}`
        + (skipped ? `; ${skipped} not saved because the file changed since the search (search again to refresh)` : '');
      // Open tabs re-check the disk: clean ones reload, dirty ones warn.
      window.dispatchEvent(new CustomEvent('gmd:git-refresh'));
    } catch (e) {
      saveNote = String((e as Error)?.message ?? e);
    } finally {
      saving = false;
    }
    return true;
  }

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
  type Hit = { line: number; text: string; cols: [number, number][]; ctx?: boolean; at?: [number, number]; exact?: boolean };
  // cut: the server stopped at its per-file cap; the file has more matches.
  type FileHits = { path: string; hits: Hit[]; cut?: number };

  function run() {
    if (!view) return;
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
        lineMap.push({ path: f.path, line: 1 });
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
          lineMap.push(h.exact ? { path: f.path, line: h.line, col: h.at, pre: pre.length, orig: h.text } : { path: f.path, line: h.line, col: h.at });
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
          f.hits.push({ line, text: t, cols: cut, at: cols[0], exact });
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
          f.hits.push({ line, text: t, cols: [], ctx: true, exact: t === whole && !len });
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
    if (view) run();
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
          highlightSelectionMatches(),
          overviewRuler([matchTicks]),
          keymap.of([
            { key: 'Enter', run: (v) => openAt(v.state.selection.main.head) },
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
              if (!(e.metaKey || e.ctrlKey) || e.button !== 0) return false;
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
      {#if dirtyCount}
        <span class="dirty">{dirtyCount} edited line{dirtyCount === 1 ? '' : 's'}
          <button class="link" disabled={saving} onclick={() => void saveEdits()}>Save to files</button>
          <button class="link" disabled={saving} onclick={() => run()}>Discard</button></span>
      {:else if saveNote}<span>{saveNote}</span>{/if}
      <span class="hint">
        <button class="link" title="Collapse all files (Ctrl+Alt+[)" onclick={() => view && foldAll(view)}>Collapse all</button>
        <button class="link" title="Expand all files (Ctrl+Alt+])" onclick={() => view && unfoldAll(view)}>Expand all</button>
        Double-click to open; edit result text and Ctrl/Cmd+S to save it into the files</span>
    </div>
  </div>
  <div class="se-body" bind:this={host}>
    {#if sticky}
      <button type="button" class="se-sticky" title="Scroll to this file's header" onclick={jumpToSticky}>
        <img alt="" aria-hidden="true" src={fileIconUrl(sticky.path.slice(sticky.path.lastIndexOf('/') + 1))} />{sticky.text}
      </button>
    {/if}
  </div>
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
  .status .dirty { color: #4daafc; display: flex; gap: 8px; }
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
</style>
