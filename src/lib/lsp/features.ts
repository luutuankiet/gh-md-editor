// Diagnostics, hover card, quick fixes, rename and format for one language
// server. `@codemirror/lsp-client` 6.3.0 keeps only from/to/severity/message
// of a diagnostic and applies edits to open files only, so this module owns
// `publishDiagnostics` (full LSP shape, into diag-store.svelte.ts), renders the
// hover card VS Code shows (problem, rule link, symbol hover, actions), asks
// `textDocument/codeAction` and `textDocument/rename`, and applies the
// resulting WorkspaceEdit to open editors and to closed files on disk alike.

import { LSPPlugin, formatDocument as lspFormat, type LSPClient, type LSPClientExtension } from '@codemirror/lsp-client';
import { Text, type Extension } from '@codemirror/state';
import { indentUnit } from '@codemirror/language';
import {
  EditorView, GutterMarker, ViewPlugin, gutter, hoverTooltip, type Command,
} from '@codemirror/view';
import {
  forEachDiagnostic, linter, nextDiagnostic, openLintPanel, previousDiagnostic, setDiagnostics, type Diagnostic,
} from '@codemirror/lint';
import { pathForUri, referenceOnly, type Conn } from './client';

// The tab path of a URI the project owns: null for a file outside every root
// and for read-only reference (a package go to definition reached in a venv
// inside the root), which get no squiggles and are never edited.
const ownedPath = (uri: string) => {
  const p = pathForUri(uri);
  return p == null || referenceOnly(p) ? null : p;
};
import { rebindableKeymap, label as kbLabel } from '../keybindings.svelte';
import { diagnosticsFor, onDiagnostics, publish, type LspDiagnostic, type LspRange } from './diag-store.svelte';
import { lineHasDiagnostic } from './error-lens';
import { liveText, setTabText, tabOwns } from './doc-share';
import { inlayHints } from './inlay';
import { cardHost } from './card-host';
import { typingLeft, typingPause } from './typing-pause';
import { definitionPreview, PREVIEW_MAX_LINES, type DefPreview } from './def-preview';

type TextEdit = { range: LspRange; newText: string };
type LspCommand = { title: string; command: string; arguments?: unknown[] };
type CodeAction = {
  title: string; kind?: string; isPreferred?: boolean; diagnostics?: LspDiagnostic[];
  edit?: WorkspaceEdit; command?: LspCommand; data?: unknown; disabled?: { reason: string };
};
type WorkspaceEdit = {
  changes?: Record<string, TextEdit[]>;
  documentChanges?: ({ textDocument: { uri: string }; edits: TextEdit[] } | { kind: string })[];
};

// The LSP diagnostic behind each lint diagnostic in an editor.
const rawOf = new WeakMap<Diagnostic, LspDiagnostic>();
const SEV = ['error', 'error', 'warning', 'info', 'hint'] as const;

export function ruleLabel(d: LspDiagnostic): string {
  if (d.source && d.code != null) return `${d.source}(${d.code})`;
  return d.source ?? (d.code != null ? String(d.code) : '');
}

// --- the editor's squiggles, from the store ---------------------------------

function pushToView(view: EditorView, serverId: string) {
  const plugin = LSPPlugin.get(view);
  const path = plugin && ownedPath(plugin.uri);
  if (!plugin || path == null) return;
  const len = plugin.syncedDoc.length;
  const at = (p: { line: number; character: number }) => {
    let off: number;
    try { off = plugin.fromPosition(p, plugin.syncedDoc); } catch { off = len; }
    return plugin.unsyncedChanges.mapPos(Math.min(Math.max(off, 0), len));
  };
  const out: Diagnostic[] = diagnosticsFor(path, serverId).map((d) => {
    const from = at(d.range.start);
    const lint: Diagnostic = {
      from, to: Math.max(from, at(d.range.end)),
      severity: SEV[d.severity ?? 1] as Diagnostic['severity'],
      message: d.message,
      source: ruleLabel(d) || undefined,
      markClass: d.tags?.includes(1) ? 'cm-lsp-unnecessary' : undefined,
    };
    rawOf.set(lint, d);
    return lint;
  });
  view.dispatch(setDiagnostics(view.state, holdCursorLine(view, serverId, out)));
}

