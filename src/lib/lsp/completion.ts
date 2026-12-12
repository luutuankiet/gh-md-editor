// Server completion with auto-import. Replaces the stock serverCompletion of
// @codemirror/lsp-client 6.3.0, which has no completionItem/resolve, drops
// additionalTextEdits on snippet items and ignores an item's command.
//
// An accepted item applies its own text and the server's additionalTextEdits
// (the import line, for an auto-import item) as one transaction, so one undo
// reverts both. Servers that only send those edits on resolve (tsgo, gopls,
// rust-analyzer) are resolved when the item is highlighted, and again on
// accept if that has not finished. The client never invents an import: what
// gets added is exactly what the server sent.

import {
  autocompletion,
  closeCompletion,
  insertCompletionText,
  pickedCompletion,
  snippet,
  startCompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
  type CompletionSource,
} from '@codemirror/autocomplete';
import { LSPPlugin, showSignatureHelp, type LSPClientExtension } from '@codemirror/lsp-client';
import { ChangeSet, EditorSelection, StateEffect, Transaction, type ChangeDesc, type ChangeSpec, type Text, type TransactionSpec } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { setting } from '../settings-schema.svelte';

interface Pos { line: number; character: number }
interface Range { start: Pos; end: Pos }
interface TextEdit { range: Range; newText: string }
interface InsertReplaceEdit { newText: string; insert: Range; replace: Range }
interface Command { title: string; command: string; arguments?: unknown[] }
type Markup = string | { kind: string; value: string };
interface Item {
  label: string;
  labelDetails?: { detail?: string; description?: string };
  kind?: number;
  detail?: string;
  documentation?: Markup;
  sortText?: string;
  filterText?: string;
  insertText?: string;
  insertTextFormat?: number;
  textEdit?: TextEdit | InsertReplaceEdit;
  textEditText?: string;
  additionalTextEdits?: TextEdit[];
  commitCharacters?: string[];
  command?: Command;
  data?: unknown;
}
interface List {
  isIncomplete?: boolean;
  itemDefaults?: { commitCharacters?: string[]; editRange?: Range | { insert: Range; replace: Range }; insertTextFormat?: number; data?: unknown };
  items: Item[];
}

const RESOLVE_WAIT_MS = 1500;

const kindToType: Record<number, string> = {
  1: 'text', 2: 'method', 3: 'function', 4: 'class', 5: 'property', 6: 'variable', 7: 'class',
  8: 'interface', 9: 'namespace', 10: 'property', 11: 'keyword', 12: 'constant', 13: 'constant',
  14: 'keyword', 16: 'constant', 20: 'constant', 21: 'constant', 22: 'class', 25: 'type',
};

// Changes made to a view after an item was accepted and before its resolve
// came back, so the edits can be placed on the document as it is by then.
const sinceAccept = new WeakMap<EditorView, { changes: ChangeDesc | null }>();
const trackChanges = EditorView.updateListener.of((u) => {
  const box = sinceAccept.get(u.view);
  if (box && u.docChanged) box.changes = box.changes ? box.changes.composeDesc(u.changes.desc) : u.changes.desc;
});

function lspToSnippet(text: string): string {
  return text.replace(/\\([$}\\])|\$(\d+)/g, (_m, esc, field) => esc || `\${${field}}`);
}

function fromPos(doc: Text, p: Pos): number | null {
  if (p.line >= doc.lines) return p.line === doc.lines && p.character === 0 ? doc.length : null;
  const line = doc.line(p.line + 1);
  return Math.min(line.from + p.character, line.to);
}

function shouldTrigger(plugin: LSPPlugin, ch: string): 'triggerCharacter' | 'identifier' | null {
  const triggers = (plugin.client.serverCapabilities?.completionProvider as { triggerCharacters?: string[] } | undefined)?.triggerCharacters;
  if (triggers && triggers.includes(ch)) return 'triggerCharacter';
  if (/[a-zA-Z_]/.test(ch)) return 'identifier';
  return null;
}

