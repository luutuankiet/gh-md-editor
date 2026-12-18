// Definition preview for the hover card: the source lines of the type under
// the pointer, shown under the server's own hover text.
//
// Language servers answer hover on a type with its name and docs only (ty:
// `<class 'X'>`, tsgo: `interface X`), so the fields of a class or struct
// never show. VS Code shows the source lines of the definition when Cmd/Ctrl
// is held (goToDefinitionAtPosition.ts, 8 lines). Here it shows on a plain
// hover, for types only, so the fields are one hover away in every language.
//
// Nothing here knows a language. The server says what the symbol is and where
// it ends: `textDocument/definition` (a LocationLink's targetRange is the
// whole definition) plus a hierarchical `textDocument/documentSymbol`, whose
// SymbolKind decides whether a preview shows at all.
import type { EditorView } from '@codemirror/view';
import { language } from '@codemirror/language';
import type { LSPPlugin } from '@codemirror/lsp-client';
import { openPathForUri, pathForUri } from './client';
import { liveText } from './doc-share';
import { splitLines } from '../eol';

type Pos = { line: number; character: number };
type Range = { start: Pos; end: Pos };
type DocSymbol = { name: string; kind: number; range: Range; selectionRange: Range; children?: DocSymbol[] };
type Target = { uri: string; range: Range; sel: Range };

// SymbolKind: Class, Enum, Interface, Struct. A function or variable already
// shows its signature or type in the server's hover, so it gets no preview.
const TYPE_KINDS = new Set([5, 10, 11, 23]);
export const PREVIEW_MAX_LINES = 30;
// The card must not wait on a slow server; past this it shows without a preview.
const WAIT_MS = 1500;

export interface DefPreview { html: string; more: number }

function within<T>(p: Promise<T>): Promise<T | null> {
  return Promise.race([p.catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), WAIT_MS))]);
}

const contains = (r: Range, p: Pos) =>
  (p.line > r.start.line || (p.line === r.start.line && p.character >= r.start.character))
  && (p.line < r.end.line || (p.line === r.end.line && p.character <= r.end.character));

function firstTarget(raw: unknown): Target | null {
  const arr = (Array.isArray(raw) ? raw : raw ? [raw] : []) as Record<string, unknown>[];
  // Several definitions (overloads, a re-export): no single source to show.
  if (arr.length !== 1) return null;
  const l = arr[0] as { uri?: string; range?: Range; targetUri?: string; targetRange?: Range; targetSelectionRange?: Range };
  if (l.targetUri && l.targetRange) return { uri: l.targetUri, range: l.targetRange, sel: l.targetSelectionRange ?? l.targetRange };
  if (l.uri && l.range) return { uri: l.uri, range: l.range, sel: l.range };
  return null;
}

/** The innermost symbol whose name sits at `at`. */
function symbolAt(list: unknown, at: Pos): DocSymbol | null {
  if (!Array.isArray(list)) return null;
  for (const s of list as DocSymbol[]) {
    // A flat SymbolInformation list carries no selectionRange: not usable here.
    if (!s?.range || !s.selectionRange) continue;
    if (!contains(s.range, at)) continue;
    return symbolAt(s.children, at) ?? (contains(s.selectionRange, at) ? s : null);
  }
  return null;
}

const indentOf = (s: string) => s.length - s.trimStart().length;

/**
 * Last line of a block that starts on `start`, for a server that gave a range
 * of one line only: lines indented deeper belong to it, and a closing bracket
 * at the start's own indent ends it.
 */
function indentEnd(lines: string[], start: number): number {
  const base = indentOf(lines[start] ?? '');
  let last = start;
  for (let i = start + 1; i < lines.length && i <= start + PREVIEW_MAX_LINES; i++) {
    const t = lines[i];
    if (!t.trim()) continue;
    if (indentOf(t) > base) { last = i; continue; }
    if (/^\s*[)\]}]/.test(t)) last = i;
    break;
  }
  return last;
}

async function fileLines(path: string): Promise<string[] | null> {
  let t = liveText(path);
  if (t == null) {
    try {
      t = ((await (await fetch(`/api/file?path=${encodeURIComponent(path)}`)).json()) as { content?: string }).content ?? null;
    } catch { t = null; }
  }
  // A CRLF file must not show a CR mark at the end of every line.
  return t == null ? null : splitLines(t);
}

/**
 * The source of the type defined where the symbol at `pos` points, rendered
 * as a highlighted code block. Null for anything that is not a type, for a
 * hover on the definition itself, and when the server cannot tell.
 */
export async function definitionPreview(plugin: LSPPlugin, view: EditorView, pos: number): Promise<DefPreview | null> {
  const client = plugin.client;
  if (!client.serverCapabilities?.definitionProvider || !client.serverCapabilities?.documentSymbolProvider) return null;
  const here = plugin.toPosition(pos);
  const target = firstTarget(await within(client.request('textDocument/definition', {
    textDocument: { uri: plugin.uri }, position: here,
  })));
  if (!target) return null;
  // Hovering the name in its own definition: the source is already on screen.
  if (target.uri === plugin.uri && contains(target.sel, here)) return null;
  const path = openPathForUri(target.uri);
  if (path == null) return null;
  const sym = symbolAt(await within(client.request('textDocument/documentSymbol', { textDocument: { uri: target.uri } })), target.sel.start);
  if (!sym || !TYPE_KINDS.has(sym.kind)) return null;
  const lines = await fileLines(path);
  if (!lines) return null;
  // The widest range the server gave; one line only means it sent the name.
  const r = target.range.end.line > target.range.start.line ? target.range : sym.range;
  const start = r.start.line;
  let end = r.end.line > start ? r.end.line : indentEnd(lines, start);
  // A range ending at column 0 stops before that line.
  if (end > start && r.end.line === end && r.end.character === 0) end--;
  end = Math.min(end, lines.length - 1);
  const shown = Math.min(end, start + PREVIEW_MAX_LINES - 1);
  const body = lines.slice(start, shown + 1);
  const cut = Math.min(...body.filter((l) => l.trim()).map(indentOf));
  const code = body.map((l) => l.slice(Math.min(cut, indentOf(l)))).join('\n').replace(/\s+$/, '');
  // Highlighted when the target is in the hovered file's own language; the
  // card's markdown renderer only knows the editor's language.
  const ext = (p: string) => p.slice(p.lastIndexOf('.') + 1);
  const own = pathForUri(plugin.uri);
  const lang = own && ext(own) === ext(path) ? view.state.facet(language)?.name ?? '' : '';
  const fence = '`'.repeat(Math.max(3, ...(code.match(/`+/g) ?? []).map((m) => m.length + 1)));
  return { html: plugin.docToHTML(`${fence}${lang}\n${code}\n${fence}`, 'markdown'), more: end - shown };
}