// Half-typed code is always wrong. While the user is typing, the line the
// cursor is on keeps the diagnostics it had (mapped through the edits), so a
// squiggle does not appear and vanish under every keystroke; one more push
// after the pause brings that line up to date.
const pauseTimers = new WeakMap<EditorView, ReturnType<typeof setTimeout>>();
function holdCursorLine(view: EditorView, serverId: string, fresh: Diagnostic[]): Diagnostic[] {
  clearTimeout(pauseTimers.get(view));
  const left = typingLeft(view.state);
  if (!left) return fresh;
  pauseTimers.set(view, setTimeout(() => { if (view.dom.isConnected) pushToView(view, serverId); }, left + 20));
  const line = view.state.doc.lineAt(view.state.selection.main.head);
  const onLine = (from: number) => from >= line.from && from <= line.to;
  const out = fresh.filter((d) => !onLine(d.from));
  forEachDiagnostic(view.state, (d, from, to) => {
    if (!onLine(from)) return;
    const kept: Diagnostic = { ...d, from, to };
    const raw = rawOf.get(d);
    if (raw) rawOf.set(kept, raw);
    out.push(kept);
  });
  return out.sort((a, b) => a.from - b.from);
}

function storeSync(serverId: string) {
  return ViewPlugin.define((view) => {
    queueMicrotask(() => pushToView(view, serverId));
    const off = onDiagnostics((path) => {
      const plugin = LSPPlugin.get(view);
      if (plugin && pathForUri(plugin.uri) === path) pushToView(view, serverId);
    });
    return { destroy: off };
  });
}

// --- requests ----------------------------------------------------------------

function rawAt(view: EditorView, from: number, to: number): LspDiagnostic[] {
  const out: LspDiagnostic[] = [];
  forEachDiagnostic(view.state, (d, f, t) => {
    const raw = rawOf.get(d);
    if (raw && f <= to && t >= from) out.push(raw);
  });
  return out;
}

async function codeActions(view: EditorView, from: number, to: number, only?: string[]): Promise<(CodeAction | LspCommand)[]> {
  const plugin = LSPPlugin.get(view);
  if (!plugin || !plugin.client.serverCapabilities?.codeActionProvider) return [];
  plugin.client.sync();
  const res = await plugin.client.request<unknown, (CodeAction | LspCommand)[] | null>('textDocument/codeAction', {
    textDocument: { uri: plugin.uri },
    range: { start: plugin.toPosition(from), end: plugin.toPosition(to) },
    context: { diagnostics: rawAt(view, from, to), triggerKind: 1, ...(only ? { only } : {}) },
  }).catch(() => null);
  return res ?? [];
}

async function runAction(client: LSPClient, a: CodeAction | LspCommand) {
  if (typeof a.command === 'string') {
    await client.request('workspace/executeCommand', { command: a.command, arguments: (a as LspCommand).arguments });
    return;
  }
  let act = a as CodeAction;
  if (!act.edit && act.data !== undefined && client.serverCapabilities?.codeActionProvider &&
      (client.serverCapabilities.codeActionProvider as { resolveProvider?: boolean }).resolveProvider) {
    act = await client.request<CodeAction, CodeAction>('codeAction/resolve', act).catch(() => act);
  }
  if (act.edit) {
    const r = await applyWorkspaceEdit(client, act.edit);
    if (!r.applied) alert(`Could not apply "${act.title}": ${r.failureReason}`);
  }
  if (act.command) {
    await client.request('workspace/executeCommand', { command: act.command.command, arguments: act.command.arguments })
      .catch(() => {});
  }
}

// --- save participants -------------------------------------------------------

/**
 * VS Code's editor.codeActionsOnSave and editor.formatOnSave: each requested
 * source action (first match per kind), then the server's own formatting.
 * Does nothing without a server or the capability; never the built-in formatter.
 */