// editor.quickSuggestions gates the list that opens while typing a word,
// editor.suggestOnTriggerCharacters the one a server trigger character (`.`)
// opens. A word typed straight after a trigger character continues that
// list, so with quick suggestions off `foo.ba` still asks.
function typingMayAsk(plugin: LSPPlugin, context: CompletionContext, reason: 'triggerCharacter' | 'identifier'): boolean {
  const onTrigger = setting<boolean>('editor.suggestOnTriggerCharacters') !== false;
  if (reason === 'triggerCharacter') return onTrigger;
  if (setting<boolean>('editor.quickSuggestions') !== false) return true;
  if (!onTrigger) return false;
  const word = context.matchBefore(/\w+/);
  const before = context.state.sliceDoc((word?.from ?? context.pos) - 1, word?.from ?? context.pos);
  // TypeScript servers name a space as a trigger character too; a word after
  // a space is a fresh word, not a continuation.
  return !!before.trim() && shouldTrigger(plugin, before) === 'triggerCharacter';
}

function canResolve(plugin: LSPPlugin): boolean {
  return !!(plugin.client.serverCapabilities?.completionProvider as { resolveProvider?: boolean } | undefined)?.resolveProvider;
}

// Same as the stock client: a non-word prefix in the items (`@`, `$`) is part
// of what the list stays valid for.
function prefixRegexp(items: Item[]): RegExp {
  const step = Math.ceil(items.length / 50), prefixes: string[] = [];
  for (let i = 0; i < items.length; i += step) {
    const it = items[i], text = it.textEdit?.newText || it.textEditText || it.insertText || it.label;
    if (!/^\w/.test(text)) {
      const p = /^[^\w]*/.exec(text)![0];
      if (!prefixes.includes(p)) prefixes.push(p);
    }
  }
  if (!prefixes.length) return /^\w*$/;
  return new RegExp('^(?:' + prefixes.map((s) => s.replace(/[^\w\s]/g, '\\$&')).join('|') + ')?\\w*$');
}

function resultRange(cx: CompletionContext, list: List): { from: number; to: number } {
  if (!list.items.length) return { from: cx.pos, to: cx.pos };
  const def = list.itemDefaults?.editRange, it0 = list.items[0];
  const range: Range | null = def ? ('insert' in def ? def.insert : def)
    : it0.textEdit ? ('range' in it0.textEdit ? it0.textEdit.range : it0.textEdit.insert) : null;
  if (!range) return cx.state.wordAt(cx.pos) || { from: cx.pos, to: cx.pos };
  const line = cx.state.doc.lineAt(cx.pos);
  return { from: line.from + range.start.character, to: line.from + range.end.character };
}

// One completion list's shared state: the document it was computed against,
// and every change made since, so additionalTextEdits written against that
// document land in the right place after the user typed on.
interface Origin { doc: Text; changes: ChangeDesc | null }

/** Turn the server's additionalTextEdits into changes on the current document. */
function extraChanges(edits: TextEdit[] | undefined, origin: Origin, after: ChangeDesc | null): ChangeSpec[] {
  const out: ChangeSpec[] = [];
  const mapping = origin.changes && after ? origin.changes.composeDesc(after) : origin.changes ?? after;
  for (const e of edits ?? []) {
    let from = fromPos(origin.doc, e.range.start), to = fromPos(origin.doc, e.range.end);
    if (from == null || to == null) continue;
    if (mapping) {
      // An edit over text the user has since changed would clobber it.
      if (mapping.touchesRange(from, to) && from !== to) continue;
      const len = to - from;
      from = mapping.mapPos(from, -1);
      to = from + len;
    }
    out.push({ from, to, insert: e.newText });
  }
  return out;
}

function runCommand(view: EditorView, plugin: LSPPlugin, cmd: Command | undefined) {
  if (!cmd) return;
  if (cmd.command === 'editor.action.triggerParameterHints') { showSignatureHelp(view); return; }
  if (cmd.command === 'editor.action.triggerSuggest') { startCompletion(view); return; }
  // Anything else runs only if the server says it can execute it.
  const known = (plugin.client.serverCapabilities?.executeCommandProvider as { commands?: string[] } | undefined)?.commands;
  if (known?.includes(cmd.command)) {
    void plugin.client.request('workspace/executeCommand', { command: cmd.command, arguments: cmd.arguments }).catch(() => {});
  }
}

