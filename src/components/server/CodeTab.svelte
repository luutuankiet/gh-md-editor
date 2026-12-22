<script lang="ts" module>
  // The last reveal each file's editor has applied, by view key. A tab switch
  // destroys and rebuilds this component while the tab keeps its reveal, so
  // without this a stale reveal would re-run on every visit, and a new one
  // could not tell itself apart from the saved scroll position.
  const appliedReveal = new Map<string, number>();
</script>

<script lang="ts">
  import { untrack } from 'svelte';
  import { pushNav, registerNavCursor } from '../../lib/nav-history';
  import { sameLanguageFamily, unguessableReason } from '../../lib/def-guess';
  import { servedRootPath } from '../../lib/link-gestures';
  import { toClipboard } from '../../lib/clipboard';
  import { info } from '../../lib/toasts.svelte';
  import { ideLink, serverRoot, absPath, contextPayload, selectedLineSpan } from '../../lib/copy-link';
  import { EditorView, keymap, gutter, GutterMarker, Decoration, WidgetType, ViewPlugin } from '@codemirror/view';
  import type { DecorationSet, ViewUpdate } from '@codemirror/view';
  import { EditorState, EditorSelection, Compartment, StateField, StateEffect, Facet, RangeSet, RangeSetBuilder } from '@codemirror/state';
  import type { Range, Text } from '@codemirror/state';
  import { unifiedMergeView, getChunks, getOriginalDoc, rejectChunk } from '@codemirror/merge';
  import { history, historyField } from '@codemirror/commands';
  import { saveHistory, takeHistory } from '../../lib/tab-history';
  import {
    LanguageDescription,
    syntaxHighlighting,
    defaultHighlightStyle,
    language,
    highlightingFor,
  } from '@codemirror/language';
  import { highlightTree } from '@lezer/highlight';
  import { TAB_DND_MIME, PATH_DND_MIME } from '../../lib/dnd';
  import { getSearchQuery, searchPanelOpen } from '@codemirror/search';
  import { selectAllOccurrences } from '../../lib/select-occurrences';
  import { dotenvCloak, setCloak, cloakState } from '../../lib/dotenv-cloak';
  import { isDotenvFile } from '../../lib/lang-dotenv';
  import { rainbowCsv, csvDelimiterFor, alignText, shrinkText } from '../../lib/rainbow-csv';
  import CsvConsole from './CsvConsole.svelte';
  import { overviewRuler, wordSource, RULER_COLORS, type RulerSource } from '../../lib/cm-overview-ruler';
  import { lineDiffConfig } from '../../lib/cm-line-diff';
  import { monokaiCodeBundle } from '../../lib/monokai-dimmed';
  import { dbt, requestPreview } from '../../lib/dbt/state.svelte';
  import { cteLens } from '../../lib/dbt/cte-lens';
  import { cteQuery } from '../../lib/dbt/cte';
  import { dbtLanguage, dbtBuiltinHover, definitionAtAsync as dbtDefinitionAt, refFileByName as dbtRefFile, compileOnSave as dbtCompileOnSave } from '../../lib/dbt/lang';
  import { gutterExtensions, prefsExtensions, indentExtensions, stickyExtensions, saveTrims } from '../../lib/editor-prefs';
  import { setting } from '../../lib/settings-schema.svelte';

  import { outlineFromState } from '../../lib/code-outline';
  import type { OutlineNode } from '../../lib/code-outline';
  import { editorSetting, langAssoc } from '../../lib/lang-assoc.svelte';
  import { LANGS, describeFor, shebangLang, detectPlan, acceptGuess, DETECT } from '../../lib/lang-detect';
  import { guessLanguage } from '../../lib/lang-model';
  import { PLAIN_TEXT } from '../../lib/lang-mode-list';
  import { formatDocumentText } from '../../lib/format-doc';
  import { formatViaServer } from '../../lib/lsp/features';
  import {
    wrapFor, toggleWrapFor, tabViewOf, patchTabView,
    pinnedLangFor, autoLangFor, setAutoLangFor, pinLangFor, unpinLangFor,
  } from '../../lib/tab-view-state.svelte';
  import { readScrollAnchor, applyScrollAnchor } from '../../lib/cm-scroll-anchor';
  import { setDiagnostics, setDiagnosticsEffect } from '@codemirror/lint';
  import { languageIdFor, lspFor, lspPendingFor, onLspChange, frozenLibrary, type Conn } from '../../lib/lsp/client';
  import { runSaveParticipants } from '../../lib/lsp/features';
  import { codeActionsOnSave, type BeforeSave } from '../../lib/save-participants';
  import { lspDefinition, lspReferences, LspTimeout, PATIENT_MS, QUICK_MS, type LspLoc } from '../../lib/lsp/actions';
  import { referencesLens } from '../../lib/lsp/lens';
  import { defLink } from '../../lib/lsp/def-link';
  import { shareDoc } from '../../lib/lsp/doc-share';
  import { lineHasDiagnostic } from '../../lib/lsp/error-lens';
  import { PEEK_MENU, type PeekMenu, peekInline, showPeek, closePeek, hitsFromLocs, withDefinition, definitionInGrace } from '../../lib/lsp/peek';
  import { pathLinks } from '../../lib/cm-path-links';
  import { editingCore, editingKeymap, editingTheme } from '../../lib/editor-core';
  import { rebindableKeymap, matches as matchesKey, label as kbLabel, labelSuffix as kbLabelSuffix } from '../../lib/keybindings.svelte';


  // --- inline change gutter ---------------------------------------------------
  // VS Code's dirty-diff, built on CodeMirror's merge machinery. That package
  // supplies the part worth reusing — a chunk model that re-diffs itself on
  // every keystroke — but not its presentation: it renders every deleted chunk
  // as an always-visible block, which turns a lightly-edited file into a wall
  // of text. So all of its visuals are switched off, its deleted-chunk widgets
  // are hidden in CSS, and what is left is the diff, the original document and
  // revert. The gutter and the peek panel below are this file's own.
  const diffCompartment = new Compartment();

  // `gutter` is read by the implementation but missing from the published
  // option type, hence the cast. The config type itself is declared but never
  // exported, so it is reached through the function's own signature.
  const mergeOff = (original: string) => ({
    original,
    highlightChanges: false,
    mergeControls: false,
    allowInlineDiffs: false,
    gutter: false,
    diffConfig: lineDiffConfig,
  }) as unknown as Parameters<typeof unifiedMergeView>[0];

  // Where the original text came from, for the peek panel's label.
  const originalSource = Facet.define<string, string>({ combine: (v) => v[0] ?? 'index' });

  // Chunk starts (positions in the CURRENT document) whose original text is
  // expanded. A set rather than a single position: having to close one change
  // to read another is exactly the friction that stops people using this.
  // A brief tint on the symbol a navigation resolved to. A state field rather
  // than a static decoration so the range maps through edits — a jump landing
  // moments before a save-format would otherwise leave a stale offset behind.
  const setNavFlash = StateEffect.define<{ from: number; to: number } | null>();
  let flashTimer: ReturnType<typeof setTimeout> | undefined;
  const navFlashField = StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(set, tr) {
      let next = set.map(tr.changes);
      for (const e of tr.effects) {
        if (!e.is(setNavFlash)) continue;
        next = e.value
          ? Decoration.set([Decoration.mark({ class: 'cm-navFlash' }).range(e.value.from, e.value.to)])
          : Decoration.none;
      }
      return next;
    },
    provide: (f) => EditorView.decorations.from(f),
  });

  const toggleChangePeek = StateEffect.define<number>();

  const changePeeks = StateField.define<Set<number>>({
    create: () => new Set<number>(),
    update(open, tr) {
      // Any edit re-runs the diff, so these positions stop naming the same
      // chunks — including the revert a panel just performed on itself.
      if (tr.docChanged) return open.size ? new Set<number>() : open;
      let next = open;
      for (const e of tr.effects) {
        if (!e.is(toggleChangePeek)) continue;
        next = new Set(next);
        if (next.has(e.value)) next.delete(e.value);
        else next.add(e.value);
      }
      return next;
    },
  });

  // One side of a chunk as rows of highlighted code. The slice is parsed on
  // its own with the editor's grammar, which is cheap at chunk size and close
  // enough: a chunk that starts inside a string or comment can colour its
  // first tokens wrongly, never the editor itself. Huge chunks stay plain.
  function diffRows(state: EditorState, text: string, cls: string, sign: string): HTMLElement[] {
    const lines = text.split('\n');
    const rows = lines.map(() => {
      const row = document.createElement('div');
      row.className = `gmd-peek-line ${cls}`;
      row.dataset.sign = sign;
      return row;
    });
    const lang = state.facet(language);
    if (!lang || text.length > 20000) {
      lines.forEach((l, i) => { rows[i].textContent = l || '\u200b'; });
      return rows;
    }
    // Line start offsets, so a highlighted span can be cut at line breaks.
    const starts: number[] = [];
    for (let i = 0, at = 0; i < lines.length; i++) { starts.push(at); at += lines[i].length + 1; }
    const emit = (from: number, to: number, klass: string) => {
      let li = 0;
      while (li + 1 < starts.length && starts[li + 1] <= from) li++;
      while (from < to && li < lines.length) {
        const lineEnd = starts[li] + lines[li].length;
        const end = Math.min(to, lineEnd);
        if (end > from) {
          const piece = text.slice(from, end);
          if (klass) {
            const span = rows[li].appendChild(document.createElement('span'));
            span.className = klass;
            span.textContent = piece;
          } else rows[li].appendChild(document.createTextNode(piece));
        }
        from = lineEnd + 1;
        li++;
      }
    };
    let pos = 0;
    const tree = lang.parser.parse(text);
    highlightTree(tree, { style: (tags) => highlightingFor(state, tags) }, (from, to, klass) => {
      if (from > pos) emit(pos, from, '');
      emit(from, to, klass);
      pos = to;
    });
    if (pos < text.length) emit(pos, text.length, '');
    for (const r of rows) if (!r.firstChild) r.textContent = '\u200b';
    return rows;
  }

  class OriginalTextWidget extends WidgetType {
    // null, not '': a side that is one empty line still has a row to show.
    text: string | null;
    added: string | null;
    pos: number;
    label: string;
    index: number;
    count: number;
    // Written out rather than declared as constructor parameter properties:
    // Svelte parses TypeScript in a component without that extension and
    // rejects it outright.
    constructor(text: string | null, added: string | null, pos: number, label: string, index: number, count: number) {
      super();
      this.text = text;
      this.added = added;
      this.pos = pos;
      this.label = label;
      this.index = index;
      this.count = count;
    }
    eq(other: OriginalTextWidget) {
      return other.text === this.text && other.added === this.added && other.pos === this.pos &&
        other.label === this.label && other.index === this.index && other.count === this.count;
    }
    toDOM(vw: EditorView) {
      const wrap = document.createElement('div');
      const kind = this.text === null ? 'add' : this.added === null ? 'del' : 'mod';
      wrap.className = `gmd-peek gmd-peek-${kind}`;
      const bar = wrap.appendChild(document.createElement('div'));
      bar.className = 'gmd-peek-bar';
      const label = bar.appendChild(document.createElement('span'));
      label.className = 'gmd-peek-label';
      label.textContent = `${this.index + 1} of ${this.count} changes, against ${this.label}`;
      const button = (text: string, title: string, run: () => void) => {
        const b = bar.appendChild(document.createElement('button'));
        b.type = 'button';
        b.className = 'gmd-peek-btn';
        b.textContent = text;
        b.title = title;
        // mousedown is how CodeMirror moves the selection into a widget;
        // swallowing it leaves the cursor where the user left it.
        b.addEventListener('mousedown', (e) => e.preventDefault());
        b.addEventListener('click', () => { run(); vw.focus(); });
        return b;
      };
      // Client-side revert, not the server's patch route: this is an ordinary
      // document edit, so it joins the undo history and is saved like any other.
      button('Revert', this.text !== null ? 'Put this change back to the version shown' : 'Remove these added lines',
        () => { rejectChunk(vw, this.pos); });
      const prev = button('\u2191', `Previous change${kbLabelSuffix('editor.action.dirtydiff.previous')}`, () => { peekChange(vw, -1, this.pos); });
      const next = button('\u2193', `Next change${kbLabelSuffix('editor.action.dirtydiff.next')}`, () => { peekChange(vw, 1, this.pos); });
      if (this.count < 2) prev.disabled = next.disabled = true;
      button('\u2715', 'Close (Escape)', () => { vw.dispatch({ effects: toggleChangePeek.of(this.pos) }); });
      const body = wrap.appendChild(document.createElement('div'));
      body.className = 'gmd-peek-text';
      if (this.text !== null) for (const r of diffRows(vw.state, this.text, 'gmd-peek-old', '-')) body.appendChild(r);
      if (this.added !== null) for (const r of diffRows(vw.state, this.added, 'gmd-peek-new', '+')) body.appendChild(r);
      return wrap;
    }
    ignoreEvent() { return true; }
  }

  // Peek the change after (dir 1) or before (dir -1) `from`, wrapping round
  // the file, as VS Code's Alt+F3 / Shift+Alt+F3. Replaces any open peek: a
  // walk through the changes should not leave a trail of panels behind it.
  function peekChange(vw: EditorView, dir: 1 | -1, from = vw.state.selection.main.head): boolean {
    const info = getChunks(vw.state);
    if (!info || info.chunks.length === 0) return false;
    const chunks = info.chunks;
    const line = vw.state.doc.lineAt(from);
    let target;
    if (dir === 1) target = chunks.find((c) => c.fromB > line.to) ?? chunks[0];
    else target = [...chunks].reverse().find((c) => c.endB < line.from) ?? chunks[chunks.length - 1];
    const open = vw.state.field(changePeeks, false) ?? new Set<number>();
    const effects: StateEffect<unknown>[] = [];
    for (const p of open) if (p !== target.fromB) effects.push(toggleChangePeek.of(p));
    if (!open.has(target.fromB)) effects.push(toggleChangePeek.of(target.fromB));
    const at = Math.min(target.fromB, vw.state.doc.length);
    effects.push(EditorView.scrollIntoView(at, { y: 'center' }));
    vw.dispatch({ selection: { anchor: at }, effects });
    return true;
  }

  function closeChangePeeks(vw: EditorView): boolean {
    const open = vw.state.field(changePeeks, false);
    if (!open || open.size === 0) return false;
    vw.dispatch({ effects: [...open].map((p) => toggleChangePeek.of(p)) });
    return true;
  }

  function buildPeeks(state: EditorState): DecorationSet {
    const open = state.field(changePeeks, false);
    if (!open || open.size === 0) return Decoration.none;
    const info = getChunks(state);
    if (!info) return Decoration.none;
    const orig = getOriginalDoc(state);
    const doc = state.doc;
    const label = state.facet(originalSource);
    const out: Range<Decoration>[] = [];
    info.chunks.forEach((ch, i) => {
      if (!open.has(ch.fromB)) return;
      const text = ch.fromA === ch.toA ? null : orig.sliceString(ch.fromA, ch.endA);
      const added = ch.fromB === ch.toB ? null : doc.sliceString(ch.fromB, ch.endB);
      const widget = new OriginalTextWidget(text, added, ch.fromB, label, i, info.chunks.length);
      // Below the change, as VS Code places it. A pure deletion has no line of
      // its own, so its panel sits where the lines were: above the line that
      // closed over them.
      if (ch.fromB === ch.toB) {
        out.push(Decoration.widget({ widget, block: true, side: -1 }).range(ch.fromB));
      } else {
        out.push(Decoration.widget({ widget, block: true, side: 1 }).range(doc.lineAt(ch.endB).to));
      }
    });
    return Decoration.set(out, true);
  }

  const changePeekDecorations = StateField.define<DecorationSet>({
    create: (state) => buildPeeks(state),
    update(deco, tr) {
      // Effects are checked as well: swapping in a new original document is a
      // reconfigure, which changes the chunks without touching the document.
      if (
        !tr.docChanged && tr.effects.length === 0 &&
        tr.startState.field(changePeeks, false) === tr.state.field(changePeeks, false)
      ) return deco;
      return buildPeeks(tr.state);
    },
    provide: (f) => EditorView.decorations.from(f),
  });

  class ChangeMarker extends GutterMarker {
    elementClass: string;
    constructor(cls: string) {
      super();
      this.elementClass = cls;
    }
    eq(other: ChangeMarker) { return other.elementClass === this.elementClass; }
  }
  const MOD_MARKER = new ChangeMarker('gmd-chg gmd-chg-mod');
  const ADD_MARKER = new ChangeMarker('gmd-chg gmd-chg-add');
  const DEL_MARKER = new ChangeMarker('gmd-chg gmd-chg-del');

  const changeGutter = gutter({
    class: 'gmd-change-gutter',
    markers: (vw) => {
      const info = getChunks(vw.state);
      if (!info) return RangeSet.empty;
      const doc = vw.state.doc;
      const b = new RangeSetBuilder<GutterMarker>();
      for (const ch of info.chunks) {
        // Nothing was added: the chunk exists only in the original, so there is
        // no line of ours to paint. Mark where it was removed from instead.
        if (ch.fromB === ch.toB) {
          b.add(ch.fromB, ch.fromB, DEL_MARKER);
          continue;
        }
        const marker = ch.fromA === ch.toA ? ADD_MARKER : MOD_MARKER;
        for (let line = doc.lineAt(ch.fromB); ; ) {
          b.add(line.from, line.from, marker);
          if (line.to >= ch.endB || line.to + 1 > doc.length) break;
          line = doc.lineAt(line.to + 1);
        }
      }
      return b.finish();
    },
    // Without a spacer the column has no width until the first change lands,
    // and the whole document shifts sideways the moment one does.
    initialSpacer: () => MOD_MARKER,
    domEventHandlers: {
      mousedown: (vw, line, event) => {
        const info = getChunks(vw.state);
        if (!info) return false;
        const hit = info.chunks.find((ch) => ch.fromB <= line.to && ch.endB >= line.from);
        if (!hit) return false;
        event.preventDefault();
        vw.dispatch({ effects: toggleChangePeek.of(hit.fromB) });
        return true;
      },
    },
  });

  // --- blame gutter -----------------------------------------------------------
  // Who last touched each line, in a column of its own to the left of the line
  // numbers. Off by default, and toggled for the whole window rather than per
  // tab: turning it on while reading one file and finding it off in the next
  // reads as a bug.
  const blameCompartment = new Compartment();

  interface BlameCommit {
    sha: string;
    short: string;
    author: string;
    // Milliseconds — the server has already scaled git's seconds.
    authorTime: number;
    summary: string;
    uncommitted: boolean;
  }
  interface BlameData { commits: BlameCommit[]; lines: number[] }

  const MONTH = 30 * 24 * 3600 * 1000;
  // Ages, not dates: the useful question at a glance is whether a line is old
  // or new, and the exact timestamp is one hover away.
  function ago(ms: number) {
    const d = Date.now() - ms;
    if (d < 3600_000) return `${Math.max(1, Math.round(d / 60_000))}m ago`;
    if (d < 86400_000) return `${Math.round(d / 3600_000)}h ago`;
    if (d < MONTH) return `${Math.round(d / 86400_000)}d ago`;
    if (d < 12 * MONTH) return `${Math.round(d / MONTH)}mo ago`;
    return `${Math.round(d / (12 * MONTH))}y ago`;
  }

  class BlameMarker extends GutterMarker {
    text: string;
    hint: string;
    cls: string;
    constructor(text: string, hint: string, cls: string) {
      super();
      this.text = text;
      this.hint = hint;
      this.cls = cls;
    }
    eq(other: BlameMarker) {
      return other.text === this.text && other.hint === this.hint && other.cls === this.cls;
    }
    toDOM() {
      const el = document.createElement('span');
      el.className = this.cls;
      el.textContent = this.text;
      el.title = this.hint;
      return el;
    }
  }
  // Sizes the column before the first marker renders, so switching blame on
  // shoves the text sideways once rather than twice. Anything longer than this
  // is clipped rather than allowed to widen the column further.
  const BLAME_SPACER = new BlameMarker('Somebody 00mo ago', '', 'gmd-blame');

  function blameGutter(data: BlameData) {
    const markers: (BlameMarker | null)[] = [];
    let prev = -1;
    for (const ci of data.lines) {
      const c = data.commits[ci];
      if (!c) { markers.push(null); prev = -1; continue; }
      const hint = c.uncommitted
        ? 'Not committed yet'
        : `${c.summary}\n\n${c.sha}\n${c.author} — ${new Date(c.authorTime).toLocaleString()}`;
      // A run of lines from one commit is labelled once. Forty repeats of the
      // same name is noise, and suppressing them is what makes the boundaries
      // between commits legible at a glance.
      if (ci === prev) markers.push(new BlameMarker('', hint, 'gmd-blame gmd-blame-run'));
      else if (c.uncommitted) markers.push(new BlameMarker('Uncommitted', hint, 'gmd-blame gmd-blame-new'));
      // Name and age only. The sha and the full message are what the hover is
      // for — spending a fifth of the editor's width on a column that is read
      // in passing is the trade GitLens gets right.
      else markers.push(new BlameMarker(`${c.author.split(' ')[0]} ${ago(c.authorTime)}`, hint, 'gmd-blame'));
      prev = ci;
    }
    return gutter({
      class: 'gmd-blame-gutter',
      // Blame is line-indexed rather than position-indexed: it was computed
      // against the file on disk, so it is looked up by line number and simply
      // runs out at the end of a buffer that has grown since.
      lineMarker: (vw, block) => markers[vw.state.doc.lineAt(block.from).number - 1] ?? null,
      initialSpacer: () => BLAME_SPACER,
    });
  }

  // --- inline blame -----------------------------------------------------------
  // The other half of what GitLens does: one faint annotation trailing the line
  // the cursor is on. The column answers "who owns this region"; this answers
  // "who wrote the line I am looking at right now", without spending any width
  // to do it — the annotation sits past the end of the text, where nothing else
  // is competing for the space.
  const inlineCompartment = new Compartment();

  class InlineBlameWidget extends WidgetType {
    commit: BlameCommit;
    constructor(c: BlameCommit) {
      super();
      this.commit = c;
    }
    eq(other: InlineBlameWidget) {
      return other.commit.sha === this.commit.sha;
    }
    // Never focusable and never part of the document: the annotation must not
    // be selectable, copyable, or reachable by the caret.
    ignoreEvent() {
      return false;
    }
    toDOM() {
      const c = this.commit;
      const el = document.createElement('span');
      el.className = 'gmd-blame-inline';
      el.textContent = c.uncommitted
        ? '    You • uncommitted changes'
        : `    ${c.author}, ${ago(c.authorTime)} • ${c.summary}`;
      if (c.uncommitted) return el;
      // The full record on hover, rather than crammed into the annotation. A
      // native title tooltip would do for the gutter, where the text is short,
      // but a commit message wants line breaks and a monospaced sha.
      el.addEventListener('mouseenter', () => {
        closeBlameCards();
        const card = document.createElement('div');
        card.className = 'gmd-blame-card';
        card.style.cssText = [
          'position:fixed', 'z-index:60', 'max-width:520px', 'padding:8px 10px',
          'background:#232323', 'border:1px solid #505050', 'border-radius:4px',
          'color:#c5c8c6', 'font-size:12px', 'line-height:1.5',
          'box-shadow:0 4px 16px rgba(0,0,0,0.45)', 'pointer-events:none',
          'white-space:pre-wrap',
        ].join(';');
        const summary = document.createElement('div');
        summary.textContent = c.summary;
        summary.style.cssText = 'color:#e6e6e6;margin-bottom:6px';
        const who = document.createElement('div');
        who.textContent = `${c.author} — ${new Date(c.authorTime).toLocaleString()}`;
        who.style.cssText = 'color:#949494';
        const sha = document.createElement('div');
        sha.textContent = c.sha;
        sha.style.cssText = 'color:#949494;font-family:monospace;font-size:11px;margin-top:4px';
        card.append(summary, who, sha);
        document.body.appendChild(card);
        const r = el.getBoundingClientRect();
        const w = card.getBoundingClientRect();
        // Flip above the line when there is no room below, and keep the whole
        // card on screen when the annotation is near the right edge.
        const below = r.bottom + 6;
        card.style.top = `${below + w.height > window.innerHeight ? Math.max(4, r.top - w.height - 6) : below}px`;
        card.style.left = `${Math.max(4, Math.min(r.left, window.innerWidth - w.width - 8))}px`;
      });
      el.addEventListener('mouseleave', closeBlameCards);
      return el;
    }
    destroy() {
      closeBlameCards();
    }
  }

  // The card lives on document.body — outside the editor, so it is never
  // clipped by the scroller — which means nothing removes it implicitly.
  function closeBlameCards() {
    for (const n of document.querySelectorAll('.gmd-blame-card')) n.remove();
  }

  function inlineBlame(data: BlameData) {
    function build(vw: EditorView) {
      const sel = vw.state.selection.main;
      // A selection, rather than a cursor, means the user is working with a
      // range; an annotation pinned to one end of it is just noise.
      if (!sel.empty) return Decoration.none;
      // A diagnostic owns the end of its line (Error Lens message); blame is
      // ambient and still in the gutter and the hover card.
      if (lineHasDiagnostic(vw.state, sel.head)) return Decoration.none;
      const line = vw.state.doc.lineAt(sel.head);
      const c = data.commits[data.lines[line.number - 1]];
      if (!c) return Decoration.none;
      return Decoration.set([
        Decoration.widget({ widget: new InlineBlameWidget(c), side: 1 }).range(line.to),
      ]);
    }
    return ViewPlugin.fromClass(
      class {
        decorations: DecorationSet;
        constructor(vw: EditorView) {
          this.decorations = build(vw);
        }
        update(u: ViewUpdate) {
          if (
            u.docChanged || u.selectionSet || u.viewportChanged ||
            u.transactions.some((tr) => tr.effects.some((e) => e.is(setDiagnosticsEffect)))
          ) this.decorations = build(u.view);
        }
        destroy() {
          closeBlameCards();
        }
      },
      { decorations: (v) => v.decorations }
    );
  }

  let { value = $bindable(''), filename, gitPath = '', folder = '', reveal = null, marks = [], readOnly = false, viewKey = '', historyKey = '' }: {
    // Set by the IDE shell to the tab's path: the undo history is kept under it
    // across tab switches (src/lib/tab-history.ts). Empty for editors that are
    // not a tab of their own, such as the merge view's Result pane.
    historyKey?: string;
    value?: string;
    filename: string;
    // Which tab this editor belongs to, for the state the tab remembers on its
    // behalf: word wrap, and the scroll position. Empty outside the IDE shell
    // (and for the merge view's Result pane, which passes its host tab's key),
    // in which case wrap falls back to the app-wide preference.
    viewKey?: string;
    // A snapshot of a file as it was at a commit has nowhere to save back to,
    // so the buffer refuses edits instead of collecting ones that vanish.
    readOnly?: boolean;
    // Workspace-relative path, empty for an unsaved buffer. Used only to ask
    // git what this file looked like before the current edits — the editor
    // itself stays path-agnostic.
    gitPath?: string;
    // The anchored workspace, root-relative, empty meaning the whole served
    // root. This is what the definition and reference lookups are allowed to
    // search — see searchScope() below.
    folder?: string;
    // Search-result jump. `seq` is what makes a repeat click on the same line
    // fire again — a bare line number would compare equal and do nothing.
    // `select` carries a range to highlight instead of just placing the cursor,
    // which is how an outline double-click selects a whole declaration.
    // `word` is the identifier a navigation resolved to. Given one, the jump
    // lands on the symbol itself rather than on the start of whatever line the
    // resolver happened to report — and an import-resolved jump has no line at
    // all, only a name.
    reveal?: { line: number; seq: number; endLine?: number; select?: { from: number; to: number }; word?: string; col?: [number, number] } | null;
    // Regions the host wants tinted — conflict blocks, in the merge view.
    // Purely decorative: nothing here changes the document.
    marks?: { from: number; to: number; cls: string }[];
  } = $props();
  // dbt live compile: a Compile toggle on project .sql files while the engine runs. Open state is kept
  // per path in localStorage so a reload brings the compiled pane back.
  // Any .sql file of a dbt project, engine running or not: its calls are Jinja macros.
  let dbtJinja = $derived(dbt.present && /\.sql$/i.test(gitPath));
  // dbtIdx: index-backed Cmd+click, hover and checks, macros/ included. dbtSql: those plus Compile, Query,
  // Lineage and the CTE lens, which need a model, so macros/ files are left out.
  let dbtIdx = $derived(dbt.present && dbt.state === 'ready' && /\.sql$/i.test(gitPath) && !gitPath.startsWith('/') && !readOnly);
  let dbtSql = $derived(dbtIdx && !/(^|\/)macros\//.test(gitPath));
  // Inactive tabs are unmounted, so a mounted model tab is the one its group
  // shows: opening or switching to it moves the lineage focus without waiting
  // for the editor to take keyboard focus (focusin below still covers splits).
  $effect(() => { if (dbtSql && gitPath) untrack(() => { dbt.focus = gitPath; }); });
  const compiledKey = () => 'gmd:dbt-compiled:' + gitPath;
  let compiledOpen = $state(false);
  $effect(() => { const k = compiledKey(); untrack(() => { try { compiledOpen = localStorage.getItem(k) === '1'; } catch {} }); });
  // The lineage canvas's "Show compiled SQL" opens this file, then asks the matching tab to open its compiled pane.
  $effect(() => {
    const on = (e: Event) => { const p = (e as CustomEvent).detail?.path; if (dbtSql && p && gitPath && (gitPath === p || gitPath.endsWith('/' + p))) openCompiledTab(); };
    window.addEventListener('gmd:dbt-show-compiled', on);
    return () => window.removeEventListener('gmd:dbt-show-compiled', on);
  });
  // After the shell has written this file (any save path: Mod+S, menu, palette), compile what was saved.
  // A keydown hook fired before the write landed and missed the shell's own Mod+S handling.
  $effect(() => {
    const on = (e: Event) => { const p = (e as CustomEvent).detail?.path; const vw = view; if (dbtSql && vw && p && gitPath && (gitPath === p || gitPath.endsWith('/' + p))) void dbtCompileOnSave(vw, gitPath); };
    window.addEventListener('gmd:saved', on);
    return () => window.removeEventListener('gmd:saved', on);
  });
  // Compiled SQL opens as its own read-only editor tab in the group to the right (App-server owns it); Alt+click keeps the side pane with the run-mode controls.
  function openCompiledTab() { window.dispatchEvent(new CustomEvent('gmd:dbt-open-compiled', { detail: { path: gitPath } })); }
  // Preview CTE (the CodeLens above each CTE): the CTEs up to `name`, taken from the model's source
  // with its config/set tags kept, so the server compiles the snippet in the model's context.
  function previewCte(name: string, vw: EditorView) {
    const text = vw.state.doc.toString();
    const q = cteQuery(text, name, true);
    if (q) requestPreview(gitPath, text, q, 'CTE ' + name);
  }
  function selectedText() { const r = view?.state.selection.main; return r && !r.empty ? view!.state.sliceDoc(r.from, r.to) : ''; }
  // The editor tab bar's dbt actions (Query, Compiled SQL) live in App-server; they name the tab's
  // path and the editor group element, so a file open in two groups answers only in the clicked one.
  $effect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent).detail as { path: string; group: Element | null; action: 'query' | 'compiled' | 'pane' };
      if (!dbtSql || d.path !== viewKey || !d.group || !host || !d.group.contains(host)) return;
      if (d.action === 'query') requestPreview(gitPath, value, selectedText());
      else if (d.action === 'pane') setCompiled(!compiledOpen);
      else openCompiledTab();
    };
    window.addEventListener('gmd:dbt-tab-action', on);
    return () => window.removeEventListener('gmd:dbt-tab-action', on);
  });
  function setCompiled(on: boolean) { compiledOpen = on; try { if (on) localStorage.setItem(compiledKey(), '1'); else localStorage.removeItem(compiledKey()); } catch {} }

  let host: HTMLDivElement;
  // $state so the reveal effect below re-runs once the view actually exists;
  // a plain let would leave a jump requested at open time silently dropped.
  let view = $state<EditorView | null>(null);

  // Sidebar outline feed. Debounced because a parse-tree walk on every
  // keystroke is wasted work, and deferred into a timer so the read of
  // `filename` never lands inside the editor-creation effect's tracking scope.
  let outlineTimer: ReturnType<typeof setTimeout> | undefined;
  function pushOutline(vw: EditorView) {
    clearTimeout(outlineTimer);
    outlineTimer = setTimeout(() => {
      const nodes = outlineFromState(vw.state, filename);
      outlineNodes = nodes;
      window.dispatchEvent(new CustomEvent('gmd:outline', {
        detail: { name: filename, nodes },
      }));
      syncCrumbs(vw);
    }, 200);
  }

  // What the definition fallback endpoint searches: the anchored workspace
  // rather than the whole server root, which can hold sibling checkouts the
  // reader never opened.
  function searchScope(): string {
    return folder || '.';
  }

  // --- peek references -------------------------------------------------------
  // Every mention of a symbol, at a glance, without leaving the file being
  // read: the inline peek under the line asked about (lib/lsp/peek.ts), with
  // the locations grouped by file on its right. Escape closes it.
  let peekSeq = 0;

  // `load` asks the language server for the locations; `pos` is where the
  // peek hangs. The peek opens even for a single hit. `def`, asked alongside,
  // finds the definition the peek opens on, added as a row when the references
  // lack it; it never fails the peek, and once the references are in it gets a
  // short grace rather than its full timeout. The lens passes none, so its
  // peek shows exactly the rows it counted.
  async function openPeek(
    name: string, pos: number, load: () => Promise<LspLoc[]>, on?: EditorView,
    def?: () => Promise<LspLoc | null>,
  ) {
    const vw = on ?? view;
    if (!gitPath || !vw) return;
    const seq = ++peekSeq;
    const defP = definitionInGrace(def ? def() : Promise.resolve(null));
    try {
      const locs = await load();
      const d = await defP();
      const hits = await hitsFromLocs(withDefinition(locs, d));
      if (seq !== peekSeq || view !== vw) return;
      if (!hits.length) { showNotice('No references found'); return; }
      showPeek(vw, pos, {
        kind: 'refs', name, hits, here: gitPath,
        def: d ? { path: d.path, line: d.line, col: d.col } : undefined,
        theme: isDark ? darkBundle : lightBundle,
      });
    } catch (e) {
      if (seq !== peekSeq) return;
      showNotice(e instanceof LspTimeout ? 'Server still indexing, try again in a moment' : 'Reference lookup failed');
    }
  }

  // --- symbol breadcrumb -----------------------------------------------------
  // The strip above the editor naming the declaration the caret sits inside.
  // It reads the same outline the sidebar does, and that outline comes from the
  // editor's active grammar rather than from the filename — which is what makes
  // it work on an unsaved buffer whose language was picked by hand from the
  // corner dropdown, where there is no extension to detect.
  let outlineNodes: OutlineNode[] = [];
  let crumbs = $state<OutlineNode[]>([]);
  let crumbFrame = 0;

  function chainAt(nodes: OutlineNode[], pos: number): OutlineNode[] {
    for (const n of nodes) {
      if (pos < n.from || pos > n.to) continue;
      return [n, ...chainAt(n.children, pos)];
    }
    return [];
  }

  // What the strip reports on: the caret while it is on screen, the top visible
  // line once the reader has scrolled away from it. Following the caret alone
  // leaves the strip naming a symbol nowhere near what is being read.
  function anchorPos(vw: EditorView): number {
    const box = vw.scrollDOM.getBoundingClientRect();
    const head = vw.state.selection.main.head;
    const onScreen = head >= vw.viewport.from && head <= vw.viewport.to;
    const coords = onScreen ? vw.coordsAtPos(head) : null;
    if (coords && coords.top >= box.top && coords.bottom <= box.bottom) return head;
    return vw.posAtCoords({ x: box.left + 4, y: box.top + 2 }) ?? vw.viewport.from;
  }

  // Coalesced to one frame: this runs on every cursor move and scroll tick, and
  // stays cheap only because it walks the already-debounced outline rather than
  // re-parsing. A stale walk for one debounce interval is invisible; a parse per
  // scroll frame would not be.
  function syncCrumbs(vw: EditorView) {
    cancelAnimationFrame(crumbFrame);
    crumbFrame = requestAnimationFrame(() => {
      const next = outlineNodes.length ? chainAt(outlineNodes, anchorPos(vw)) : [];
      // An unchanged path returns the same node objects, so an identity check
      // keeps a long scroll from re-rendering the strip on every frame.
      if (next.length === crumbs.length && next.every((n, i) => n === crumbs[i])) return;
      crumbs = next;
    });
  }

  // Where the tab's remembered position gets written back, debounced because
  // one wheel gesture fires this dozens of times.
  $effect(() => {
    const v = view;
    if (!v) return;
    const key = untrack(() => viewKey);
    let saveTimer: ReturnType<typeof setTimeout> | undefined;
    const onScroll = () => {
      if (!key) return;
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => {
        const anchor = readScrollAnchor(v);
        if (anchor) patchTabView(key, { anchor });
      }, 150);
    };
    v.scrollDOM.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      clearTimeout(saveTimer);
      v.scrollDOM.removeEventListener('scroll', onScroll);
    };
  });

  // Put the reader back where they were. Once per mounted editor — and since a
  // tab switch destroys this component, that means once per visit to the tab,
  // not once per session. Waits for the buffer to actually have content: a tab
  // restored from the session cache is created empty and filled by the fetch
  // that follows. A reveal request from a search hit or an outline click arrives
  // later and deliberately wins.
  let scrollRestored = false;
  $effect(() => {
    const v = view;
    const hasDoc = value.length > 0;
    const key = untrack(() => viewKey);
    if (!v || !key || scrollRestored || !hasDoc) return;
    scrollRestored = true;
    // A reveal not yet applied (a search hit, a definition jump) decides
    // where the view lands; the saved position would undo its scroll.
    const r = untrack(() => reveal);
    if (r && appliedReveal.get(key) !== r.seq) return;
    const anchor = untrack(() => tabViewOf(key))?.anchor;
    if (anchor) applyScrollAnchor(v, anchor);
  });

  // --- go to definition ------------------------------------------------------
  // Ctrl/Cmd+click, the VS Code chord — claimed here, so the add-a-cursor half
  // of multiCursorMouse never fires in this editor. Alt/Opt+click is the
  // multi-cursor gesture instead, and the handler below bails on it.
  function localDef(
    nodes: OutlineNode[],
    word: string,
    state: EditorState,
    clicked: number,
  ): OutlineNode | null {
    for (const n of nodes) {
      const header = state.doc.lineAt(n.from);
      // Clicking the declaration itself should not jump to the declaration.
      const onItself = clicked >= header.from && clicked <= header.to;
      if (n.name === word && !onItself) return n;
      const nested = localDef(n.children, word, state, clicked);
      if (nested) return nested;
    }
    return null;
  }

  // Where a jump should actually come to rest. The requested line is a hint:
  // a reference carries the exact line worth looking at, an import-resolved
  // jump carries none, and in both cases what the reader wants in front of
  // them is the identifier, not a row number that happens to contain it.
  function wordColIn(text: string, word: string): number {
    const re = new RegExp(`(?:^|[^\\w$])(${word})(?![\\w$])`);
    const m = re.exec(text);
    return m ? m.index + m[0].length - word.length : -1;
  }

  const DECL_KEYWORDS = 'function|class|interface|type|enum|struct|impl|trait|module|namespace|def|fn|func|const|let|var';

  function findSymbol(
    state: EditorState,
    word: string,
    hintLine: number,
  ): { from: number; to: number } | null {
    if (!/^[A-Za-z_$][\w$]*$/.test(word)) return null;
    const doc = state.doc;
    // A hinted line that really holds the word wins outright — that is the
    // occurrence the caller meant.
    const hint = doc.line(Math.min(Math.max(1, hintLine), doc.lines));
    const atHint = wordColIn(hint.text, word);
    if (atHint >= 0) return { from: hint.from + atHint, to: hint.from + atHint + word.length };
    // Otherwise prefer a line that declares the name over one that merely
    // mentions it: landing on `export default function HeroSplit()` is the
    // point, landing on an unrelated call site is noise.
    const decl = new RegExp(`(?:^|[^\\w$.])(?:${DECL_KEYWORDS})\\s+${word}\\b`);
    let first: { from: number; to: number } | null = null;
    const cap = Math.min(doc.lines, 5000);
    for (let i = 1; i <= cap; i++) {
      const ln = doc.line(i);
      const col = wordColIn(ln.text, word);
      if (col < 0) continue;
      const range = { from: ln.from + col, to: ln.from + col + word.length };
      if (decl.test(ln.text)) return range;
      if (!first) first = range;
    }
    return first;
  }

  // A server can answer with the absolute form of a file inside the served
  // root (a root reached through a symlink, or a URI it could not map back);
  // that is still this buffer, not a second tab for it.
  function isThisFile(p: string): boolean {
    if (p === gitPath) return true;
    const root = servedRootPath();
    return !!root && !!gitPath && !gitPath.startsWith('/') && p === `${root}/${gitPath}`;
  }

  function caretOf(path: string, vw: EditorView): { path: string; line: number; col: number } {
    const head = vw.state.selection.main.head;
    const ln = vw.state.doc.lineAt(head);
    return { path, line: ln.number, col: head - ln.from };
  }

  // `record` is false when a reveal lands a jump that arrived from another
  // file: the shell already recorded where that jump left from, and this
  // tab's caret is still wherever it opened (line 1 of a fresh tab), which is
  // not a place anyone was.
  function landOn(vw: EditorView, range: { from: number; to: number }, record = true) {
    // A jump inside this file still counts for Go Back.
    if (record && gitPath) pushNav(caretOf(gitPath, vw));
    vw.dispatch({
      selection: EditorSelection.single(range.from, range.to),
      effects: [
        EditorView.scrollIntoView(range.from, { y: 'center' }),
        setNavFlash.of(range),
      ],
    });
    vw.focus();
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      try { vw.dispatch({ effects: setNavFlash.of(null) }); } catch { /* view gone */ }
    }, 1400);
  }

  // Mod+click on a declaration's own name: the next reference to it in this
  // file after the click, wrapping to the first. With none here but some in
  // other files, the References peek opens instead. False when the server has
  // nothing, so the caller lands on the definition as before.
  async function nextReference(vw: EditorView, pos: number, w: { from: number; to: number }, word: string, def: LspLoc): Promise<boolean> {
    const ls = lsp;
    if (!ls) return false;
    let locs: LspLoc[];
    // The click is waiting on this: the definition lookup's short budget, not
    // the one a whole-project references search gets.
    try { locs = await lspReferences(ls.conn, ls.uri, vw, pos, QUICK_MS); } catch { return false; }
    if (view !== vw) return true;
    const doc = vw.state.doc;
    const here = locs
      .filter((l) => l.path === gitPath && l.line <= doc.lines)
      .map((l) => {
        const ln = doc.line(l.line);
        const from = Math.min(ln.from + l.col, ln.to);
        return { from, to: l.endLine === l.line ? Math.min(ln.from + l.endCol, ln.to) : from };
      })
      .filter((r) => !(r.from <= w.to && w.from <= r.to))
      .sort((a, b) => a.from - b.from);
    if (here.length) {
      landOn(vw, here.find((r) => r.from > w.to) ?? here[0]);
      return true;
    }
    if (withDefinition(locs, def).length > 1) {
      void openPeek(word, pos, async () => locs, undefined, async () => def);
      return true;
    }
    return false;
  }

  // The import statement that brings `word` into this file, if there is one.
  // A workspace-wide declaration scan is a guess; an import is a fact, and in
  // a tree carrying worktrees or vendored copies the guess routinely resolves
  // to the wrong copy. Both clause forms allow newlines inside the binding
  // list, because a named-import block is commonly wrapped across lines.
  const IMPORT_CLAUSE = /(?:^|[\n;])\s*import\s+([^;'"]*?)\s*from\s*['"]([^'"\n]+)['"]/g;
  const REQUIRE_CLAUSE = /(?:^|[\n;])\s*(?:const|let|var)\s+([^=;]+?)\s*=\s*require\(\s*['"]([^'"\n]+)['"]\s*\)/g;

  function importSpecFor(head: string, word: string): string | null {
    const bound = new RegExp(`(?:^|[^\\w$.])${word}(?![\\w$])`);
    for (const re of [IMPORT_CLAUSE, REQUIRE_CLAUSE]) {
      re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(head)) !== null) {
        // `X as Y` binds Y locally, and the clause carries both — matching
        // either is right, since both name this module.
        if (bound.test(m[1])) return m[2];
      }
    }
    return null;
  }

  // dbt ref/source/macro through the engine's index; with dbt stopped (or a model the index has not
  // seen yet) ref('name') still opens the file named after the model.
  async function dbtTarget(vw: EditorView, pos: number) {
    const dt = dbtIdx ? await dbtDefinitionAt(gitPath, vw.state, pos) : null;
    return dt ?? (dbtJinja && !gitPath.startsWith('/') ? await dbtRefFile(vw.state, pos, searchScope()) : null);
  }

  // The language server's answer for go to definition and peek. A slow or
  // starting server is waited on (up to PATIENT_MS, with a status) before the
  // caller guesses, and a newer click ends the wait (`stale` in the result:
  // show nothing). `note` says why there is no hit, since an empty answer, a
  // timeout and a server still starting call for different next steps; `stop`
  // means do not guess at all. A server attached to this file that gives no
  // answer always stops: it knows the file, so a root-wide name match (`from`
  // in Python landing in some markdown file) is noise, never a definition.
  async function serverDefinition(
    vw: EditorView, pos: number, stale: () => boolean,
  ): Promise<{ hit: LspLoc | null; note: string; stop: boolean; stale: boolean }> {
    const out = (hit: LspLoc | null, note = '', stop = false) => ({ hit, note, stop, stale: stale() });
    let ls = lsp;
    if (!ls && gitPath && lspPendingFor(gitPath)) {
      showNotice('Waiting for the language server…', PATIENT_MS);
      ls = await attachedLsp(PATIENT_MS, stale);
      if (stale()) return out(null);
      if (!ls) {
        // A guess for Python while its server starts lands in the wrong
        // exercise's file more often than not; say so and stop.
        if (/\.pyi?$/i.test(gitPath)) return out(null, 'the language server is still starting, try again in a moment', true);
        return out(null, 'language server still starting');
      }
    }
    if (!ls) return out(null);
    try {
      const hit = (await lspDefinition(ls.conn, ls.uri, vw, pos, {
        totalMs: PATIENT_MS,
        onSlow: () => { if (stale()) return false; showNotice('Waiting for the language server…', PATIENT_MS); return true; },
      }))[0] ?? null;
      if (!stale() && notice.startsWith('Waiting for the language server')) showNotice('');
      return out(hit, hit ? '' : 'the language server found no definition', !hit);
    } catch (e) {
      return out(null, e instanceof LspTimeout ? 'the language server did not answer in time' : 'the language server is not connected', true);
    }
  }

  // Resolution order, cheapest and most certain first: a declaration in this
  // very file, then the module this file imports the name from, then a
  // workspace-wide scan for anything shaped like a declaration.
  async function goToDefinition(vw: EditorView, pos: number) {
    const w = vw.state.wordAt(pos);
    if (!w) return;
    const word = vw.state.sliceDoc(w.from, w.to);
    if (!/^[A-Za-z_$][\w$]*$/.test(word)) return;
    // Navigating away ends an open peek, as in VS Code.
    closePeek(vw);

    // dbt ref/source/macro: the engine's symbol index answers first.
    const dt = await dbtTarget(vw, pos);
    if (dt) {
      window.dispatchEvent(new CustomEvent('gmd:open-request', { detail: { kind: 'file', path: dt.path, line: dt.line, word: dt.word ?? word } }));
      return;
    }
    // A running language server knows; everything below is a guess.
    const click = ++defClick;
    const stale = () => click !== defClick || view !== vw;
    const asked = await serverDefinition(vw, pos, stale);
    if (asked.stale) return;
    if (asked.stop) { showNotice(`No definition found for “${word}” (${asked.note})`); return; }
    const lspNote = asked.note;
    const hit = asked.hit;
    if (hit) {
      if (isThisFile(hit.path)) {
        const ln = vw.state.doc.line(Math.min(hit.line, vw.state.doc.lines));
        const from = Math.min(ln.from + hit.col, ln.to);
        const to = hit.endLine === hit.line ? Math.min(ln.from + hit.endCol, ln.to) : from;
        // Already on the definition: go on to the symbol's next use in
        // this file instead, VS Code's alternativeDefinitionCommand.
        if (from <= w.to && w.from <= Math.max(from, to) && await nextReference(vw, pos, w, word, hit)) return;
        landOn(vw, { from, to });
      } else {
        window.dispatchEvent(new CustomEvent('gmd:open-request', {
          detail: { kind: 'file', path: hit.path, line: hit.line, word },
        }));
      }
      return;
    }

    const here = localDef(outlineNodes, word, vw.state, pos);
    if (here) {
      const at = findSymbol(vw.state, word, vw.state.doc.lineAt(here.from).number);
      landOn(vw, at ?? { from: here.from, to: here.from });
      return;
    }

    // Imports live at the top of a file by construction; scanning the whole
    // buffer for them would be paying for the tail of a 10k-line file on every
    // click.
    const doc = vw.state.doc;
    const spec = gitPath ? importSpecFor(doc.sliceString(0, Math.min(doc.length, 20000)), word) : null;
    if (spec) {
      try {
        const r = await fetch(
          `/api/resolveimport?spec=${encodeURIComponent(spec)}&from=${encodeURIComponent(gitPath)}`,
        );
        const j = (await r.json()) as { path?: string | null };
        if (j.path) {
          window.dispatchEvent(new CustomEvent('gmd:open-request', {
            detail: { kind: 'file', path: j.path, word },
          }));
          return;
        }
      } catch { /* an unreachable resolver is not a reason to give up */ }
    }

    // The root-wide name search below is for names, not prose or syntax.
    const why = unguessableReason(vw.state, pos, word);
    if (why) {
      showNotice(`No definition found for “${word}” (${why})`);
      return;
    }
    try {
      // Without the scope the server defaults to its own root, which on a root
      // holding several checkouts answers with definitions from projects that
      // are not even open.
      const r = await fetch(
        `/api/defs?name=${encodeURIComponent(word)}&path=${encodeURIComponent(searchScope())}${dbtJinja ? '&prefer=jinja' : ''}`,
      );
      const j = (await r.json()) as { hits?: { path: string; line: number }[]; error?: string };
      // Only files of this file's language can define what it names.
      const hits = (j.hits ?? []).filter((h) => sameLanguageFamily(gitPath, h.path));
      if (!hits.length) {
        // Each reason reads differently: an empty answer, a timeout and a
        // server still starting call for different next steps.
        showNotice(j.error ? `Definition lookup: ${j.error}` : `No definition found for “${word}”${lspNote ? ` (${lspNote})` : ''}`);
        return;
      }
      window.dispatchEvent(new CustomEvent('gmd:open-request', {
        detail: { kind: 'file', path: hits[0].path, line: hits[0].line, word },
      }));
      // Opening the first and saying so beats a picker for the common case of
      // one real definition plus a re-export.
      if (hits.length > 1) showNotice(`${hits.length} candidates for “${word}” — opened the first`);
    } catch {
      showNotice('Definition lookup failed');
    }
  }

  // --- language server ---------------------------------------------------------
  // Opt-in: a tab only gets a client when a server the user started covers its
  // file. Hover, completion and diagnostics ride in through the compartment;
  // definition, peek and references are asked for explicitly below.
  const lspCompartment = new Compartment();
  let lsp: { conn: Conn; uri: string } | null = null;
  let lspKey = '';
  let lspView: EditorView | null = null;
  let lspSeq = 0;

  async function syncLsp() {
    const vw = untrack(() => view);
    const p = untrack(() => gitPath);
    if (!vw) return;
    if (vw !== lspView) { lspView = vw; lspKey = ''; lsp = null; }
    const seq = ++lspSeq;
    // Read-only and untitled tabs have nothing a server should be told about.
    const got = untrack(() => readOnly) || !p ? null : await lspFor(p).catch(() => null);
    if (seq !== lspSeq || untrack(() => view) !== vw) return;
    const key = got ? `${got.conn.entry.id}\u0000${got.uri}` : '';
    if (key === lspKey) return;
    lspKey = key;
    const dropped = lsp !== null;
    lsp = got ? { conn: got.conn, uri: got.uri } : null;
    const conn = got?.conn;
    vw.dispatch({
      effects: lspCompartment.reconfigure(got && conn ? [
        got.extension,
        lensCompartment.of(lensFor(untrack(() => setting<boolean>('editor.codeLens')) !== false)),
      ] : []),
    });
    // The lint state lives outside the compartment, so emptying it leaves the
    // last squiggles behind, and inline blame keeps hiding on their lines.
    if (dropped) vw.dispatch(setDiagnostics(vw.state, []));
  }

  // The reference rows sit in their own slot inside the server's, so
  // editor.codeLens turns them on and off without restarting the rest.
  const lensCompartment = new Compartment();
  function lensFor(on: boolean) {
    if (!on || !lsp) return [];
    // The lens opens exactly the entries it counted.
    return referencesLens({ conn: lsp.conn, uri: lsp.uri, open: (v, at, name, locs) => void openPeek(name, at, async () => locs, v) });
  }
  $effect(() => {
    const on = setting<boolean>('editor.codeLens') !== false;
    const vw = untrack(() => view);
    if (!vw || !lsp || !lensCompartment.get(vw.state)) return;
    vw.dispatch({ effects: lensCompartment.reconfigure(lensFor(on)) });
  });

  $effect(() => {
    void gitPath;
    if (!view) return;
    void syncLsp();
  });
  $effect(() => onLspChange(() => void syncLsp()));

  // dbt language features (definition, hover, diagnostics) while the engine is ready.
  const dbtLangCompartment = new Compartment();
  // Rainbow CSV: column colours, column hover and the pinned header line for
  // a .csv/.tsv file, or any tab whose language is CSV or TSV (an untitled
  // buffer picked or detected as one); empty for anything else.
  const csvCompartment = new Compartment();
  let csvConsoleOpen = $state(false);
  $effect(() => {
    const d = csvDelim;
    const vw = view;
    if (!vw) return;
    untrack(() => vw.dispatch({ effects: csvCompartment.reconfigure(d ? rainbowCsv(d) : []) }));
  });
  function csvRewrite(kind: 'align' | 'shrink') {
    const vw = view;
    const d = csvDelim;
    if (!vw || !d || readOnly) return;
    const text = vw.state.doc.toString();
    const r = kind === 'align' ? alignText(text, d) : { text: shrinkText(text, d) };
    if ('error' in r) { showNotice(r.error); return; }
    if (r.text === text) { showNotice(kind === 'align' ? 'Already aligned' : 'Nothing to shrink'); return; }
    vw.dispatch({ changes: { from: 0, to: vw.state.doc.length, insert: r.text }, userEvent: 'input.csv-' + kind });
  }
  $effect(() => {
    const on = (e: Event) => {
      const det = (e as CustomEvent<{ viewKey?: string; action?: string }>).detail;
      if (!det || det.viewKey !== viewKey || !untrack(() => csvDelim)) return;
      if (det.action === 'align' || det.action === 'shrink') csvRewrite(det.action);
      else if (det.action === 'query') csvConsoleOpen = true;
    };
    window.addEventListener('gmd:csv', on);
    return () => window.removeEventListener('gmd:csv', on);
  });
  $effect(() => {
    const on = dbtIdx;
    const lens = dbtSql;
    const jinja = dbtJinja;
    const p = gitPath;
    const vw = view;
    if (!vw) return;
    // Built-in cards (ref, this, is_incremental, ...) need no engine: any .sql of a dbt project.
    vw.dispatch({ effects: dbtLangCompartment.reconfigure([jinja ? dbtBuiltinHover() : [], on ? [dbtLanguage(p), lens ? cteLens(previewCte) : []] : []]) });
    if (!on) untrack(() => { if (!lsp) vw.dispatch(setDiagnostics(vw.state, [])); });
  });

  // Whether the editor on screen refuses edits, for the badge in the header.
  let locked = $state(false);

  // An editable file tab shares its text with any peek showing the same file.
  const shareCompartment = new Compartment();
  $effect(() => {
    const p = gitPath;
    const ro = readOnly;
    const vw = view;
    if (!vw) return;
    vw.dispatch({ effects: shareCompartment.reconfigure(p && !ro ? shareDoc(p, 'main') : []) });
  });

  // Where the symbol at `pos` is defined: the server first (waited on as for
  // go to definition), then a declaration in this file, then the first
  // workspace-wide guess. `stale` means a newer click took over; `note` is why
  // the server gave nothing, for the "not found" notice.
  async function definitionTarget(
    vw: EditorView, pos: number,
  ): Promise<{ hit: { path: string; line: number } | null; note: string; stale: boolean }> {
    const dt = await dbtTarget(vw, pos);
    if (dt) return { hit: dt, note: '', stale: false };
    const click = ++defClick;
    const stale = () => click !== defClick || view !== vw;
    const asked = await serverDefinition(vw, pos, stale);
    if (asked.stale) return { hit: null, note: '', stale: true };
    if (asked.hit) return { hit: { path: asked.hit.path, line: asked.hit.line }, note: '', stale: false };
    if (asked.stop) return { hit: null, note: `No definition found (${asked.note})`, stale: false };
    const none = { hit: null, note: asked.note ? `No definition found (${asked.note})` : 'No definition found', stale: false };
    const w = vw.state.wordAt(pos);
    if (!w) return none;
    const word = vw.state.sliceDoc(w.from, w.to);
    const here = localDef(outlineNodes, word, vw.state, pos);
    if (here) return { hit: { path: gitPath, line: vw.state.doc.lineAt(here.from).number }, note: '', stale: false };
    if (!gitPath) return none;
    // Same rules as go to definition's guess: names only, same language only.
    const why = unguessableReason(vw.state, pos, word);
    if (why) return { hit: null, note: `No definition found for “${word}” (${why})`, stale: false };
    try {
      const r = await fetch(
        `/api/defs?name=${encodeURIComponent(word)}&path=${encodeURIComponent(searchScope())}${dbtJinja ? '&prefer=jinja' : ''}`,
      );
      const j = (await r.json()) as { hits?: { path: string; line: number }[] };
      const h = j.hits?.find((x) => sameLanguageFamily(gitPath, x.path));
      if (stale()) return { hit: null, note: '', stale: true };
      return h ? { hit: { path: h.path, line: h.line }, note: '', stale: false } : none;
    } catch {
      return none;
    }
  }

  // True when `pos` sits on, or right after, a run of identifier characters.
  function identifierAt(vw: EditorView, pos: number): boolean {
    const isId = (c: string) => /[\w$]/.test(c);
    return isId(vw.state.sliceDoc(pos, pos + 1)) || (pos > 0 && isId(vw.state.sliceDoc(pos - 1, pos)));
  }

  async function peekDefinition(vw: EditorView, pos: number) {
    const found = await definitionTarget(vw, pos);
    if (found.stale) return;
    const t = found.hit;
    if (!t) { showNotice(found.note); return; }
    const w = vw.state.wordAt(pos);
    showPeek(vw, pos, {
      kind: 'def',
      name: w ? vw.state.sliceDoc(w.from, w.to) : '',
      hits: [{ path: t.path, line: t.line, text: '' }],
      here: gitPath,
      theme: isDark ? darkBundle : lightBundle,
    });
  }

  // Find All References, Peek References: the language server only, with the
  // declaration included. A name match is not a reference, so there is no
  // text-search fallback; without a server the user is told why.
  function findReferences(vw: EditorView, pos: number) {
    const w = vw.state.wordAt(pos);
    if (!w) return;
    const name = vw.state.sliceDoc(w.from, w.to);
    const ls = lsp;
    if (!ls) { showNotice('Find All References needs a language server for this file'); return; }
    void openPeek(name, pos, () => lspReferences(ls.conn, ls.uri, vw, pos), undefined,
      async () => (await lspDefinition(ls.conn, ls.uri, vw, pos))[0] ?? null);
  }

  // Right-click menu. Positioned in viewport coordinates, so it sits wherever
  // the click was regardless of how the tab is laid out.
  // `lsp` and `lines` decide which groups show: the language-server actions
  // need a server, the copy actions need a selection (and a saved file).
  // `view` and `path` name the editor it was opened in: this tab's, or a peek's.
  // `run` is set for a peek, which does the language-server actions itself.
  let ctxMenu = $state<{
    x: number; y: number; pos: number; lsp: boolean; lines: [number, number] | null;
    view: EditorView; path: string; run?: PeekMenu['run'];
  } | null>(null);

  $effect(() => {
    const el = host;
    if (!el) return;
    const on = (e: Event) => {
      const m = (e as CustomEvent<PeekMenu>).detail;
      if (!m.run && !m.inSel) return;
      e.preventDefault();
      const lines = m.inSel ? selectedLineSpan(m.view.state.doc, m.view.state.selection.ranges) : null;
      ctxMenu = { x: m.x, y: m.y, pos: m.pos, lsp: !!m.run, lines, view: m.view, path: m.path, run: m.run };
    };
    el.addEventListener(PEEK_MENU, on);
    return () => el.removeEventListener(PEEK_MENU, on);
  });

  function ctxRun(act: 'def' | 'peek' | 'refs') {
    const m = ctxMenu;
    ctxMenu = null;
    if (!m) return;
    const vw = m.view;
    if (m.run) m.run(act);
    else if (act === 'def') void goToDefinition(vw, m.pos);
    else if (act === 'peek') void peekDefinition(vw, m.pos);
    else findReferences(vw, m.pos);
    vw.focus();
  }

  // Copy the selected lines as a link (the explorer's Copy link plus &line=),
  // or as context (the explorer's Copy as context, holding only those lines).
  // Multiple selections copy the span from the first selected line to the
  // last. Whole lines always: a selection starting mid-line takes the line.
  async function copyLines(kind: 'text' | 'link' | 'context') {
    const m = ctxMenu;
    ctxMenu = null;
    if (!m) return;
    const vw = m.view;
    const path = m.path;
    vw.focus();
    const st = vw.state;
    if (kind === 'text') {
      await toClipboard(st.selection.ranges.filter((r) => !r.empty).map((r) => st.sliceDoc(r.from, r.to)).join(st.lineBreak));
      return;
    }
    const span = m.lines;
    if (!span || !path) return;
    const ws = folder.replace(/\/+$/, '');
    const rel = ws && path.startsWith(ws + '/') ? path.slice(ws.length + 1) : path;
    const url = ideLink(ws, rel, { lines: span });
    const label = span[0] === span[1] ? `line ${span[0]}` : `lines ${span[0]}-${span[1]}`;
    if (kind === 'link') {
      await toClipboard(url);
      info(`Copied link to ${label}.`, { key: 'editor-copy', timeout: 3000 });
      return;
    }
    const body = st.sliceDoc(st.doc.line(span[0]).from, st.doc.line(span[1]).to);
    const src = absPath(await serverRoot(), path);
    await toClipboard(contextPayload(src, body, { lines: span[0] === span[1] ? `${span[0]}` : `${span[0]}-${span[1]}`, url }));
    info(`Copied ${label} as context.`, { key: 'editor-copy', timeout: 3000 });
  }

  $effect(() => {
    if (!ctxMenu) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent && e.key !== 'Escape') return;
      if (e.type === 'mousedown' && (e.target as Element | null)?.closest?.('.ctx-menu')) return;
      // This Escape is for the menu: the peek under it stays open.
      if (e instanceof KeyboardEvent) { e.preventDefault(); e.stopPropagation(); }
      ctxMenu = null;
    };
    window.addEventListener('mousedown', close, true);
    window.addEventListener('keydown', close, true);
    window.addEventListener('blur', close);
    return () => {
      window.removeEventListener('mousedown', close, true);
      window.removeEventListener('keydown', close, true);
      window.removeEventListener('blur', close);
    };
  });

  function gotoCrumb(n: OutlineNode) {
    const vw = view;
    if (!vw) return;
    vw.dispatch({ selection: EditorSelection.cursor(n.from), scrollIntoView: true });
    vw.focus();
  }

  // The shell asks for a fresh push whenever the active tab changes.
  $effect(() => {
    const on = () => {
      const vw = view;
      if (vw) pushOutline(vw);
    };
    window.addEventListener('gmd:outline-request', on);
    // A tab replaced within the 200 ms debounce must not publish its outline
    // afterwards: it would read props of a destroyed component, and could
    // overwrite the sidebar outline of the tab that replaced it.
    return () => {
      window.removeEventListener('gmd:outline-request', on);
      clearTimeout(outlineTimer);
    };
  });

  // Palette toggle for the value cloak. Lives on a window event because a code
  // tab has no toolbar of its own to hang a button from.
  $effect(() => {
    const on = () => {
      const vw = view;
      if (!vw) return;
      const current = vw.state.field(cloakState, false)?.on ?? false;
      vw.dispatch({ effects: setCloak.of(!current) });
    };
    window.addEventListener('gmd:toggle-cloak', on);
    return () => window.removeEventListener('gmd:toggle-cloak', on);
  });

  // Format Document. A refusal (wrong language, unparseable buffer) is
  // surfaced as a notice rather than thrown, so the chord never looks dead.
  let notice = $state('');
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  function showNotice(msg: string, ms = 3000) {
    notice = msg;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { notice = ''; }, ms);
  }

  // Bumped by every go to definition / peek, so a wait for a slow server is
  // dropped once the user has clicked somewhere else.
  let defClick = 0;

  // The tab's server once it is attached and connected (syncLsp sets `lsp`
  // when the start lands), or null after `ms` or once `stale` says stop.
  async function attachedLsp(ms: number, stale: () => boolean): Promise<{ conn: Conn; uri: string } | null> {
    const until = Date.now() + ms;
    while (Date.now() < until && !stale()) {
      const ls = lsp;
      if (ls?.conn.client.connected) return ls;
      await new Promise((r) => setTimeout(r, 250));
    }
    return null;
  }

  function formatDocument(vw: EditorView): boolean {
    // Nothing to format in a frozen buffer (a library file, a commit's copy).
    if (vw.state.readOnly) return true;
    // A language server that formats this file wins, as in VS Code; the
    // built-in JSON formatter is the fallback when none does.
    if (formatViaServer(vw)) return true;
    const before = vw.state.doc.toString();
    const outcome = formatDocumentText(before, filename);
    if (!outcome.ok) { showNotice(outcome.message); return true; }
    if (outcome.text === before) { showNotice('Already formatted'); return true; }
    // Reindenting shifts every offset in the document, so the cursor is
    // restored by line number instead — the closest thing to "where you
    // were" that survives a whole-document replace.
    const line = vw.state.doc.lineAt(vw.state.selection.main.head).number;
    vw.dispatch({ changes: { from: 0, to: vw.state.doc.length, insert: outcome.text } });
    const doc = vw.state.doc;
    const at = doc.line(Math.min(line, doc.lines));
    vw.dispatch({ selection: EditorSelection.cursor(at.from), scrollIntoView: true });
    return true;
  }

  // editor.codeActionsOnSave and editor.formatOnSave, run by saveTab before
  // it writes. One editor answers per file even when it is split.
  $effect(() => {
    const on = (ev: Event) => {
      const d = (ev as CustomEvent<BeforeSave>).detail;
      const vw = view;
      if (!d || d.claimed || !vw || readOnly || d.path !== gitPath) return;
      const lang = languageIdFor(gitPath);
      const format = !!lsp && editorSetting('editor.formatOnSave', lang) === true;
      const actions = lsp ? codeActionsOnSave(editorSetting('editor.codeActionsOnSave', lang)) : [];
      // files.trimTrailingWhitespace and friends run last, after the language
      // server has had its say, and need no server.
      const trim = () => {
        const changes = saveTrims(vw, lang).sort((a, b) => a.from - b.from);
        if (changes.length) vw.dispatch({ changes, userEvent: 'input.save' });
      };
      d.claimed = true;
      if (!format && !actions.length) { trim(); return; }
      d.waits.push(runSaveParticipants(vw, { actions, format, signal: d.signal }).then(() => { if (!d.signal.aborted) trim(); }));
    };
    window.addEventListener('gmd:before-save', on);
    return () => window.removeEventListener('gmd:before-save', on);
  });

  // Same command, reached from the palette instead of the keyboard.
  $effect(() => {
    const on = () => {
      const vw = view;
      if (vw) formatDocument(vw);
    };
    window.addEventListener('gmd:format-document', on);
    return () => window.removeEventListener('gmd:format-document', on);
  });

  // Same command, reached from the palette instead of the keyboard.
  $effect(() => {
    const on = () => {
      const vw = view;
      if (vw) selectAllOccurrences(vw);
    };
    window.addEventListener('gmd:select-all-occurrences', on);
    return () => window.removeEventListener('gmd:select-all-occurrences', on);
  });

  const languageCompartment = new Compartment();
  const themeCompartment = new Compartment();
  const wrapCompartment = new Compartment();
  const markCompartment = new Compartment();
  const gutterCompartment = new Compartment();
  const prefsCompartment = new Compartment();
  const indentCompartment = new Compartment();
  const stickyCompartment = new Compartment();

  // settings.json changes reach an open editor here: every setting() read
  // below is reactive, so an edit to the file or the Settings tab
  // reconfigures just these slots, keeping the text, undo and scroll.
  $effect(() => {
    const lang = languageIdFor(gitPath);
    const gut = gutterExtensions();
    const prefs = prefsExtensions(lang);
    const sticky = stickyExtensions();
    const vw = untrack(() => view);
    if (!vw) return;
    vw.dispatch({ effects: [
      gutterCompartment.reconfigure(gut),
      prefsCompartment.reconfigure(prefs),
      stickyCompartment.reconfigure(sticky),
      indentCompartment.reconfigure(indentExtensions(lang, vw.state.doc)),
    ] });
  });

  // Word wrap belongs to the tab, falling back to the app-wide preference for a
  // tab nobody has toggled yet. Alt/Opt+Z here settles every pane of THIS tab
  // and leaves the others alone, and the choice survives a reload. `applied` is
  // what this editor last reconfigured to, so the effect below ignores the echo
  // of our own toggle.
  let appliedWrap = untrack(() => wrapFor(viewKey));

  function toggleWrap(vw: EditorView) {
    toggleWrapFor(viewKey);
    appliedWrap = wrapFor(viewKey);
    vw.dispatch({ effects: wrapCompartment.reconfigure(appliedWrap ? EditorView.lineWrapping : []) });
  }

  const PLAIN = PLAIN_TEXT;
  const languageNames = [PLAIN, ...LANGS.map((l) => l.name).sort((a, b) => a.localeCompare(b))];
  let selectedLanguage = $state(PLAIN);
  // Rainbow CSV's delimiter; declared here, below the language it reads.
  let csvDelim = $derived(csvDelimiterFor(filename ?? '') ?? (selectedLanguage === 'CSV' ? ',' : selectedLanguage === 'TSV' ? '\t' : null));

  const lightTheme = EditorView.theme({}, { dark: false });

  // Chrome and token colours both live in monokai-dimmed.ts, shared with the
  // markdown pane. Without an explicit syntaxHighlighting() extension
  // CodeMirror parses but never paints — basicSetup normally supplies one,
  // and this hand-rolled setup has to as well; the bundle carries it.
  const darkBundle = monokaiCodeBundle;
  const lightBundle = [lightTheme, syntaxHighlighting(defaultHighlightStyle, { fallback: true })];

  // Shell is dark-by-default (VS Code-like); only the markdown cockpit keeps
  // system-based theming. Compartment retained for a future theme setting.
  let isDark = $state(true);

  // Find-box visibility mirrored out of CodeMirror state: the language picker
  // and the find box both want the top-right corner, so the picker steps aside
  // while the box is up. Written from the update listener, read only by markup.
  let searchOpen = $state(false);

  // Overview ruler lanes this editor adds to the built-in ones (git changes,
  // find matches, selections, diagnostics). Plain closures, so the creation
  // effect keeps its zero-reactive-reads discipline.
  const rulerExtra: RulerSource[] = [
    wordSource,
    (st) => {
      const len = st.doc.length;
      return untrack(() => marks)
        .filter((m) => m.from <= len)
        .map((m) => ({ from: m.from, to: Math.min(m.to, len), lane: 'right' as const, color: RULER_COLORS.conflict }));
    },
  ];

  // The Change Language Mode list (hosted by the shell's quick open) answers
  // with `gmd:set-language`: a language name pins it, null is Auto Detect.
  // Both only write the view state; the resolver effect below re-applies the
  // grammar and re-feeds the outline.
  function pinLanguage(name: string) {
    if (!viewKey || !languageNames.includes(name)) return;
    pinLangFor(viewKey, name);
  }

  function unpinLanguage() {
    if (viewKey) unpinLangFor(viewKey);
  }

  $effect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent<{ viewKey?: string; lang?: string | null }>).detail;
      if (!d || !viewKey || d.viewKey !== viewKey) return;
      if (d.lang === null) unpinLanguage();
      else if (typeof d.lang === 'string') pinLanguage(d.lang);
    };
    window.addEventListener('gmd:set-language', on);
    return () => window.removeEventListener('gmd:set-language', on);
  });

  async function applyLanguage(name: string) {
    if (!view) return;
    if (name === PLAIN) {
      view.dispatch({ effects: languageCompartment.reconfigure([]) });
      return;
    }
    const desc = LANGS.find((l) => l.name === name);
    if (!desc) return;
    const support = await desc.load();
    // Re-check the picker hasn't moved on while the grammar was loading.
    if (view && selectedLanguage === name) {
      view.dispatch({ effects: languageCompartment.reconfigure(support) });
    }
  }

  // The committed version of this file, as the gutter measures against. Null
  // means "no diff": untracked, binary, or not in a repository at all.
  let originalText: string | null = null;

  async function loadOriginal() {
    const vw = untrack(() => view);
    const p = gitPath;
    if (!vw) return;
    let text: string | null = null;
    let source = 'index';
    if (p) {
      try {
        const r = await fetch(`/api/git/show?path=${encodeURIComponent(p)}`);
        const d = await r.json();
        if (r.ok && d.tracked && !d.binary) {
          text = d.content as string;
          source = d.source ?? 'index';
        }
      } catch {
        return; // offline or mid-restart: the next refresh tries again
      }
    }
    // The tab may have been pointed somewhere else while this was in flight.
    if (untrack(() => view) !== vw || gitPath !== p) return;
    // Reconfiguring rebuilds the chunk model from scratch, which closes every
    // open peek panel — so an unchanged original is left alone. This is what
    // makes the refresh on window focus invisible.
    if (text === originalText) return;
    originalText = text;
    vw.dispatch({
      effects: diffCompartment.reconfigure(
        text === null ? [] : [originalSource.of(source), changeGutter, unifiedMergeView(mergeOff(text))],
      ),
    });
  }

  // CodeMirror splits on every line ending and joins with \n, so a CRLF file
  // read back with doc.toString() never equals what is on disk and the tab
  // shows as edited the moment it opens. The file's own ending is kept here
  // and used whenever the text leaves the editor, so it also saves as CRLF.
  const eolOf = (text: string) => (text.includes('\r\n') ? '\r\n' : '\n');
  let eol = eolOf(untrack(() => value));
  const withEol = (doc: Text) => (eol === '\n' ? doc.toString() : doc.sliceString(0, doc.length, eol));

  $effect(() => {
    if (!host) return;
    const initialDoc = untrack(() => value);
    // Captured once: on a rename the old view is torn down after the prop has
    // already moved, and its save has to go under the name it was built with.
    const histKey = untrack(() => historyKey);
    const savedHistory = takeHistory(histKey, initialDoc);

    // Untracked as a whole: the gutter, prefs, indent and sticky builders read
    // settings.json reactively, and a tracked read here rebuilt the view when
    // the settings arrived just after mount. The new view came up without its
    // grammar, since the language effect saw nothing to change. Live settings
    // edits reach the editor through the reconfigure effect further up.
    const frozen = untrack(() => readOnly || frozenLibrary(gitPath));
    locked = frozen;
    const config = untrack(() => ({
      doc: initialDoc,
      extensions: [
        // Read at creation like the document itself: a tab never changes from
        // editable to frozen, it opens as one or the other. A library file a
        // definition jump reached is frozen here rather than through the
        // 'readOnly' prop, which would also cut it off from its language server.
        EditorState.readOnly.of(frozen),
        overviewRuler(rulerExtra),
        // Pinned enclosing scope headers over the top of the text. Its layer
        // stops at the scroller's client width, so the ruler stays uncovered.
        stickyCompartment.of(stickyExtensions()),
        // Before the line numbers on purpose — extension order is gutter
        // order, and blame belongs at the far left where GitLens puts it,
        // outside the numbers rather than between them and the text.
        blameCompartment.of([]),
        inlineCompartment.of([]),
        // Line numbers and fold arrows, from settings.json.
        gutterCompartment.of(gutterExtensions()),
        history(),
        // Line highlight, cursor, brackets, guides, whitespace, rulers.
        prefsCompartment.of(prefsExtensions(untrack(() => languageIdFor(gitPath)))),
        indentCompartment.of(indentExtensions(untrack(() => languageIdFor(gitPath)), EditorState.create({ doc: initialDoc }).doc)),
        // Inert until the filename effect below arms it for a .env file.
        dotenvCloak,
        // Multi-cursor, auto-indent, find box, word highlight: shared with
        // the peek's code pane (lib/editor-core.ts).
        editingCore(),
        // Empty until the file turns out to be tracked, and it carries the
        // change gutter with it — declared here so that gutter lands to the
        // right of the fold arrows and immediately left of the text, where VS
        // Code puts it. Extension order IS gutter order.
        diffCompartment.of([]),
        changePeeks,
        changePeekDecorations,
        navFlashField,
        // Mod+hover underlines a word the server can jump to (Mod+click below).
        defLink(() => lsp),
        // Registers this view as the file's main buffer so a peek showing the
        // same file edits the same text.
        shareCompartment.of([]),
        dbtLangCompartment.of([]),
        csvCompartment.of([]),
        wrapCompartment.of(untrack(() => wrapFor(viewKey)) ? EditorView.lineWrapping : []),
        markCompartment.of([]),
        languageCompartment.of([]),
        // Empty until a running language server covers this file.
        lspCompartment.of([]),
        peekInline,
        themeCompartment.of(untrack(() => isDark) ? darkBundle : lightBundle),
        // Bracket match and find box styling, after the theme compartment on
        // purpose (see lib/editor-core.ts).
        editingTheme,
        EditorView.theme({
          // Host-supplied marks. Faint for every conflict still in the buffer,
          // stronger for the one the merge toolbar is pointing at.
          // Where a go-to-definition landed. Loud enough to find with the eye
          // on arrival, gone before it can be mistaken for a selection.
          '.cm-navFlash': {
            backgroundColor: 'rgba(229, 192, 32, 0.3)',
            outline: '1px solid rgba(229, 192, 32, 0.55)',
            borderRadius: '2px',
          },
          '.cm-conflictBlock': { backgroundColor: 'rgba(229, 133, 32, 0.14)' },
          '.cm-conflictBlockActive': {
            backgroundColor: 'rgba(229, 133, 32, 0.22)',
            boxShadow: 'inset 2px 0 0 rgba(229, 133, 32, 0.7)',
          },
        }),
        // Ahead of the mousedown below: a link outranks go to definition.
        pathLinks({ file: () => gitPath, workspace: () => folder }),
        // The word-wrap key (Alt/Opt+Z by default) is matched on event.code:
        // Firefox on macOS delivers `Ω` as event.key for Alt+Z, so a keymap
        // entry alone never fires.
        // drop/dragover: tab drags carry a custom MIME, but preventDefault here
        // guarantees CodeMirror never treats a tab drag as text insertion.
        EditorView.domEventHandlers({
          mousedown: (event, vw) => {
            if (event.button !== 0 || event.altKey || event.shiftKey) return false;
            if (!event.metaKey && !event.ctrlKey) return false;
            const pos = vw.posAtCoords({ x: event.clientX, y: event.clientY });
            if (pos == null) return false;
            // CodeMirror's own Mod+click adds a second cursor. Claim the event
            // before that runs, or the jump lands with a stray caret behind it.
            event.preventDefault();
            void goToDefinition(vw, pos);
            return true;
          },
          keydown: (event, vw) => {
            // Backup for the shell's word-wrap key (Alt+Z by default), matched
            // on the physical key through the shortcut table.
            if (matchesKey(event, 'editor.action.toggleWordWrap')) {
              event.preventDefault();
              toggleWrap(vw);
              return true;
            }
            // Alt/Opt+X peeks the references inline (Shift+F12 does the same).
            // Matched on event.code for the same reason as KeyZ: macOS Option
            // turns event.key into `≈`. Only taken when the caret is on or just
            // after an identifier, so Opt+X still types `≈` in prose, strings
            // and blank space.
            if (event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && event.code === 'KeyX'
              && identifierAt(vw, vw.state.selection.main.head)) {
              event.preventDefault();
              findReferences(vw, vw.state.selection.main.head);
              return true;
            }
            return false;
          },
          contextmenu: (event, vw) => {
            const pos = vw.posAtCoords({ x: event.clientX, y: event.clientY });
            if (pos == null) return false;
            // A right-click inside the selection keeps it; elsewhere it moves
            // the caret, so the menu acts on the word that was clicked.
            const inSel = vw.state.selection.ranges.some((r) => !r.empty && pos >= r.from && pos <= r.to);
            // Without a language server, and with nothing selected to copy
            // lines from, the browser's own menu (paste, spellcheck) is the
            // more useful one.
            if (!lsp && !inSel) return false;
            event.preventDefault();
            if (!inSel) vw.dispatch({ selection: EditorSelection.cursor(pos) });
            const lines = inSel ? selectedLineSpan(vw.state.doc, vw.state.selection.ranges) : null;
            ctxMenu = { x: event.clientX, y: event.clientY, pos: inSel ? vw.state.selection.main.head : pos, lsp: !!lsp, lines, view: vw, path: gitPath };
            return true;
          },
          dragover: (event) => {
            const ty = event.dataTransfer?.types;
            if (ty && (ty.includes(TAB_DND_MIME) || ty.includes(PATH_DND_MIME))) {
              event.preventDefault();
              return true;
            }
            return false;
          },
          drop: (event) => {
            const ty = event.dataTransfer?.types;
            if (ty && (ty.includes(TAB_DND_MIME) || ty.includes(PATH_DND_MIME))) {
              event.preventDefault();
              return true;
            }
            return false;
          },
        }),
        // No Mod-s here — the shell owns save.
        // This tab's own chords, ahead of the shared set (editingKeymap below)
        // so they win any chord both bind.
        // Rebindable through the shortcut table (keybindings.svelte.ts); the
        // defaults are VS Code's: Alt+F3 / Shift+Alt+F3 open the change peek
        // on the next / previous git change, Shift+Alt+F formats, F12 goes to
        // the definition, Alt+F12 peeks it, Shift+F12 and Shift+Alt+F12 find
        // references.
        rebindableKeymap({
          'editor.action.dirtydiff.next': (vw) => peekChange(vw, 1),
          'editor.action.dirtydiff.previous': (vw) => peekChange(vw, -1),
          'editor.action.formatDocument': formatDocument,
          'editor.action.referenceSearch.trigger': (vw) => { findReferences(vw, vw.state.selection.main.head); return true; },
          'editor.action.peekDefinition': (vw) => { void peekDefinition(vw, vw.state.selection.main.head); return true; },
          'editor.action.revealDefinition': (vw) => { void goToDefinition(vw, vw.state.selection.main.head); return true; },
        }),
        // Fixed: Escape closes the change peek before defaultKeymap's Escape
        // collapses the selection.
        keymap.of([{ key: 'Escape', run: closeChangePeeks }]),
        // Expand / shrink selection, select all occurrences, Tab indent, the
        // defaults, undo, find and fold: shared with the peek's code pane.
        editingKeymap(),
        EditorView.updateListener.of((u) => {
          if (u.docChanged) {
            value = withEol(u.state.doc);
            pushOutline(u.view);
            scheduleDetect();
          }
          if (
            u.docChanged || u.selectionSet || u.viewportChanged || u.geometryChanged ||
            u.transactions.some((tr) => tr.effects.length > 0)
          ) {
            searchOpen = searchPanelOpen(u.state);
            syncCrumbs(u.view);
          }
        }),
        EditorView.theme({
          '&': { height: '100%' },
          '.cm-scroller': {
            fontFamily: 'var(--gmd-editor-font-family, ui-monospace, "SF Mono", Menlo, monospace)',
            fontSize: 'var(--gmd-editor-font-size, 14px)',
            lineHeight: 'var(--gmd-editor-line-height, 1.4)',
            overflow: 'auto',
          },
          // The find box's floating layout lives in editingTheme (lib/editor-core.ts).
        }),
        // Change gutter + peek panel. In the editor theme rather than the
        // component stylesheet because every element it targets is rendered by
        // CodeMirror, including the widget's own DOM.
        EditorView.theme({
          // The one piece of @codemirror/merge's presentation that cannot be
          // switched off by configuration. The peek panel replaces it, on
          // demand, instead of every deleted chunk being permanently on screen.
          '.cm-deletedChunk': { display: 'none' },
          '.gmd-blame-gutter': {
            padding: '0 6px 0 4px',
            fontSize: '90%',
            whiteSpace: 'pre',
            userSelect: 'none',
            borderRight: '1px solid rgba(128, 128, 128, 0.25)',
          },
          '.gmd-blame': {
            display: 'inline-block',
            // Fixed rather than content-sized: the column is then the same
            // width in every file, and one unusually long name cannot push the
            // text of a whole document sideways.
            minWidth: '20ch',
            maxWidth: '20ch',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            verticalAlign: 'bottom',
            color: '#767676',
            cursor: 'default',
          },
          '.gmd-blame-new': { color: '#e2c08d' },
          '.gmd-blame-inline': {
            color: '#6a6a6a',
            fontStyle: 'italic',
            whiteSpace: 'pre',
            cursor: 'default',
            userSelect: 'none',
          },
          // Wider than the 3px bar it draws: a 3px click target is pixel-sniping.
          '.gmd-change-gutter': { width: '10px', cursor: 'pointer' },
          '.gmd-change-gutter .cm-gutterElement': { position: 'relative' },
          '.gmd-chg': { boxShadow: 'inset 3px 0 0 0 currentColor' },
          '.gmd-chg-mod': { color: '#1b81a8' },
          '.gmd-chg-add': { color: '#487e02' },
          // A deletion occupies no line of this document, so it gets a stub at
          // the top edge of the line that closed over it, not a full-height bar.
          '.gmd-chg-del': { color: 'transparent' },
          '.gmd-chg-del::before': {
            content: '""',
            position: 'absolute',
            left: '0',
            top: '0',
            width: '3px',
            height: '7px',
            background: '#f14c4c',
          },
          // Framed like the references peek (lib/lsp/peek.ts): spans the visible
          // width beside the gutter, top and bottom borders only, and no
          // vertical margin, since CodeMirror measures a block widget by its
          // border box and a margin would push every line below off its number.
          // The border takes the colour of the change it belongs to.
          '.gmd-peek': {
            position: 'sticky',
            left: 'var(--gmd-peek-left, 0)',
            width: 'var(--gmd-peek-w, 100%)',
            boxSizing: 'border-box',
            borderTop: '2px solid #1b81a8',
            borderBottom: '2px solid #1b81a8',
            background: '#252526',
            whiteSpace: 'normal',
            cursor: 'default',
          },
          '.gmd-peek-add': { borderColor: '#487e02' },
          '.gmd-peek-del': { borderColor: '#f14c4c' },
          '.gmd-peek-bar': {
            display: 'flex',
            alignItems: 'center',
            gap: '4px',
            padding: '2px 8px 2px 12px',
            background: '#1f2a36',
            borderBottom: '1px solid #2b3b4f',
            color: '#cccccc',
            fontFamily: 'system-ui, sans-serif',
            fontSize: '13px',
            whiteSpace: 'nowrap',
          },
          '.gmd-peek-label': { flex: '1 1 auto', minWidth: '0', overflow: 'hidden', textOverflow: 'ellipsis' },
          '.gmd-peek-btn': {
            font: 'inherit',
            minWidth: '24px',
            padding: '0 6px',
            borderRadius: '3px',
            border: '1px solid transparent',
            background: 'transparent',
            color: '#cccccc',
            cursor: 'pointer',
          },
          '.gmd-peek-btn:hover:not(:disabled)': { background: 'rgba(255, 255, 255, 0.1)' },
          '.gmd-peek-btn:disabled': { opacity: '0.4', cursor: 'default' },
          '.gmd-peek-text': {
            padding: '2px 0',
            maxHeight: '320px',
            overflow: 'auto',
          },
          '.gmd-peek-line': {
            whiteSpace: 'pre',
            paddingLeft: '22px',
            position: 'relative',
          },
          '.gmd-peek-line::before': {
            content: 'attr(data-sign)',
            position: 'absolute',
            left: '8px',
            opacity: '0.7',
          },
          '.gmd-peek-old': { background: 'rgba(248, 81, 73, 0.18)' },
          '.gmd-peek-new': { background: 'rgba(72, 126, 2, 0.25)' },
        }),
      ],
    }));
    // Coming back to a tab rebuilds the editor; the stored state brings back
    // its undo stack and selection. A broken entry just means a fresh history.
    let state: EditorState;
    try {
      state = savedHistory
        ? EditorState.fromJSON(savedHistory, config, { history: historyField })
        : EditorState.create(config);
    } catch {
      state = EditorState.create(config);
    }

    // This effect must have ZERO reactive dependencies. It writes `view`, so
    // any tracked read of `view` inside it (applyLanguage's guard used to run
    // right here) makes it self-invalidating: every run schedules the next,
    // stacking a fresh EditorView into the host each cycle — observed as 1001
    // stacked editors / 36k DOM lines from a 60-line file, i.e. the freeze on
    // opening any non-markdown file. Language detection lives in its own
    // effect below, keyed on `filename`.
    const created = new EditorView({ state, parent: host });
    untrack(() => {
      view = created;
    });
    pushOutline(created);
    // Lets Go Back record where the caret is in this file. Read-only views
    // (a merge pane, a commit's copy) are not places to come back to.
    const navPath = untrack(() => (readOnly ? '' : gitPath));
    const dropNav = navPath ? registerNavCursor(navPath, () => caretOf(navPath, created)) : null;

    // Opening a file should leave the caret in the editor. Without this the
    // document keeps body focus, so the first Mod-F after a click reaches the
    // browser's own find bar instead of the editor's. Deferred a frame so the
    // view is laid out before it takes focus.
    const focusFrame = requestAnimationFrame(() => created.focus());

    return () => {
      dropNav?.();
      cancelAnimationFrame(focusFrame);
      cancelAnimationFrame(crumbFrame);
      if (histKey) {
        try { saveHistory(histKey, created.state.doc.toString(), created.state.toJSON({ history: historyField })); } catch { /* nothing to keep */ }
      }
      created.destroy();
      untrack(() => {
        if (view === created) view = null;
      });
    };
  });

  // Env files open covered. Anything else opens clear — including a preview tab
  // reused for a different file, which is why this is unconditional rather
  // than only armed on a match. Only `filename` is tracked.
  $effect(() => {
    const name = filename;
    if (!untrack(() => view)) return;
    untrack(() => view?.dispatch({ effects: setCloak.of(isDotenvFile(name)) }));
  });

  // Language mode. A tab is either pinned (`lang` in its view state, picked by
  // hand) or in auto mode (no `lang`). In auto mode the filename decides, and a
  // name that maps to nothing (an untitled buffer, an extensionless script)
  // falls to content detection, whose last answer is kept as `autoLang` so it
  // survives a tab switch and a reload. Outside the IDE shell there is no view
  // key to store it under, and the detected language lives here only.
  let localAutoLang = $state<string | undefined>(undefined);
  // Validated against the current list so a name left in the cache by an older
  // version cannot send applyLanguage hunting for a grammar that no longer
  // exists; an unknown pin reads as no pin.
  const knownLang = (n: string | undefined) => (n && languageNames.includes(n) ? n : undefined);
  const pinnedLang = () => knownLang(pinnedLangFor(viewKey));
  const detectedLang = () => knownLang(viewKey ? autoLangFor(viewKey) : localAutoLang);
  // Content detection runs only for a tab in auto mode whose filename maps to
  // no language.
  // The relative path when there is one, so path globs in the user's language
  // associations can match; the bare name otherwise.
  const langKey = () => gitPath || filename;
  const wantsDetection = () => !pinnedLang() && !describeFor(langKey());

  // Resolve and apply the grammar: pinned `lang` > filename > shebang >
  // detected (model) > plain text. Runs at mount (the creation effect above is
  // declared first, so `view` exists), when a preview tab is reused for a
  // different file, when anyone pins or un-pins the tab through the view state
  // (the picker, the palette), and when detection settles on a new answer.
  let resolvedLanguage: string | null = null;
  // True when the shebang or the model chose the language, not a pin or the
  // filename; the picker button then reads `Shell (auto)`.
  let langAuto = $state(false);
  $effect(() => {
    const name = langKey();
    // Re-resolve when settings.json associations arrive or change.
    void langAssoc.rules;
    const pinned = pinnedLang();
    const detected = detectedLang();
    if (!untrack(() => view)) return;
    untrack(() => {
      // The shebang is read synchronously right here as well as in the
      // detection pass, so a script reopened or restored after a reload never
      // shows a frame of plain text while the debounce runs down.
      const fixed = pinned ?? describeFor(name)?.name;
      const guessed = fixed ? null : shebangLang(view?.state.doc.sliceString(0, 1024) ?? '') ?? detected;
      const next = fixed ?? guessed ?? PLAIN;
      // Set before the no-op guard: un-pinning a tab whose detection agrees
      // with the pin changes only the label, not the grammar.
      langAuto = !!guessed;
      if (wantsDetection()) scheduleDetect();
      if (next === resolvedLanguage && next === selectedLanguage) return;
      resolvedLanguage = next;
      selectedLanguage = next;
      void applyLanguage(next).then(() => {
        const vw = view;
        if (vw) pushOutline(vw);
      });
    });
  });

  // Detection is debounced from the editor's update listener and from the
  // resolver above. Whatever this editor is showing is the tab its group has
  // active, since inactive tabs are unmounted, and only the editor being typed
  // in re-arms the timer; a hidden browser tab skips the pass entirely.
  let detectTimer: ReturnType<typeof setTimeout> | undefined;
  let detectRun = 0;

  function scheduleDetect() {
    clearTimeout(detectTimer);
    if (!wantsDetection()) return;
    detectTimer = setTimeout(() => void runDetect(), DETECT.debounceMs);
  }

  async function runDetect() {
    const vw = view;
    if (!vw || !wantsDetection() || document.hidden) return;
    const text = vw.state.doc.sliceString(0, DETECT.maxChars);
    const plan = detectPlan(text);
    // Too little text to guess from: keep whatever the tab already shows.
    if (!plan) return;
    const run = ++detectRun;
    const lang = plan === 'model' ? acceptGuess(await guessLanguage(text)) : plan.lang;
    // A newer pass, a pin, a rename or an unmount while the model was working
    // all make this answer stale.
    if (run !== detectRun || view !== vw || !wantsDetection()) return;
    if (!knownLang(lang ?? undefined)) return;
    if (viewKey) setAutoLangFor(viewKey, lang!);
    else localAutoLang = lang!;
  }

  $effect(() => () => clearTimeout(detectTimer));

  // Refetch when the tab is pointed at a different file. `originalText` is
  // cleared first so the no-op guard in loadOriginal cannot mistake the
  // previous file's content for this one's.
  $effect(() => {
    const p = gitPath;
    if (!untrack(() => view)) return;
    untrack(() => {
      originalText = null;
      void loadOriginal();
    });
    void p;
  });

  // Staging, reverting or committing moves the index the gutter is measured
  // against; `focus` covers the same things done outside this window. Both
  // no-op when the original is unchanged, which is the common case.
  $effect(() => {
    const on = () => { void loadOriginal(); void loadBlame(); };
    window.addEventListener('gmd:git-refresh', on);
    window.addEventListener('focus', on);
    return () => {
      window.removeEventListener('gmd:git-refresh', on);
      window.removeEventListener('focus', on);
    };
  });

  // The window-wide preference, read once at open so a tab created while blame
  // is on comes up with it on.
  let blameOn = $derived(setting<boolean>('gh-md-editor.git.blame.gutter'));

  // Independent of the column: the annotation is the cheaper of the two to
  // leave on permanently, and plenty of people want one without the other.
  let inlineBlameOn = $derived(setting<boolean>('git.blame.editorDecoration.enabled'));

  async function loadBlame() {
    const vw = untrack(() => view);
    if (!vw) return;
    const p = gitPath;
    // One fetch feeds both the column and the annotation, so it runs when
    // either is on and is torn down only when both are off.
    if ((!untrack(() => blameOn) && !untrack(() => inlineBlameOn)) || !p) {
      closeBlameCards();
      vw.dispatch({ effects: [blameCompartment.reconfigure([]), inlineCompartment.reconfigure([])] });
      return;
    }
    let data: BlameData | null = null;
    try {
      const r = await fetch(`/api/git/blame?path=${encodeURIComponent(p)}`);
      const d = await r.json();
      if (r.ok && d.tracked) data = d as BlameData;
    } catch {
      return; // offline or mid-restart: the next refresh tries again
    }
    // The tab may have been pointed elsewhere, or blame switched off, while
    // this was in flight.
    if (untrack(() => view) !== vw || gitPath !== p) return;
    if (!untrack(() => blameOn) && !untrack(() => inlineBlameOn)) return;
    closeBlameCards();
    vw.dispatch({
      effects: [
        blameCompartment.reconfigure(data && untrack(() => blameOn) ? blameGutter(data) : []),
        inlineCompartment.reconfigure(data && untrack(() => inlineBlameOn) ? inlineBlame(data) : []),
      ],
    });
  }

  $effect(() => {
    void blameOn;
    void inlineBlameOn;
    void gitPath;
    if (!untrack(() => view)) return;
    untrack(() => { void loadBlame(); });
  });

  $effect(() => {
    const w = wrapFor(viewKey);
    const v = view;
    if (!v || w === appliedWrap) return;
    appliedWrap = w;
    v.dispatch({ effects: wrapCompartment.reconfigure(w ? EditorView.lineWrapping : []) });
  });

  $effect(() => {
    const ms = marks;
    const v = view;
    if (!v) return;
    const doc = v.state.doc;
    const ranges = [];
    for (const m of ms) {
      // Clamped: the host recomputes marks from its own copy of the text, so
      // a mark can briefly describe a document that has already shrunk.
      const from = Math.min(Math.max(0, m.from), doc.length);
      const to = Math.min(Math.max(from, m.to), doc.length);
      if (to <= from) continue;
      // Line decorations, not a mark: a mark paints each token as its own
      // box, which is what made conflict text hard to read.
      const deco = Decoration.line({ class: m.cls });
      for (let n = doc.lineAt(from).number, end = doc.lineAt(to - 1).number; n <= end; n++) {
        ranges.push(deco.range(doc.line(n).from));
      }
    }
    v.dispatch({ effects: markCompartment.reconfigure(EditorView.decorations.of(RangeSet.of(ranges, true))) });
  });

  $effect(() => {
    const r = reveal;
    const v = view;
    if (!r || !v) return;
    const rk = untrack(() => viewKey);
    if (rk) {
      if (appliedReveal.get(rk) === r.seq) return;
      appliedReveal.set(rk, r.seq);
    }
    // This visit lands on the reveal; the saved position must not follow it.
    scrollRestored = true;
    const doc = v.state.doc;
    const pos = doc.line(Math.min(Math.max(1, r.line), doc.lines)).from;
    // A resolved identifier outranks the line it was reported on: the caller
    // asked to see a symbol, and the line is only how it found it.
    const found = r.word ? findSymbol(v.state, r.word, r.line) : null;
    if (r.endLine && r.endLine > r.line) {
      // A line range from a deep link (line=N-M): select whole lines N..M,
      // GitHub's #L10-L20, and centre the first of them.
      const last = doc.line(Math.min(Math.max(1, r.endLine), doc.lines));
      v.dispatch({ selection: EditorSelection.single(pos, last.to), effects: EditorView.scrollIntoView(pos, { y: 'center' }) });
    } else if (found) {
      landOn(v, found, false);
    } else if (r.col) {
      // A search hit: select the match itself. Columns are UTF-16 offsets
      // into the line, the unit CodeMirror counts in.
      const ln = doc.line(Math.min(Math.max(1, r.line), doc.lines));
      const from = Math.min(ln.from + Math.max(0, r.col[0]), ln.to);
      const to = Math.min(ln.from + Math.max(r.col[0], r.col[1]), ln.to);
      v.dispatch({ selection: EditorSelection.single(from, to), effects: EditorView.scrollIntoView(from, { y: 'center' }) });
    } else if (r.select) {
      // Clamp: the outline is pushed asynchronously, so its offsets can
      // describe a document that has since shrunk.
      const from = Math.min(Math.max(0, r.select.from), doc.length);
      const to = Math.min(Math.max(from, r.select.to), doc.length);
      v.dispatch({
        selection: EditorSelection.single(from, to),
        // Anchor on the start: for a long declaration, seeing where it begins
        // is more useful than seeing where it ends.
        effects: EditorView.scrollIntoView(from, { y: 'center' }),
      });
    } else {
      v.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: 'center' }) });
    }
    v.focus();
    // A view created in this same tick has not measured its viewport yet, so
    // the scroll above can leave CodeMirror painting stranded rows from the
    // old position above the new ones. Re-measure once layout settles.
    // Deliberately NOT cancelled on cleanup: the effect re-runs while the view
    // is being set up, and cancelling there is exactly what loses the repair.
    requestAnimationFrame(() => {
      try { v.requestMeasure(); } catch {}
    });
  });

  // External value change (e.g. conflict reload): replace the whole doc. The
  // updateListener echo makes doc.toString() === value on our own edits, so
  // this only fires for genuinely external content.
  $effect(() => {
    const v = value;
    if (!view) return;
    if (withEol(view.state.doc) !== v) {
      eol = eolOf(v);
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: v } });
    }
  });

  // Hot-swap chrome when the OS scheme flips.
  $effect(() => {
    const dark = isDark;
    if (!view) return;
    view.dispatch({ effects: themeCompartment.reconfigure(dark ? darkBundle : lightBundle) });
  });