export async function runSaveParticipants(view: EditorView, opts: { actions: string[]; format: boolean; signal: AbortSignal }): Promise<void> {
  for (const kind of opts.actions) {
    const plugin = LSPPlugin.get(view);
    if (!plugin) return;
    const list = await codeActions(view, 0, view.state.doc.length, [kind]);
    // Past the save's deadline: an edit now would land after the write.
    if (opts.signal.aborted) return;
    const hit = list.find((a): a is CodeAction => typeof a.command !== 'string' && !!(a as CodeAction).kind &&
      ((a as CodeAction).kind === kind || (a as CodeAction).kind!.startsWith(kind + '.')) && !(a as CodeAction).disabled);
    if (hit) await runAction(plugin.client, hit).catch(() => {});
  }
  const plugin = LSPPlugin.get(view);
  if (!opts.format || !plugin?.client.serverCapabilities?.documentFormattingProvider) return;
  plugin.client.sync();
  const unit = view.state.facet(indentUnit);
  const edits = await plugin.client.request<unknown, TextEdit[] | null>('textDocument/formatting', {
    textDocument: { uri: plugin.uri },
    options: { tabSize: view.state.tabSize, insertSpaces: !unit.includes('\t') },
  }).catch(() => null);
  if (!edits?.length || opts.signal.aborted || LSPPlugin.get(view) !== plugin) return;
  const map = (p: TextEdit['range']['start']) => plugin.unsyncedChanges.mapPos(offsetIn(plugin.syncedDoc, p));
  view.dispatch({
    changes: edits.map((e) => ({ from: map(e.range.start), to: map(e.range.end), insert: e.newText })),
    userEvent: 'input.format',
  });
}

// --- WorkspaceEdit -----------------------------------------------------------

function offsetIn(doc: Text, p: { line: number; character: number }): number {
  if (p.line >= doc.lines) return doc.length;
  const line = doc.line(p.line + 1);
  return Math.min(line.from + p.character, line.to);
}

/** Applies LSP text edits to a whole file's text, keeping its line endings. */
function editText(content: string, edits: TextEdit[]): string {
  const crlf = content.includes('\r\n');
  const doc = Text.of(content.split(/\r?\n/));
  const changes = edits
    .map((e) => ({ from: offsetIn(doc, e.range.start), to: offsetIn(doc, e.range.end), insert: e.newText }))
    .sort((a, b) => b.from - a.from);
  let text = doc.toString();
  for (const c of changes) text = text.slice(0, c.from) + c.insert + text.slice(c.to);
  return crlf ? text.replace(/\r?\n/g, '\r\n') : text;
}

/** Applies an edit to open editors and, through the file API, to closed files. */
export async function applyWorkspaceEdit(client: LSPClient, edit: WorkspaceEdit): Promise<{ applied: boolean; failureReason?: string }> {
  const per: [string, TextEdit[]][] = [];
  if (edit.documentChanges) {
    for (const dc of edit.documentChanges) {
      if (!('textDocument' in dc)) return { applied: false, failureReason: `file ${dc.kind} is not supported` };
      per.push([dc.textDocument.uri, dc.edits]);
    }
  } else {
    for (const [uri, edits] of Object.entries(edit.changes ?? {})) per.push([uri, edits]);
  }
  // A file outside every root (an installed package, the stdlib) is read-only
  // reference. Refuse the whole edit up front: applying the project half of a
  // rename that also touches a library leaves the code calling a name the
  // library does not have.
  const outside = per.map(([uri]) => uri).filter((uri) => ownedPath(uri) == null);
  if (outside.length) return { applied: false, failureReason: `it would change files outside the project: ${outside.join(', ')}` };
  const failed: string[] = [];
  for (const [uri, edits] of per) {
    const path = pathForUri(uri);
    if (path == null) { failed.push(uri); continue; }
    const view = client.workspace.getFile(uri)?.getView();
    const plugin = view && LSPPlugin.get(view);
    if (view && plugin) {
      const map = (p: TextEdit['range']['start']) =>
        plugin.unsyncedChanges.mapPos(offsetIn(plugin.syncedDoc, p));
      view.dispatch({
        changes: edits.map((e) => ({ from: map(e.range.start), to: map(e.range.end), insert: e.newText })),
        userEvent: 'input.lsp',
      });
      continue;
    }
    // A tab open in the background has no mounted editor: edit its buffer,
    // which marks the tab dirty, as VS Code does for an unfocused editor.
    if (tabOwns(path)) {
      const buf = liveText(path);
      if (buf == null || !setTabText(path, editText(buf, edits))) failed.push(`${path} (open in a tab that is not showing)`);
      continue;
    }
    try {
      const got = (await (await fetch(`/api/file?path=${encodeURIComponent(path)}`)).json()) as { content?: string; mtimeMs?: number };
      if (typeof got.content !== 'string') { failed.push(path); continue; }
      const text = editText(got.content, edits);
      const r = await fetch('/api/file', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path, content: text, baseMtimeMs: got.mtimeMs }),
      });
      if (!r.ok) failed.push(path);
    } catch {
      failed.push(path);
    }
  }
  // Background tabs edited above are parked open on the server (client.ts);
  // send their new buffers now rather than at the next keystroke or request.
  if (client.connected) client.sync();
  window.dispatchEvent(new CustomEvent('gmd:git-refresh'));
  return failed.length ? { applied: false, failureReason: `could not edit ${failed.join(', ')}` } : { applied: true };
}