/** Apply main text plus extra edits as a single transaction. */
function applyItem(view: EditorView, plugin: LSPPlugin, completion: Completion, item: Item, text: string,
  snippetFormat: boolean, from: number, to: number, origin: Origin, after: ChangeDesc | null) {
  if (after) {
    // The list's range moved with whatever was typed while resolve ran.
    // Text typed right after the word stays after it, so `to` maps left too.
    from = after.mapPos(from, -1);
    to = Math.max(from, after.mapPos(to, -1));
  }
  const state = view.state;
  let main: TransactionSpec;
  if (snippetFormat) {
    let tr: Transaction | null = null;
    snippet(lspToSnippet(text))({ state, dispatch: (t) => { tr = t; } }, completion, from, to);
    main = tr ? { changes: (tr as Transaction).changes, selection: (tr as Transaction).selection, effects: (tr as Transaction).effects } : {};
  } else {
    main = insertCompletionText(state, text, from, to);
  }
  const mainChanges = main.changes instanceof ChangeSet ? main.changes : state.changes(main.changes ?? []);
  const extra = state.changes(extraChanges(item.additionalTextEdits, origin, after));
  // Typed past the word while resolve ran: the cursor stays where the user
  // left it rather than jumping back to the end of the inserted label.
  const typedPast = after !== null && state.selection.main.head > to;
  if (extra.empty) {
    if (typedPast) main = { ...main, selection: state.selection.map(mainChanges, 1) };
    view.dispatch({ ...main, changes: mainChanges, scrollIntoView: true, annotations: [pickedCompletion.of(completion), Transaction.userEvent.of('input.complete')] });
  } else {
    // Both change sets are against the same document: put the extra edits
    // after the main one, then carry the cursor and snippet fields over them.
    const extraAfter = extra.map(mainChanges, true);
    const sel = typedPast ? state.selection.map(mainChanges.compose(extraAfter), 1)
      : main.selection instanceof EditorSelection ? main.selection.map(extraAfter) : main.selection;
    const effects = main.effects ? StateEffect.mapEffects(([] as StateEffect<unknown>[]).concat(main.effects as StateEffect<unknown>[]), extraAfter) : undefined;
    view.dispatch({
      changes: mainChanges.compose(extraAfter),
      selection: sel,
      effects,
      scrollIntoView: true,
      annotations: [pickedCompletion.of(completion), Transaction.userEvent.of('input.complete')],
    });
  }
  runCommand(view, plugin, item.command);
}