</script>

<div class="code-container">
  <!-- Always present, whether or not the grammar yields an outline: the strip
       carries the language picker too, and one that appeared and vanished with
       the parse would shift the editor down a row mid-typing. Height is
       reserved for the whole file rather than per-position for the same
       reason — a strip that only shows where a symbol encloses the caret makes
       the editor jump a row on every scroll past a top-level gap. -->
  <div class="code-head">
    <div class="symbol-crumbs" aria-label="Symbol path">
      {#each crumbs as c, i (c.from + ':' + i)}
        {#if i > 0}<span class="crumb-sep" aria-hidden="true">›</span>{/if}
        <button type="button" class="crumb" title={c.text} onclick={() => gotoCrumb(c)}>
          {c.name ?? c.text}
        </button>
      {/each}
    </div>
    {#if locked}
      <span
        class="read-only"
        role="status"
        title={readOnly
          ? 'This view cannot be edited'
          : 'Opened through Go to Definition or References, outside your project. Locked so an installed package is not changed by accident.'}
      >Read-only</span>
    {/if}
    {#if csvDelim}
      <button type="button" class="lang-picker" title="Pad every column to the same width (Rainbow CSV Align)" disabled={readOnly} onclick={() => csvRewrite('align')}>Align</button>
      <button type="button" class="lang-picker" title="Remove the padding Align added (Rainbow CSV Shrink)" disabled={readOnly} onclick={() => csvRewrite('shrink')}>Shrink</button>
      <button type="button" class="lang-picker dbt-compile" class:on={csvConsoleOpen} title="Query this file with RBQL, a SQL-like language" onclick={() => (csvConsoleOpen = !csvConsoleOpen)}>RBQL</button>
    {/if}
    {#if dbtSql}
      <button type="button" class="lang-picker dbt-compile" title="Show this model's lineage" onclick={() => { dbt.focus = gitPath; dbt.openLineage++; }}>Lineage</button>
    {/if}
    <button
      type="button"
      class="lang-picker"
      class:hidden={searchOpen}
      onclick={() => window.dispatchEvent(new CustomEvent('gmd:open-language-picker', { detail: { viewKey } }))}
      title="Change Language Mode"
      aria-label="Syntax language: {selectedLanguage}{langAuto ? ' (auto)' : ''}"
    >{selectedLanguage}{langAuto ? ' (auto)' : ''}</button>
  </div>
  <div class="code-body" class:split={dbtSql && compiledOpen}>
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div class="code-host" bind:this={host} onfocusin={() => { if (dbtSql) dbt.focus = gitPath; }}></div>
    {#if dbtSql && compiledOpen}
      <div class="compiled-host">
        {#await import('./dbt/CompiledPane.svelte') then m}<m.default path={gitPath} text={value} onclose={() => setCompiled(false)} selection={selectedText} />{/await}
      </div>
    {/if}
    {#if ctxMenu}
      <div class="ctx-menu" role="menu" style="left: {ctxMenu.x}px; top: {ctxMenu.y}px">
        {#if ctxMenu.lsp}
          <button role="menuitem" onclick={() => ctxRun('def')}>Go to Definition {#if kbLabel('editor.action.revealDefinition')}<kbd>{kbLabel('editor.action.revealDefinition')}</kbd>{/if}</button>
          <button role="menuitem" onclick={() => ctxRun('peek')}>Peek Definition {#if kbLabel('editor.action.peekDefinition')}<kbd>{kbLabel('editor.action.peekDefinition')}</kbd>{/if}</button>
          <button role="menuitem" onclick={() => ctxRun('refs')}>Find All References {#if kbLabel('editor.action.referenceSearch.trigger')}<kbd>{kbLabel('editor.action.referenceSearch.trigger')}</kbd>{/if}</button>
        {/if}
        {#if ctxMenu.lines}
          {#if ctxMenu.lsp}<div class="ctx-sep" role="separator"></div>{/if}
          <button role="menuitem" onclick={() => void copyLines('text')}>Copy</button>
          {#if ctxMenu.path}
            <button role="menuitem" onclick={() => void copyLines('link')}>Copy Lines as Link</button>
            <button role="menuitem" onclick={() => void copyLines('context')}>Copy Lines as Context</button>
          {/if}
        {/if}
      </div>
    {/if}
  </div>
  {#if csvDelim && csvConsoleOpen}
    <div class="csv-console">
      <CsvConsole getText={() => view?.state.doc.toString() ?? value} delim={csvDelim} onclose={() => { csvConsoleOpen = false; view?.focus(); }} />
    </div>
  {/if}
</div>
{#if notice}
  <div class="notice">{notice}</div>
{/if}

<style>
  .ctx-menu {
    position: fixed;
    z-index: 1000;
    min-width: 220px;
    padding: 4px 0;
    display: flex;
    flex-direction: column;
    background: #252526;
    color: #ccc;
    border: 1px solid #454545;
    border-radius: 6px;
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.35);
    font: 13px system-ui, sans-serif;
  }
  .ctx-menu button {
    display: flex;
    justify-content: space-between;
    gap: 16px;
    padding: 4px 14px;
    border: 0;
    background: none;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .ctx-menu button:hover { background: rgba(77, 170, 252, 0.25); }
  .ctx-menu kbd { opacity: 0.6; font: inherit; }
  .ctx-sep { height: 1px; margin: 4px 0; background: #454545; }
  .code-container {
    position: relative;
    height: 100%;
    width: 100%;
    overflow: hidden;
    display: flex;
    flex-direction: column;
  }
  /* The tick rail is positioned against this box, not against the container,
     so the strip above cannot skew it. */
  .code-body {
    position: relative;
    flex: 1;
    min-height: 0;
  }
  .code-body.split { display: flex; }
  .csv-console { flex: 0 0 42%; min-height: 140px; }
  .code-body.split .code-host { width: 50%; flex: 1 1 50%; min-width: 0; }
  .compiled-host { flex: 1 1 50%; min-width: 0; height: 100%; }
  .dbt-compile.on { color: #fff; background: #0e639c; }
  /* One row above the editor holding the symbol path and the language picker.
     The picker used to float over the top-right of the text, which put it on
     top of any line long enough to reach there. */
  .code-head {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    gap: 8px;
    height: 22px;
    padding: 0 8px;
    background: #232323;
    border-bottom: 1px solid #404040;
  }
  /* Not `.crumbs`: the tab header already owns that name for the file path, and
     two breadcrumbs on one screen are confusing enough without sharing one. */
  .symbol-crumbs {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 2px;
    overflow-x: auto;
    overflow-y: hidden;
    white-space: nowrap;
    scrollbar-width: none;
  }
  .symbol-crumbs::-webkit-scrollbar {
    display: none;
  }
  .crumb {
    background: none;
    border: none;
    padding: 1px 3px;
    border-radius: 3px;
    font: inherit;
    font-size: 11px;
    line-height: 1.4;
    color: #949494;
    cursor: pointer;
  }
  .crumb:hover {
    color: #c5c8c6;
    background: #2d2d2d;
  }
  .symbol-crumbs .crumb:last-child {
    color: #c5c8c6;
  }
  .crumb-sep {
    color: #6e7681;
    font-size: 11px;
  }
  .code-host {
    height: 100%;
    width: 100%;
    overflow: hidden;
  }
  .code-host :global(.cm-editor) {
    height: 100%;
  }
  .code-host :global(.cm-scroller) {
    overflow: auto;
  }
  .notice {
    position: fixed;
    left: 50%;
    bottom: 24px;
    transform: translateX(-50%);
    background: #272727;
    border: 1px solid #505050;
    border-radius: 6px;
    padding: 6px 14px;
    font-size: 12px;
    color: #c5c8c6;
    z-index: 120;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.5);
  }
  .lang-picker {
    flex: 0 0 auto;
    cursor: pointer;
    font-family: inherit;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    font-size: 11px;
    line-height: 1.4;
    padding: 0 2px;
    border-radius: 3px;
    border: 1px solid rgba(64, 64, 64, 0.7);
    background: #272727;
    color: #949494;
    max-width: 150px;
  }
  .read-only {
    flex: none;
    margin-right: 6px;
    padding: 0 6px;
    border: 1px solid currentColor;
    border-radius: 3px;
    color: #d18616;
    font-size: 11px;
    font-weight: 600;
    line-height: 16px;
    white-space: nowrap;
  }
  .lang-picker:hover {
    color: #c5c8c6;
  }
  /* Still yields while the find box is open: a live dropdown beside a query
     field reads as part of it. */
  .lang-picker.hidden {
    display: none;
  }
</style>