/** A request the server sent the editor; returns the reply, or null when it is not ours. */
export function answerServerRequest(conn: Conn, msg: { id: number | string; method: string; params?: unknown }): Promise<unknown> | null {
  if (msg.method !== 'workspace/applyEdit') return null;
  const edit = (msg.params as { edit?: WorkspaceEdit })?.edit ?? {};
  return applyWorkspaceEdit(conn.client, edit);
}

// --- floating menu and input -------------------------------------------------

let openMenu: HTMLElement | null = null;
function closeMenu() { openMenu?.remove(); openMenu = null; }

function floatAt(view: EditorView, pos: number, el: HTMLElement) {
  closeMenu();
  const c = view.coordsAtPos(pos) ?? view.dom.getBoundingClientRect();
  el.className = `gmd-lsp-float ${el.className}`;
  el.style.left = `${Math.round(c.left)}px`;
  el.style.top = `${Math.round(c.bottom + 2)}px`;
  view.dom.ownerDocument.body.appendChild(el);
  openMenu = el;
  const away = (e: MouseEvent) => { if (!el.contains(e.target as Node)) { closeMenu(); removeEventListener('mousedown', away, true); } };
  addEventListener('mousedown', away, true);
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); closeMenu(); view.focus(); }
  });
}

function showActions(view: EditorView, pos: number, actions: (CodeAction | LspCommand)[]) {
  const plugin = LSPPlugin.get(view);
  if (!plugin) return;
  const el = document.createElement('div');
  el.className = 'gmd-lsp-actions';
  el.setAttribute('role', 'menu');
  const usable = actions.filter((a) => !(a as CodeAction).disabled);
  if (!usable.length) {
    el.textContent = 'No code actions available';
    el.tabIndex = -1;
  }
  usable.sort((a, b) => Number(!!(b as CodeAction).isPreferred) - Number(!!(a as CodeAction).isPreferred));
  for (const a of usable) {
    const b = document.createElement('button');
    b.setAttribute('role', 'menuitem');
    b.textContent = a.title;
    b.onclick = () => { closeMenu(); view.focus(); void runAction(plugin.client, a); };
    el.appendChild(b);
  }
  el.addEventListener('keydown', (e) => {
    const items = [...el.querySelectorAll('button')];
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); items[(i + 1) % items.length]?.focus(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); items[(i - 1 + items.length) % items.length]?.focus(); }
  });
  floatAt(view, pos, el);
  ((el.querySelector('button') as HTMLElement | null) ?? el).focus();
}

/** The range quick fixes are asked for: the selection, else the cursor line's problems. */
function fixRange(view: EditorView): { from: number; to: number } {
  const sel = view.state.selection.main;
  if (!sel.empty) return { from: sel.from, to: sel.to };
  const line = view.state.doc.lineAt(sel.head);
  let from = sel.head, to = sel.head;
  forEachDiagnostic(view.state, (_d, f, t) => {
    if (f <= line.to && t >= line.from && (from === sel.head || (f <= sel.head && t >= sel.head))) { from = f; to = t; }
  });
  return { from, to };
}

export const quickFix: Command = (view) => {
  if (!LSPPlugin.get(view)) return false;
  const { from, to } = fixRange(view);
  void codeActions(view, from, to).then((a) => showActions(view, view.state.selection.main.head, a));
  return true;
};

