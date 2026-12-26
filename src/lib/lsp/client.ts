// Browser side of the opt-in language servers. The node server starts and
// stops them (GET/POST/DELETE /api/lsp) and bridges each one to a WebSocket at
// /api/lsp?id=; this module keeps one LSPClient per running server for the
// whole page and decides which of them, if any, covers a given file.
//
// Nothing here starts a server: the list is fetched once on load and again on
// every `gmd:lsp-changed` window event, which the start/stop UI dispatches.

import {
  LSPClient,
  LSPPlugin,
  Workspace,
  signatureHelp,
  type Transport,
  type WorkspaceFile,
} from '@codemirror/lsp-client';
import { ChangeSet, Text, type Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { errorLens } from './error-lens';
import { lspCompletion } from './completion';
import { answerServerRequest, lspFeatures } from './features';
import { dropServer } from './diag-store.svelte';
import { tabText } from './doc-share';
import { autostartFor, lspLanguageFor, lspListUrl, mayHaveOwnServer, ownServerFor, setLspKinds, setScriptMode } from '../lsp-control.svelte';

// Not exported by the package; recovered from the method that returns it.
type WorkspaceFileUpdate = ReturnType<Workspace['syncFiles']>[number];

export interface ServerEntry {
  /** Serves the exercises of one project, from the project's folder in the exercise home. */
  exercises?: boolean;
  id: string;
  kind: string;
  language: string;
  folder: string;
  rootUri: string;
  state: 'starting' | 'running' | 'exited';
  // Set on a server that serves one exercise or script only.
  script?: { name: string; state: 'none' | 'building' | 'ready' | 'failed'; error: string | null };
}

export interface Conn {
  entry: ServerEntry;
  client: LSPClient;
  // file:// URI of the served root, derived from the server's own rootUri so
  // the two always agree on encoding.
  rootBase: string;
  ws: WebSocket | null;
  dead: boolean;
  // Another window attached to this server and the bridge closed our socket
  // with 4000. Stay off until this window is used again (focus, or a
  // start/stop in the panel), so the window in use owns the server.
  evicted: boolean;
}

export function languageIdFor(path: string): string | null {
  return lspLanguageFor(path)?.id ?? null;
}

const conns = new Map<string, Conn>();
const listeners = new Set<() => void>();

export function onLspChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function emit() {
  for (const fn of listeners) fn();
}

// --- paths and URIs ----------------------------------------------------------

const encPath = (p: string) => p.split('/').map(encodeURIComponent).join('/');

// Compared decoded, because servers re-encode URIs their own way (`%3A` for a
// drive colon, or none at all for a space).
const decodeUri = (u: string) => {
  try { return decodeURIComponent(u.replace(/^file:\/\//, '')); } catch { return u.replace(/^file:\/\//, ''); }
};

/** A host path rather than one relative to the served root: `/x` or `C:/x`. */
export const isAbsPath = (p: string) => p.startsWith('/') || /^[A-Za-z]:\//.test(p);

// A decoded file URI as the host writes the path: `file:///C:/x` decodes to
// `/C:/x`, and the drive form is what tabs and the server use.
const hostPathOf = (uri: string) => {
  const abs = decodeUri(uri);
  return /^\/[A-Za-z]:\//.test(abs) ? abs.slice(1) : abs;
};

/** The file:// URI of an absolute host path; the drive colon stays unencoded. */
function absUri(path: string): string {
  const drive = /^[A-Za-z]:\//.test(path);
  return drive ? `file:///${path.slice(0, 2)}${encPath(path.slice(2))}` : `file://${encPath(path)}`;
}

// A workspace outside the served root comes with its absolute folder, and its
// tabs carry absolute paths, so there is no served-root base to cut: '' here,
// and the path helpers below work from the folder itself.
function rootBaseOf(entry: ServerEntry): string {
  const root = entry.rootUri.replace(/\/+$/, '');
  if (isAbsPath(entry.folder)) return '';
  if (!entry.folder) return root;
  const tail = '/' + encPath(entry.folder.replace(/^\/+|\/+$/g, ''));
  if (root.endsWith(tail)) return root.slice(0, -tail.length);
  // Encoding disagreed; fall back to cutting the same number of segments.
  const segs = entry.folder.split('/').filter(Boolean).length;
  return root.split('/').slice(0, -segs).join('/');
}

export function uriFor(conn: Conn, path: string): string {
  // An absolute path (a library file reached by go to definition, or a tab in
  // a workspace outside the root) is its own URI; prefixing the root built
  // `file:///root//home/...`, a file that does not exist.
  if (isAbsPath(path)) return absUri(path);
  // A root-relative path always hangs off the served root, never the server's
  // folder: a server outside the root that pointed at a file inside it has no
  // base of its own, so any in-root server's base is borrowed.
  const base = conn.rootBase || [...conns.values()].find((c) => c.rootBase)?.rootBase;
  return base ? `${base}/${encPath(path)}` : absUri(path);
}

/**
 * The tab path for a server URI: root-relative inside the served root, absolute
 * inside a workspace outside it, null anywhere else (an installed package, the
 * stdlib). Every connection's root is tried and the longest match wins, so the
 * order servers started in does not matter.
 */
export function pathForUri(uri: string): string | null {
  if (!/^file:\/\//.test(uri)) return null;
  const abs = hostPathOf(uri);
  let best: string | null = null;
  let bestLen = -1;
  for (const c of conns.values()) {
    const absFolder = isAbsPath(c.entry.folder);
    const base = absFolder ? c.entry.folder.replace(/\/+$/, '') : c.rootBase ? hostPathOf(c.rootBase) : '';
    if (!base || base.length <= bestLen) continue;
    if (abs !== base && !abs.startsWith(base + '/')) continue;
    bestLen = base.length;
    // A workspace outside the root names its tabs by absolute path.
    best = absFolder ? abs : abs === base ? '' : abs.slice(base.length + 1);
  }
  return best;
}

/**
 * Where a server URI opens in a tab: root-relative inside the served root, the
 * absolute path outside it (installed packages in a uv cache or a venv above
 * the root, the stdlib). The server reads an absolute path anywhere, so the
 * file opens like one picked in Open File. Null for a non-file URI (ty's
 * `vendored://` typeshed).
 */
export function openPathForUri(uri: string): string | null {
  const rel = pathForUri(uri);
  if (rel != null) return rel;
  if (!/^file:\/\//.test(uri)) return null;
  return hostPathOf(uri);
}

// Which server answered with a location no server's folder holds, by tab
// path: an installed package outside the root (absolute path), or one in a
// venv inside the root but outside the folder of the server that found it
// (root-relative path). A tab opened there asks that same server, so the next
// F12 inside the package resolves against the environment that found it. Lost
// on reload; `connFor` then falls back to any server of a matching kind for an
// absolute path, and to nothing for a relative one.
const extOrigin = new Map<string, string>();

// The same paths, kept for this browser tab so a reload does not unlock an
// installed package that was opened read-only.
const REACHED_KEY = 'ghmd.lspReached';
const reached = new Set<string>((() => {
  try { return JSON.parse(sessionStorage.getItem(REACHED_KEY) ?? '[]'); } catch { return []; }
})());

/**
 * Notes that `conn` pointed at `path`, when no server's folder holds `path`.
 * Inside the root only installed-package folders count: a project file in a
 * sibling workspace should start that workspace's own server instead.
 */
export function rememberOrigin(path: string, conn: Conn) {
  if (folderConn(path) || homeExercise(path)) return;
  if (!isAbsPath(path) && !LIBRARY_DIR.test(path)) return;
  extOrigin.set(path, conn.entry.id);
  if (reached.has(path)) return;
  reached.add(path);
  try { sessionStorage.setItem(REACHED_KEY, JSON.stringify([...reached])); } catch {}
}
const LIBRARY_DIR = /(^|\/)(site-packages|dist-packages|node_modules|\.venv|venv|typeshed)\//;

// --- workspace ---------------------------------------------------------------

class GmdFile implements WorkspaceFile {
  views: EditorView[];
  // Set while the file has no editor but its tab is still open: the tab
  // buffer text the server was last given, so an unchanged buffer is a
  // cheap reference compare.
  parkedText: string | null = null;
  constructor(public uri: string, public languageId: string, public version: number, public doc: Text, view: EditorView) {
    this.views = [view];
  }
  getView(main?: EditorView) {
    return main && this.views.includes(main) ? main : (this.views[0] ?? null);
  }
}

// The stock workspace refuses a second view on one file; split editors and the
// merge view can show the same path twice, so this one counts views and syncs
// from the first. Cross-file jumps go through the shell's open-request event.
//
// A file stays open on the server for as long as its tab is open, not only
// while its editor is mounted (only the active tab of a group has one). With
// no editor the file is parked: the tab's buffer is what the server sees,
// re-read on every sync. Closing it on a tab switch made the server read the
// file from disk, so an unsaved buffer (a rename applied to a tab in the
// background) showed false errors in the files that import it.
class GmdWorkspace extends Workspace {
  files: GmdFile[] = [];
  private versions: Record<string, number> = Object.create(null);

  private next(uri: string) {
    return (this.versions[uri] = (this.versions[uri] ?? -1) + 1);
  }

  // A library file opened by go to definition has its tab under the absolute
  // path, so it parks like any other tab instead of being closed on a switch.
  private tabBuffer(uri: string): string | null {
    const path = openPathForUri(uri);
    return path == null ? null : tabText(path);
  }

  private drop(file: GmdFile) {
    this.files = this.files.filter((f) => f !== file);
    if (this.client.connected) this.client.didClose(file.uri);
  }

  // A parked file's tab buffer against what the server has: the whole text
  // goes over when it moved, and the file is closed once its tab is gone.
  // Lazy on purpose: the client syncs before every request, and the shell has
  // no tab-closed event to hook.
  private syncParked(file: GmdFile): WorkspaceFileUpdate | null {
    const buf = this.tabBuffer(file.uri);
    if (buf == null) { this.drop(file); return null; }
    if (buf === file.parkedText) return null;
    file.parkedText = buf;
    // Split as EditorState splits a doc, so a later editor's text compares equal.
    const doc = Text.of(buf.split(/\r\n?|\n/));
    if (doc.eq(file.doc)) return null;
    const prevDoc = file.doc;
    const changes = ChangeSet.of([{ from: 0, to: prevDoc.length, insert: doc }], prevDoc.length);
    file.doc = doc;
    file.version = this.next(file.uri);
    return { changes, file, prevDoc };
  }

  syncFiles(): readonly WorkspaceFileUpdate[] {
    const out: WorkspaceFileUpdate[] = [];
    // A copy: syncParked can drop files from the list.
    for (const file of [...this.files]) {
      if (!file.views.length) {
        const u = this.syncParked(file);
        if (u) out.push(u);
        continue;
      }
      const view = file.views[0];
      const plugin = view && LSPPlugin.get(view);
      if (!plugin) continue;
      const changes = plugin.unsyncedChanges;
      if (changes.empty) continue;
      out.push({ changes, file, prevDoc: file.doc });
      file.doc = view.state.doc;
      file.version = this.next(file.uri);
      plugin.clear();
    }
    return out;
  }

  openFile(uri: string, languageId: string, view: EditorView) {
    const have = this.files.find((f) => f.uri === uri);
    if (have) {
      const wasParked = !have.views.length;
      have.views.push(view);
      if (!wasParked) return;
      // Back on screen. The new editor starts from the tab buffer, which can
      // be ahead of the server; send it whole so the editor's own changes
      // apply on top of the same text. A notification, not a syncFiles entry:
      // the client reads file.doc when it sends, so two entries for one file
      // in one sync would both carry the later text.
      have.parkedText = null;
      if (view.state.doc.eq(have.doc)) return;
      have.doc = view.state.doc;
      have.version = this.next(uri);
      if (this.client.connected) {
        this.client.notification('textDocument/didChange', {
          textDocument: { uri, version: have.version },
          contentChanges: [{ text: have.doc.toString() }],
        });
      }
      return;
    }
    const file = new GmdFile(uri, languageId, this.next(uri), view.state.doc, view);
    this.files.push(file);
    if (this.client.connected) this.client.didOpen(file);
  }

  closeFile(uri: string, view: EditorView) {
    const file = this.files.find((f) => f.uri === uri);
    if (!file) return;
    // Unsent changes are tracked on the first view. When that one goes while a
    // peek on the same file stays, flush them first and start the survivor
    // from a clean slate, or its next sync resends edits the server has.
    const wasFirst = file.views[0] === view && file.views.length > 1;
    if (wasFirst) this.client.sync();
    file.views = file.views.filter((v) => v !== view);
    if (wasFirst) LSPPlugin.get(file.views[0])?.clear();
    if (file.views.length) return;
    // Its tab is still open (a tab switch): park it rather than close it, and
    // send whatever the buffer holds that the server lacks.
    if (this.tabBuffer(uri) != null) {
      file.parkedText = null;
      if (this.client.connected) this.client.sync();
      return;
    }
    this.drop(file);
  }

  async displayFile(uri: string): Promise<EditorView | null> {
    const path = openPathForUri(uri);
    if (path != null) {
      window.dispatchEvent(new CustomEvent('gmd:open-request', { detail: { kind: 'file', path } }));
    }
    return null;
  }
}

// Hover and completion docs are server Markdown rendered to HTML. The server
// is local and trusted, but its text quotes the user's own source; strip
// anything executable all the same.
function sanitizeHTML(html: string): string {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  for (const el of doc.body.querySelectorAll('script,style,iframe,object,embed,link,meta,form')) el.remove();
  for (const el of doc.body.querySelectorAll('*')) {
    for (const a of [...el.attributes]) {
      if (/^on/i.test(a.name) || (/^(href|src|xlink:href)$/i.test(a.name) && /^\s*javascript:/i.test(a.value))) {
        el.removeAttribute(a.name);
      }
    }
  }
  return doc.body.innerHTML;
}

// The package's hover is a bare div of server Markdown with no size limit, so
// a long docstring became one unbounded line across the whole editor. Lay it
// out as VS Code does: a bounded card that scrolls, the signature (the
// server's leading code fence) on top above a rule, prose that wraps, and code
// blocks that scroll sideways inside the card rather than widening it.
// Colours come from the editor theme (`.cm-tooltip` in monokai-dimmed.ts);
// only layout lives here, so the light theme gets the same shape.
const hoverCard = EditorView.baseTheme({
  '.cm-tooltip.cm-tooltip-hover:has(> .cm-lsp-hover-tooltip)': {
    borderRadius: '4px',
    boxShadow: '0 2px 8px rgba(0,0,0,0.36)',
  },
  '.cm-tooltip .cm-lsp-hover-tooltip': {
    boxSizing: 'border-box',
    maxWidth: 'min(700px, calc(100vw - 48px))',
    maxHeight: 'min(420px, 50vh)',
    overflow: 'auto',
    padding: '0',
    fontFamily: 'system-ui, -apple-system, "Segoe UI", sans-serif',
    fontSize: '13px',
    lineHeight: '1.45',
    whiteSpace: 'normal',
    overflowWrap: 'anywhere',
  },
  // `.cm-tooltip` in front outranks the package's own `p, pre { margin: 2px 0 }`.
  '.cm-tooltip .cm-lsp-hover-tooltip > *, .cm-tooltip .cm-lsp-hover-tooltip p': { margin: '6px 10px' },
  '.cm-lsp-hover-tooltip code': {
    fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
    fontSize: '12px',
  },
  '.cm-lsp-hover-tooltip :not(pre) > code': {
    padding: '0 3px',
    borderRadius: '3px',
    backgroundColor: 'rgba(128,128,128,0.17)',
  },
  '.cm-lsp-hover-tooltip pre': {
    whiteSpace: 'pre',
    overflowX: 'auto',
    overflowWrap: 'normal',
    lineHeight: '1.4',
  },
  '.cm-lsp-hover-tooltip pre code': { fontSize: '12.5px' },
  // The signature wraps, as VS Code's does: it has to be read whole, and a
  // long parameter list is the usual reason a hover is wide.
  '.cm-lsp-hover-tooltip > pre:first-child': {
    margin: '0',
    padding: '6px 10px',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    borderBottom: '1px solid rgba(128,128,128,0.35)',
  },
  '.cm-lsp-hover-tooltip > pre:only-child': { borderBottom: 'none' },
  // Some servers put their own `---` under the signature; one rule is enough.
  '.cm-lsp-hover-tooltip > pre:first-child + hr': { display: 'none' },
  '.cm-lsp-hover-tooltip hr': {
    border: 'none',
    borderTop: '1px solid rgba(128,128,128,0.35)',
    margin: '6px 0',
  },
  '.cm-lsp-hover-tooltip ul, .cm-lsp-hover-tooltip ol': { paddingLeft: '22px' },
  '.cm-lsp-hover-tooltip h1, .cm-lsp-hover-tooltip h2, .cm-lsp-hover-tooltip h3, .cm-lsp-hover-tooltip h4': {
    fontSize: '13px',
    fontWeight: '600',
  },
  // The card beside the completion list. Without a limit a long definition
  // runs off the bottom of the window, where it cannot be scrolled to.
  '.cm-tooltip .cm-lsp-completion-documentation': {
    maxHeight: 'min(420px, 50vh)',
    margin: '0 -9px',
    padding: '0 9px',
    overflow: 'auto',
    whiteSpace: 'normal',
    overflowWrap: 'anywhere',
  },
  '.cm-tooltip .cm-lsp-completion-documentation p, .cm-tooltip .cm-lsp-completion-documentation pre': { margin: '6px 0' },
  '.cm-lsp-completion-documentation pre': { whiteSpace: 'pre', overflowX: 'auto', overflowWrap: 'normal' },
  '.cm-lsp-completion-documentation ul, .cm-lsp-completion-documentation ol': { paddingLeft: '22px' },
});

// --- connections -------------------------------------------------------------

function wsTransport(ws: WebSocket, conn: Conn): Transport {
  const handlers = new Set<(v: string) => void>();
  ws.addEventListener('message', (e) => {
    if (typeof e.data !== 'string') return;
    // The package refuses every server request; workspace/applyEdit (which the
    // bridge forwards) is answered here instead.
    if (e.data.includes('"method"') && e.data.includes('"id"')) {
      const msg = JSON.parse(e.data) as { id?: number | string; method?: string; params?: unknown };
      const answer = msg.id != null && msg.method ? answerServerRequest(conn, msg as { id: number; method: string }) : null;
      if (answer) {
        void answer.then((result) => {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
        });
        return;
      }
    }
    for (const h of handlers) h(e.data);
  });
  return {
    send(m) {
      if (ws.readyState !== WebSocket.OPEN) throw new Error('language server socket closed');
      ws.send(m);
    },
    subscribe(h) { handlers.add(h); },
    unsubscribe(h) { handlers.delete(h); },
  };
}

function attach(conn: Conn) {
  if (conn.dead) return;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/api/lsp?id=${encodeURIComponent(conn.entry.id)}`);
  conn.ws = ws;
  ws.addEventListener('open', () => {
    if (conn.ws !== ws) return;
    // The bridge answers a repeat initialize from its cache, so the same
    // client object survives a dropped socket and every editor plugin built
    // from it stays valid.
    conn.client.connect(wsTransport(ws, conn));
    conn.client.initializing.then(() => emit(), () => {});
  });
  ws.addEventListener('close', (e) => {
    if (conn.ws !== ws) return;
    conn.ws = null;
    if (conn.client.connected) conn.client.disconnect();
    // 4000 = a newer attach (another window) took the server over. Retrying on
    // a timer would evict that window in turn, every few seconds, forever.
    if (e.code === 4000) { conn.evicted = true; return; }
    if (!conn.dead) setTimeout(() => void refreshServers(), 3000);
  });
}

function makeConn(entry: ServerEntry): Conn {
  const client = new LSPClient({
    rootUri: entry.rootUri,
    timeout: 10_000,
    workspace: (c) => new GmdWorkspace(c),
    sanitizeHTML,
    extensions: [
      // Auto-import: resolve on highlight, import edits applied with the item.
      lspCompletion(),
      // In an array on purpose: LSPClient keeps a config entry only when it is
      // an array or has `.extension`, and the bare Prec wrapper baseTheme
      // returns is neither, so it would be dropped without a warning.
      [hoverCard],
      signatureHelp({ keymap: false }),
      // Diagnostics in full, the hover card, quick fixes, rename, format.
      lspFeatures(entry.id),
      errorLens,
    ],
  });
  return { entry, client, rootBase: rootBaseOf(entry), ws: null, dead: false, evicted: false };
}

let inflight: Promise<void> | null = null;

export function refreshServers(): Promise<void> {
  if (inflight) return inflight;
  inflight = (async () => {
    let list: ServerEntry[] = [];
    try {
      const r = await fetch(lspListUrl());
      if (r.ok) {
        const d = (await r.json()) as { servers?: ServerEntry[]; kinds?: unknown; scripts?: unknown; exerciseHome?: string | null };
        list = d.servers ?? [];
        setLspKinds(d.kinds);
        setScriptMode(d.scripts);
        exerciseHome = (d.exerciseHome ?? '').replace(/\/+$/, '');
      }
    } catch { /* no bridge on this server: behave as if none run */ }
    const live = list.filter((s) => s.state !== 'exited');
    let changed = false;
    for (const [id, c] of conns) {
      if (live.some((s) => s.id === id)) continue;
      c.dead = true;
      c.ws?.close();
      if (c.client.connected) c.client.disconnect();
      conns.delete(id);
      dropServer(id);
      changed = true;
    }
    for (const s of live) {
      const have = conns.get(s.id);
      if (have) {
        have.entry = s;
        if (!have.ws && !have.evicted && s.state === 'running') attach(have);
        continue;
      }
      const c = makeConn(s);
      conns.set(s.id, c);
      changed = true;
      if (s.state === 'running') attach(c);
    }
    // A server still starting is polled until it runs.
    if (live.some((s) => s.state === 'starting')) setTimeout(() => void refreshServers(), 1500);
    if (changed) emit();
  })().finally(() => { inflight = null; });
  return inflight;
}

// Where exercises are kept, as the server names it; '' until the first list,
// and on a server without such a folder.
let exerciseHome = '';

/**
 * True for a file of an exercise kept outside the served root. It is the
 * user's own file, so it gets servers of its own, unlike a library there.
 */
function homeExercise(path: string): boolean {
  if (!exerciseHome || !isAbsPath(path) || !path.startsWith(exerciseHome + '/')) return false;
  const inside = path.slice(exerciseHome.length);
  return /\/teaching-exercises\/[^/]+\/[^/]+\//.test(inside) && !LIBRARY_DIR.test(inside);
}

/** The connection whose folder holds `path` and whose language matches; deepest folder wins. */
function folderConn(path: string): Conn | null {
  const lang = lspLanguageFor(path);
  if (!lang) return null;
  const abs = isAbsPath(path);
  let best: Conn | null = null;
  let bestLen = -1;
  for (const c of conns.values()) {
    if (!lang.kinds.includes(c.entry.kind)) continue;
    const absFolder = isAbsPath(c.entry.folder);
    // A server inside the root (its folder '' included) never covers an
    // absolute path: a root server matched everything by prefix and sent the
    // library file over as a phantom file under the root.
    if (abs !== absFolder) continue;
    const f = absFolder ? c.entry.folder.replace(/\/+$/, '') : c.entry.folder.replace(/^\/+|\/+$/g, '');
    if (f && path !== f && !path.startsWith(f + '/')) continue;
    if (c.entry.exercises && !/^\/\d{8}(-\d+)?\/teaching-exercises\//.test(path.slice(f.length))) continue;
    if (f.length > bestLen) { best = c; bestLen = f.length; }
  }
  return best;
}

/**
 * The connection that serves `path`: the server whose folder holds it, else,
 * for a file go to definition reached outside every server's folder, the
 * server that pointed there.
 */
export function connFor(path: string): Conn | null {
  const lang = lspLanguageFor(path);
  if (!lang) return null;
  const own = folderConn(path);
  if (own) return own;
  const origin = conns.get(extOrigin.get(path) ?? '');
  if (origin && lang.kinds.includes(origin.entry.kind)) return origin;
  // An exercise waits for its own server: any other one lacks its project.
  if (!isAbsPath(path) || homeExercise(path)) return null;
  // Outside every root with no origin (a restored tab has lost it): any
  // server of the kind, one serving a single script first.
  const kin = [...conns.values()].filter((c) => lang.kinds.includes(c.entry.kind));
  return kin.find((c) => c.entry.script) ?? kin[0] ?? null;
}

/** True for an absolute path no server folder holds, exercises aside: a library file. */
export function outsideRoots(path: string): boolean {
  return isAbsPath(path) && !homeExercise(path) && pathForUri(absUri(path)) == null;
}

/**
 * A file served as read-only reference, with no diagnostics, rename or
 * autostart: a library outside every root, or one go to definition reached
 * inside the root but outside every server's folder (a venv's site-packages
 * next to the workspace whose server found it).
 */
export function referenceOnly(path: string): boolean {
  if (!path) return false;
  return outsideRoots(path) || (!isAbsPath(path) && !folderConn(path) && extOrigin.has(path));
}

/**
 * A file the editor must not write to: one a language server led to, outside
 * every project folder. Narrower than `referenceOnly`, which is also true for
 * any absolute path: a file the user opened from anywhere stays editable.
 */
export function frozenLibrary(path: string): boolean {
  return referenceOnly(path) && reached.has(path);
}

/**
 * A server covers `path` but cannot answer yet: still starting, or its socket
 * is down. Go to definition waits on this rather than guessing.
 */
export function lspPendingFor(path: string): boolean {
  const c = connFor(path);
  return !!c && (c.entry.state === 'starting' || !c.client.connected) && !c.evicted;
}

/**
 * The editor extension for `path`, or null when no server covers it. A
 * gitignored file is served like any other: the user opened it, and a server
 * only ever gets didOpen for files the user opens, so this never makes a
 * server index an ignored folder. The bridge keeps ignored folders out of
 * navigation results unless a file under them is open.
 */
export async function lspFor(path: string): Promise<{ conn: Conn; uri: string; extension: Extension } | null> {
  if (!path) return null;
  // The mode and the exercise folder come with the first server list.
  if (inflight && (isAbsPath(path) || /\.pyi?$/i.test(path))) await inflight;
  const conn = connFor(path);
  const id = languageIdFor(path);
  if (!id) return null;
  // A library file is served by whoever pointed at it, as read-only
  // reference: no own server and no autostart for a path in a uv cache or a
  // venv, which would start a server rooted in site-packages.
  if (referenceOnly(path)) {
    if (!conn) return null;
    const uri = uriFor(conn, path);
    return { conn, uri, extension: conn.client.plugin(uri, id) };
  }
  // A server of its own is on the way: the workspace's would report its imports
  // as missing. `gmd:lsp-changed` brings the editor back here.
  if (!conn?.entry.script && mayHaveOwnServer(path) && await ownServerFor(path)) return null;
  // Nothing serves it yet: start what this workspace remembered for it. The
  // `gmd:lsp-changed` that follows makes the editor ask again.
  if (!conn) {
    void autostartFor(path);
    return null;
  }
  const uri = uriFor(conn, path);
  return { conn, uri, extension: conn.client.plugin(uri, id) };
}

if (typeof window !== 'undefined') {
  // Using this window (focusing it, or starting/stopping a server from it)
  // takes back any server another window had taken over.
  const reclaim = () => {
    for (const c of conns.values()) c.evicted = false;
    void refreshServers();
  };
  window.addEventListener('gmd:lsp-changed', reclaim);
  // The old server of a swap may still be listed while it stops; drop it now
  // so no tab reattaches to it (both serve the same folder).
  window.addEventListener('gmd:lsp-replaced', (e) => {
    const { id, replaces } = (e as CustomEvent<{ id: string; replaces: string }>).detail;
    const old = conns.get(replaces);
    if (!old) return;
    old.dead = true;
    old.ws?.close();
    if (old.client.connected) old.client.disconnect();
    conns.delete(old.entry.id);
    dropServer(old.entry.id);
    // Library tabs the old server pointed at move to its replacement, which
    // serves the same environment (plus the new package), so their next F12
    // still resolves there. `connFor` skips an id not connected yet.
    for (const [p, from] of extOrigin) if (from === old.entry.id) extOrigin.set(p, id);
  });
  window.addEventListener('focus', () => {
    if ([...conns.values()].some((c) => c.evicted)) reclaim();
  });
  void refreshServers();
}