const serverCompletionSource: CompletionSource = (context) => {
  const view = context.view;
  const plugin = view && LSPPlugin.get(view);
  if (!view || !plugin) return null;
  const caps = plugin.client.serverCapabilities;
  if (caps && !caps.completionProvider) return null;
  const triggerChar = context.state.sliceDoc(context.pos - 1, context.pos);
  const reason = context.explicit ? 'invoked' : shouldTrigger(plugin, triggerChar);
  if (!reason) return null;
  // Ctrl+Space always asks; typing asks only as far as the settings allow.
  if (reason !== 'invoked' && !typingMayAsk(plugin, context, reason)) return null;
  plugin.client.sync();
  const params = {
    position: plugin.toPosition(context.pos),
    textDocument: { uri: plugin.uri },
    context: reason === 'triggerCharacter' ? { triggerKind: 2, triggerCharacter: triggerChar } : { triggerKind: 1 },
  };
  context.addEventListener('abort', () => plugin.client.cancelRequest(params));
  return plugin.client.request<typeof params, List | Item[] | null>('textDocument/completion', params).then((raw) => {
    if (!raw) return null;
    const list: List = Array.isArray(raw) ? { items: raw } : raw;
    const { from, to } = resultRange(context, list);
    const defCommit = list.itemDefaults?.commitCharacters;
    const origin: Origin = { doc: context.state.doc, changes: null };
    const resolvable = canResolve(plugin);

    const options: Completion[] = list.items.map((item) => {
      if (item.data === undefined && list.itemDefaults?.data !== undefined) item = { ...item, data: list.itemDefaults.data };
      const text = item.textEdit?.newText || item.textEditText || item.insertText || item.label;
      const snippetFormat = (item.insertTextFormat ?? list.itemDefaults?.insertTextFormat) === 2;
      let resolved: Promise<Item> | null = null;
      // Resolve once per item: when it is highlighted (its info is asked
      // for) or accepted, whichever comes first.
      const resolve = (): Promise<Item> => {
        if (!resolvable) return Promise.resolve(item);
        resolved ??= plugin.client.request<Item, Item>('completionItem/resolve', item)
          .then((r) => (r ? { ...item, ...r } : item), () => item);
        return resolved;
      };
      const detail = item.detail ?? item.labelDetails?.detail ?? item.labelDetails?.description;
      const option: Completion = {
        label: item.filterText || item.label,
        displayLabel: item.label,
        type: item.kind ? kindToType[item.kind] : undefined,
        detail: detail || undefined,
        sortText: item.sortText,
      };
      if (item.commitCharacters && item.commitCharacters !== defCommit) option.commitCharacters = item.commitCharacters;
      if (item.documentation || resolvable) {
        option.info = async () => {
          const it = item.documentation ? item : await resolve();
          if (!it.documentation && !(it.detail && it.detail !== item.detail)) return null;
          const el = document.createElement('div');
          el.className = 'cm-lsp-documentation cm-lsp-completion-documentation';
          const parts: string[] = [];
          if (it.detail && it.detail !== detail) parts.push(plugin.docToHTML({ kind: 'plaintext', value: it.detail }));
          if (it.documentation) parts.push(plugin.docToHTML(it.documentation as never));
          el.innerHTML = parts.join('<hr>');
          return el;
        };
      }
      option.apply = (v: EditorView, completion: Completion, aFrom: number, aTo: number) => {
        // Edits already on the item, or a server that cannot resolve: apply now.
        if (item.additionalTextEdits || !resolvable) {
          applyItem(v, plugin, completion, item, text, snippetFormat, aFrom, aTo, origin, null);
          return;
        }
        // Freeze the mapping as of now: the list stays open until the
        // dispatch below, so `map` keeps extending `origin` with the same
        // changes the box records, and composing both would throw.
        const at: Origin = { doc: origin.doc, changes: origin.changes };
        closeCompletion(v);
        const box = { changes: null as ChangeDesc | null };
        sinceAccept.set(v, box);
        const wait = new Promise<Item>((r) => setTimeout(() => r(item), RESOLVE_WAIT_MS));
        void Promise.race([resolve(), wait]).then((it) => {
          if (sinceAccept.get(v) === box) sinceAccept.delete(v);
          // The text the server inserts never changes on resolve; take its
          // edits and command from the resolved copy.
          const merged: Item = { ...item, additionalTextEdits: it.additionalTextEdits, command: it.command ?? item.command };
          applyItem(v, plugin, completion, merged, text, snippetFormat, aFrom, aTo, at, box.changes);
        });
      };
      return option;
    });

    const map = (result: CompletionResult, changes: ChangeDesc): CompletionResult => {
      origin.changes = origin.changes ? origin.changes.composeDesc(changes) : changes;
      return { ...result, map };
    };
    return {
      from, to, options,
      commitCharacters: defCommit,
      validFor: list.isIncomplete ? undefined : prefixRegexp(list.items),
      map,
    } satisfies CompletionResult;
  }, (err: { code?: number }) => {
    if (err && err.code === -32800) return null;
    throw err;
  });
};

/** The completion source plus the client capabilities it relies on. */
export function lspCompletion(): LSPClientExtension {
  return {
    clientCapabilities: {
      textDocument: {
        completion: {
          completionItem: {
            snippetSupport: true,
            labelDetailsSupport: true,
            // Servers that compute the import lazily only fill these in on
            // resolve, and only if the client says it will ask.
            resolveSupport: { properties: ['additionalTextEdits', 'detail', 'documentation', 'command'] },
          },
          // No completionList.itemDefaults here: the stock capabilities already
          // list three, and lsp-client merges two arrays into an object keyed
          // 0, 1, 2..., which ty rejects at initialize and then exits. Servers
          // that cannot default `data` simply put it on each item.
        },
      },
    },
    // The typing delay is read when the language server starts.
    editorExtension: [
      autocompletion({
        override: [serverCompletionSource],
        activateOnTypingDelay: Math.max(0, setting<number>('editor.quickSuggestionsDelay') ?? 150),
      }),
      trackChanges,
    ],
  };
}