export const renameSymbol: Command = (view) => {
  const plugin = LSPPlugin.get(view);
  if (!plugin || !plugin.client.serverCapabilities?.renameProvider) return false;
  // A library file opened by go to definition is read-only reference.
  if (ownedPath(plugin.uri) == null) return true;
  const word = view.state.wordAt(view.state.selection.main.head);
  if (!word) return true;
  const el = document.createElement('div');
  const input = document.createElement('input');
  input.value = view.state.sliceDoc(word.from, word.to);
  input.setAttribute('aria-label', 'New name');
  el.className = 'gmd-lsp-rename';
  el.appendChild(input);
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const newName = input.value.trim();
    closeMenu();
    view.focus();
    if (!newName || newName === view.state.sliceDoc(word.from, word.to)) return;
    plugin.client.sync();
    void plugin.client.request<unknown, WorkspaceEdit | null>('textDocument/rename', {
      textDocument: { uri: plugin.uri }, position: plugin.toPosition(word.from), newName,
    }).then(async (edit) => {
      if (!edit) return;
      const r = await applyWorkspaceEdit(plugin.client, edit);
      if (!r.applied) alert(`Rename incomplete: ${r.failureReason}`);
    }, (err: { message?: string }) => alert(`Rename failed: ${err?.message ?? err}`));
  });
  floatAt(view, word.from, el);
  input.focus();
  input.select();
  return true;
};

// LSP formatting when the server offers it; otherwise the tab's own formatter
// (bound to the same chord at a lower precedence) runs.
export const formatViaServer: Command = (view) => {
  const plugin = LSPPlugin.get(view);
  if (!plugin || !plugin.client.serverCapabilities?.documentFormattingProvider) return false;
  return lspFormat(view);
};

// Opens the problems list on the problem under the cursor (the next one when
// the cursor is on none). The lint panel keeps its own selection and only
// moves it on a click, so the matching row is clicked for it. The panel is
// mounted synchronously by openLintPanel, so the row exists here. After
// editing this file reload the page: a hot-swapped copy of this module looks
// like the click is ignored (the first row stays selected).
const viewProblem: Command = (view) => {
  const head = view.state.selection.main.head;
  let at = -1, after = -1, i = 0;
  forEachDiagnostic(view.state, (_d, from, to) => {
    if (at < 0 && from <= head && head <= to) at = i;
    if (after < 0 && from >= head) after = i;
    i++;
  });
  if (!i) return false;
  openLintPanel(view);
  const pick = at >= 0 ? at : after >= 0 ? after : 0;
  view.dom.querySelectorAll<HTMLElement>('.cm-panel-lint ul > li')[pick]?.click();
  view.dom.querySelector<HTMLElement>('.cm-panel-lint ul')?.focus();
  return true;
};

// --- hover card --------------------------------------------------------------

function renderHover(plugin: LSPPlugin, value: unknown): string {
  if (Array.isArray(value)) return value.map((v) => renderHover(plugin, v)).join('<hr>');
  if (typeof value === 'string') return plugin.docToHTML(value, 'markdown');
  const v = value as { language?: string; value: string; kind?: string };
  if (v.language !== undefined) return plugin.docToHTML('```' + v.language + '\n' + v.value + '\n```', 'markdown');
  return plugin.docToHTML(v as { kind: 'markdown' | 'plaintext'; value: string });
}

function btn(label: string, kbd: string | null, run: () => void): HTMLElement {
  const b = document.createElement('button');
  b.textContent = label;
  if (kbd) { const k = document.createElement('kbd'); k.textContent = kbd; b.append(' ', k); }
  b.onmousedown = (e) => e.preventDefault();
  b.onclick = run;
  return b;
}

// True while the pointer is over a peek open inside this editor. The peek has
// its own editor and card, so this one stays quiet.
const overPeek = (view: EditorView) => !!view.dom.querySelector('.cm-peekW:hover');
// True while the pointer is over an inlay hint that opens its own card (a cut
// hint's full label, or the server's tooltip; see inlay.ts), or over that
// card. A symbol card on top of it would hide it.
const overHintTitle = (view: EditorView) => !!view.dom.querySelector('.cm-inlay-more:hover')
  || !!cardHost(view).querySelector('.gmd-hint-card:hover');

