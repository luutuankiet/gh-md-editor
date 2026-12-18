// Requests the editor makes on its own behalf (definition, references), as
// opposed to the hover / completion / diagnostics the lsp-client extensions
// drive. Results come back as root-relative paths (absolute outside the served
// root) with 1-based lines, the shape the rest of the IDE already speaks.

import type { EditorView } from '@codemirror/view';
import { openPathForUri, rememberOrigin, type Conn } from './client';

export interface LspLoc {
  path: string;
  line: number; // 1-based
  col: number; // 0-based UTF-16 column
  endLine: number;
  endCol: number;
}

interface Range { start: { line: number; character: number }; end: { line: number; character: number } }
type Location = { uri: string; range: Range };
type LocationLink = { targetUri: string; targetSelectionRange?: Range; targetRange: Range };

export type LspPosition = { line: number; character: number };

export function positionOf(view: EditorView, pos: number): LspPosition {
  const line = view.state.doc.lineAt(pos);
  return { line: line.number - 1, character: pos - line.from };
}

/**
 * `from` is the connection that answered: a location outside every root is
 * remembered against it, so the tab that opens there asks the same server.
 */
export function normalize(raw: unknown, from?: Conn): LspLoc[] {
  if (!raw) return [];
  const arr = (Array.isArray(raw) ? raw : [raw]) as (Location | LocationLink)[];
  const out: LspLoc[] = [];
  for (const l of arr) {
    if (!l || typeof l !== 'object') continue;
    const uri = 'targetUri' in l ? l.targetUri : l.uri;
    const range = 'targetUri' in l ? (l.targetSelectionRange ?? l.targetRange) : l.range;
    const path = typeof uri === 'string' ? openPathForUri(uri) : null;
    // Outside the served root the path is absolute (an installed package, the
    // stdlib); only a URI that is not a file is skipped.
    if (path == null || !range) continue;
    if (from) rememberOrigin(path, from);
    out.push({
      path,
      line: range.start.line + 1,
      col: range.start.character,
      endLine: range.end.line + 1,
      endCol: range.end.character,
    });
  }
  return out;
}

// A slow or wedged server must not hold up Cmd+Click or Peek: past this the
// caller reports that the server gave no answer.
const ASK_TIMEOUT_MS = 4000;
// A references search walks the whole project; a server still indexing a large
// one needs longer than a definition lookup does.
const REFS_TIMEOUT_MS = 15000;

/** Thrown when the server took too long to answer; it may still be indexing. */
export class LspTimeout extends Error {}

/** How long a definition lookup the user is watching may wait in all. */
export const PATIENT_MS = 15000;

/**
 * Lets a caller keep waiting past the first budget on the same request (a
 * first ty query on a fresh uv environment can take longer than 4 s).
 * `onSlow` runs once the first budget is spent and returns false when the
 * answer is no longer wanted (a newer click), which ends the wait at once.
 */
export interface Patience { onSlow: () => boolean; totalMs: number }

function bounded<T>(p: Promise<T>, ms: number, method: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new LspTimeout(`${method} timed out`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/** One request about `uri` at an LSP position, bounded by `ms`. */
export async function askAt(
  conn: Conn, uri: string, at: LspPosition, method: string, extra: object = {}, ms = ASK_TIMEOUT_MS,
  patience?: Patience,
): Promise<unknown> {
  // Never wait on `initializing` here: after a disconnect the client swaps in
  // a fresh promise that only resolves on the next connect, which may never
  // come. Not connected now means no answer now.
  if (!conn.client.connected) throw new Error('language server not connected');
  conn.client.sync();
  const req = conn.client.request(method, { textDocument: { uri }, position: at, ...extra });
  // A late answer to an abandoned race must not surface as an unhandled rejection.
  req.catch(() => {});
  try {
    return await bounded(req, ms, method);
  } catch (e) {
    if (!(e instanceof LspTimeout) || !patience || patience.totalMs <= ms || !patience.onSlow()) throw e;
    // The same request, not a new one: the server is already working on it.
    return await bounded(req, patience.totalMs - ms, method);
  }
}

export async function lspDefinition(
  conn: Conn, uri: string, view: EditorView, pos: number, patience?: Patience,
): Promise<LspLoc[]> {
  return normalize(await askAt(conn, uri, positionOf(view, pos), 'textDocument/definition', {}, ASK_TIMEOUT_MS, patience), conn);
}

/**
 * Every reference to the symbol at `at`. Find All References asks with the
 * declaration included, as VS Code does; the references lens asks without it,
 * as VS Code's TypeScript lens does, so the number it shows is the number of
 * rows it opens.
 */
export async function lspReferencesAt(
  conn: Conn, uri: string, at: LspPosition, includeDeclaration: boolean, ms = REFS_TIMEOUT_MS,
): Promise<LspLoc[]> {
  return normalize(await askAt(
    conn, uri, at, 'textDocument/references', { context: { includeDeclaration } }, ms,
  ), conn);
}

/** `ms` defaults to the references budget; a click that only wants the next use passes a short one. */
export async function lspReferences(conn: Conn, uri: string, view: EditorView, pos: number, ms = REFS_TIMEOUT_MS): Promise<LspLoc[]> {
  return lspReferencesAt(conn, uri, positionOf(view, pos), true, ms);
}

/** The short budget a click-driven lookup gets. */
export const QUICK_MS = ASK_TIMEOUT_MS;