const hoverCard = hoverTooltip(async (view, pos) => {
  const plugin = LSPPlugin.get(view);
  if (!plugin || overPeek(view) || overHintTitle(view)) return null;
  const diags: { d: Diagnostic; from: number; to: number }[] = [];
  forEachDiagnostic(view.state, (d, from, to) => { if (from <= pos && to >= pos) diags.push({ d, from, to }); });
  plugin.client.sync();
  const hoverP = !plugin.client.serverCapabilities?.hoverProvider ? Promise.resolve(null)
    : plugin.client.request<unknown, { contents: unknown; range?: LspRange } | null>('textDocument/hover', {
      textDocument: { uri: plugin.uri }, position: plugin.toPosition(pos),
    }).catch(() => null);
  const fixesP = diags.length
    ? Promise.race([codeActions(view, diags[0].from, diags[0].to, ['quickfix']), new Promise<[]>((r) => setTimeout(() => r([]), 1500))])
    : Promise.resolve([]);
  // The source of a class, struct or interface under the server's own text.
  const previewP: Promise<DefPreview | null> = definitionPreview(plugin, view, pos).catch(() => null);
  const [hover, fixes, preview] = await Promise.all([hoverP, fixesP, previewP]);
  // Checked again: the pointer may have entered a peek while the server answered.
  if (overPeek(view) || overHintTitle(view) || (!hover && !preview && !diags.length)) return null;
  // Anchor on the whole word, as VS Code does. With pos == end the package
  // closes the card as soon as the pointer crosses into the next character.
  const word = view.state.wordAt(pos);
  const from = Math.min(word?.from ?? pos, ...diags.map((x) => x.from));
  const to = Math.max(word?.to ?? pos, ...diags.map((x) => x.to));
  hoverAnchor.set(view, { from, to });
  return {
    pos: from, end: to, above: true,
    create() {
      const dom = document.createElement('div');
      dom.className = 'cm-lsp-hover-tooltip cm-lsp-documentation gmd-hover';
      for (const { d } of diags) {
        const raw = rawOf.get(d);
        const row = document.createElement('div');
        row.className = `gmd-hover-problem gmd-sev-${d.severity}`;
        const msg = document.createElement('span');
        msg.className = 'gmd-hover-msg';
        msg.textContent = d.message;
        row.appendChild(msg);
        const label = raw ? ruleLabel(raw) : d.source ?? '';
        if (label) {
          const href = raw?.codeDescription?.href;
          const rule = document.createElement(href ? 'a' : 'span');
          rule.className = 'gmd-hover-rule';
          rule.textContent = label;
          if (href && /^https?:/.test(href)) { (rule as HTMLAnchorElement).href = href; (rule as HTMLAnchorElement).target = '_blank'; (rule as HTMLAnchorElement).rel = 'noopener noreferrer'; }
          row.append(' ', rule);
        }
        dom.appendChild(row);
      }
      if (hover) {
        if (diags.length) dom.appendChild(document.createElement('hr'));
        const body = document.createElement('div');
        body.className = 'gmd-hover-body';
        body.innerHTML = renderHover(plugin, hover.contents);
        dom.appendChild(body);
      }
      if (preview) {
        if (diags.length || hover) dom.appendChild(document.createElement('hr'));
        const src = document.createElement('div');
        src.className = 'gmd-hover-body gmd-hover-source';
        src.innerHTML = preview.html;
        if (preview.more) {
          const more = document.createElement('div');
          more.className = 'gmd-hover-more';
          more.textContent = `${preview.more} more line${preview.more === 1 ? '' : 's'} (first ${PREVIEW_MAX_LINES} shown)`;
          src.appendChild(more);
        }
        dom.appendChild(src);
      }
      if (diags.length) {
        const bar = document.createElement('div');
        bar.className = 'gmd-hover-actions';
        bar.append(
          btn('View Problem', kbLabel('gmd.editor.showProblem'), () => { view.dispatch({ selection: { anchor: diags[0].from } }); viewProblem(view); }),
          btn('Quick Fix...', kbLabel('editor.action.quickFix'), () => { view.dispatch({ selection: { anchor: diags[0].from } }); view.focus(); quickFix(view); }),
        );
        const best = (fixes as CodeAction[]).find((f) => f.isPreferred) ?? (fixes as CodeAction[])[0];
        if (best && !best.disabled) bar.append(btn(best.title, null, () => void runAction(plugin.client, best)));
        dom.appendChild(bar);
      }
      return { dom };
    },
  };
}, { hideOn: (tr) => tr.docChanged });

// The package closes the card on any mousemove that is off the hovered word and
// more than 4px outside the card, so reaching the card took pixel precision.
// This capture-phase listener runs before the package's own handler and
// swallows moves inside a forgiving corridor: the card plus 16px, the word plus
// a little slack, and the whole band between the word and the card. Leaving the
// corridor lets the move through and the package closes the card as before.
const hoverAnchor = new WeakMap<EditorView, { from: number; to: number }>();
const HOVER_SLACK = 16;
const hoverCorridor = ViewPlugin.fromClass(class {
  onMove: (e: MouseEvent) => void;
  constructor(readonly view: EditorView) {
    this.onMove = (e) => {
      const card = cardHost(view).querySelector('.cm-tooltip-hover');
      const anchor = hoverAnchor.get(view);
      if (!card || !anchor || card.contains(e.target as Node)) return;
      const a1 = view.coordsAtPos(anchor.from, 1), a2 = view.coordsAtPos(anchor.to, -1);
      if (!a1 || !a2) return;
      const A = { left: Math.min(a1.left, a2.left), right: Math.max(a1.right, a2.right), top: Math.min(a1.top, a2.top), bottom: Math.max(a1.bottom, a2.bottom) };
      const T = card.getBoundingClientRect();
      const x = e.clientX, y = e.clientY, s = HOVER_SLACK;
      const inCard = x >= T.left - s && x <= T.right + s && y >= T.top - s && y <= T.bottom + s;
      const inWord = x >= A.left - 8 && x <= A.right + 8 && y >= A.top - 2 && y <= A.bottom + 2;
      const gapTop = Math.min(A.bottom, T.bottom), gapBot = Math.max(A.top, T.top);
      const inGap = y >= gapTop && y <= gapBot
        && x >= Math.min(A.left, T.left) - s && x <= Math.max(A.right, T.right) + s;
      if (inCard || inWord || inGap) e.stopPropagation();
    };
    view.dom.addEventListener('mousemove', this.onMove, true);
  }
  destroy() { this.view.dom.removeEventListener('mousemove', this.onMove, true); }
});

// --- light bulb ----------------------------------------------------------------

class Bulb extends GutterMarker {
  toDOM() {
    const s = document.createElement('span');
    s.className = 'gmd-bulb';
    s.title = 'Show Code Actions (Ctrl+.)';
    s.textContent = '\u{1F4A1}';
    return s;
  }
}
const bulb = new Bulb();

// Shown on the cursor line when it has a problem; the server is asked only on click.
const bulbGutter = gutter({
  class: 'gmd-bulb-gutter',
  lineMarker(view, line) {
    const head = view.state.selection.main.head;
    if (head < line.from || head > line.to) return null;
    return lineHasDiagnostic(view.state, line.from) ? bulb : null;
  },
  lineMarkerChange: (u) => u.selectionSet || u.docChanged || u.transactions.some((t) => t.effects.length > 0),
  domEventHandlers: {
    mousedown(view, line) {
      view.dispatch({ selection: { anchor: Math.max(line.from, Math.min(view.state.selection.main.head, line.to)) } });
      quickFix(view);
      return true;
    },
  },
});

const theme = EditorView.baseTheme({
  '.gmd-hover-problem': { padding: '2px 0' },
  // Servers indent the "because" lines of a message; keep them on their own lines like VS Code.
  '.gmd-hover-msg': { whiteSpace: 'pre-wrap' },
  '.gmd-hover-rule': { opacity: '0.75', marginLeft: '4px' },
  '.gmd-hover-more': { opacity: '0.6', fontSize: '11px', paddingTop: '2px' },
  'a.gmd-hover-rule': { color: '#3794ff', textDecoration: 'none' },
  'a.gmd-hover-rule:hover': { textDecoration: 'underline' },
  '.gmd-hover-actions': {
    display: 'flex', gap: '12px', flexWrap: 'wrap', borderTop: '1px solid rgba(128,128,128,0.35)',
    margin: '6px 0 0 !important', padding: '4px 10px',
  },
  '.gmd-hover-actions button': {
    background: 'none', border: 'none', color: '#3794ff', cursor: 'pointer', padding: '2px 0', font: 'inherit',
  },
  '.gmd-hover-actions kbd': { opacity: '0.7', fontSize: '11px' },
  '.gmd-bulb-gutter': { width: '16px' },
  '.gmd-bulb': { cursor: 'pointer', fontSize: '11px' },
  '.cm-lsp-unnecessary': { opacity: '0.6' },
});

// Floating menus live on <body>, outside every editor theme.
if (typeof document !== 'undefined' && !document.getElementById('gmd-lsp-float-style')) {
  const s = document.createElement('style');
  s.id = 'gmd-lsp-float-style';
  s.textContent = `
.gmd-lsp-float{position:fixed;z-index:1000;background:#252526;color:#ccc;border:1px solid #454545;border-radius:4px;
  box-shadow:0 2px 8px rgba(0,0,0,.36);font:13px system-ui,sans-serif;padding:4px 0;min-width:180px;max-width:520px}
.gmd-lsp-actions{display:flex;flex-direction:column}
.gmd-lsp-actions:not(:has(button)){padding:4px 10px;opacity:.8}
.gmd-lsp-actions button{background:none;border:none;color:inherit;text-align:left;padding:4px 10px;font:inherit;cursor:pointer}
.gmd-lsp-actions button:hover,.gmd-lsp-actions button:focus{background:#04395e;outline:none}
.gmd-lsp-rename{padding:4px}
.gmd-lsp-rename input{background:#3c3c3c;color:#ccc;border:1px solid #007fd4;padding:3px 6px;font:13px monospace;min-width:220px;outline:none}`;
  document.head.appendChild(s);
}

/** Everything above, for one server, as an LSPClient extension. */
export function lspFeatures(serverId: string): LSPClientExtension {
  return {
    clientCapabilities: {
      textDocument: {
        publishDiagnostics: { versionSupport: true, relatedInformation: true, codeDescriptionSupport: true, dataSupport: true, tagSupport: { valueSet: [1, 2] } },
        codeAction: {
          dataSupport: true, isPreferredSupport: true, disabledSupport: true,
          resolveSupport: { properties: ['edit'] },
          codeActionLiteralSupport: { codeActionKind: { valueSet: ['', 'quickfix', 'refactor', 'refactor.extract', 'refactor.inline', 'refactor.rewrite', 'source', 'source.organizeImports', 'source.fixAll'] } },
        },
        rename: { prepareSupport: false },
        inlayHint: { dynamicRegistration: false },
        // A LocationLink's targetRange and a nested symbol's range both span
        // the whole definition, which the hover card's source preview shows.
        definition: { linkSupport: true },
        documentSymbol: { hierarchicalDocumentSymbolSupport: true },
      },
      workspace: { applyEdit: true, workspaceEdit: { documentChanges: true } },
    },
    notificationHandlers: {
      'textDocument/publishDiagnostics': (_client, params: { uri: string; diagnostics: LspDiagnostic[] }) => {
        const path = ownedPath(params.uri);
        if (path != null) publish(serverId, path, params.diagnostics ?? []);
        return true;
      },
    },
    editorExtension: [
      typingPause,
      storeSync(serverId),
      // Squiggles only; the hover card below replaces lint's own tooltip.
      // Diagnostics reach the overview ruler through its own lint lane
      // (lib/cm-overview-ruler.ts), on every editor that carries one.
      linter(null, { tooltipFilter: () => [] }),
      hoverCard,
      hoverCorridor,
      bulbGutter,
      inlayHints,
      theme,
      // Keys come from the shortcut table (keybindings.svelte.ts) and follow
      // the user's rebinding live. Format falls through to the tab's own
      // formatter when no server formats this file.
      rebindableKeymap({
        'editor.action.quickFix': quickFix,
        'editor.action.rename': renameSymbol,
        'editor.action.formatDocument': formatViaServer,
        'editor.action.marker.next': nextDiagnostic,
        'editor.action.marker.prev': previousDiagnostic,
        'gmd.editor.showProblem': viewProblem,
      }, 'high'),
    ] as Extension,
  };
}
