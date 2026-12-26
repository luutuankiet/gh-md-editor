// Control plane for the server's opt-in language servers (`/api/lsp`), shared
// by the bottom panel, the status bar item, the command palette and the
// editor client. The kinds come from the server's registry (GET /api/lsp
// `kinds`); the list below is only what shows before the first answer.

import { choice } from './toasts.svelte';

export type LspKind = string;

export interface LspKindSpec {
  kind: LspKind;
  label: string;
  // extension (no dot, lower case) -> LSP language id announced for it
  extensions: Record<string, string>;
  // exact base name -> language id
  filenames: Record<string, string>;
  // base-name glob with `*` -> language id
  globs: Record<string, string>;
  // Absent until the server answers. `install` is set for servers that are
  // never downloaded; `onPath` says whether their binary was found.
  install?: string | null;
  onPath?: boolean;
  hasDownload?: boolean;
  explicitOnly?: boolean;
  // Helpers the server runs from PATH, such as shellcheck for bash.
  tools?: { bin: string; gives: string; install: string; found: boolean }[];
}

/** How to install `k` when it cannot start from here, else null. */
export function missingInstall(k: LspKindSpec | undefined): string | null {
  return k && k.install && !k.hasDownload && k.onPath === false ? k.install : null;
}

const FALLBACK: LspKindSpec[] = [
  {
    kind: 'tsgo',
    label: 'TypeScript 7 (tsgo)',
    // TS 7 needs the *react ids to parse JSX.
    extensions: {
      ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'typescriptreact',
      js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascriptreact',
    },
    filenames: {},
    globs: {},
  },
  { kind: 'ty', label: 'Python (ty)', extensions: { py: 'python', pyi: 'python' }, filenames: {}, globs: {} },
  { kind: 'yaml', label: 'YAML (yaml-language-server)', extensions: { yml: 'yaml', yaml: 'yaml' }, filenames: {}, globs: {} },
  { kind: 'json', label: 'JSON (vscode-json-language-server)', extensions: { json: 'json', jsonc: 'jsonc' }, filenames: {}, globs: {} },
  {
    kind: 'dockerfile',
    label: 'Dockerfile (docker-langserver)',
    extensions: { dockerfile: 'dockerfile', containerfile: 'dockerfile' },
    filenames: { Dockerfile: 'dockerfile', Containerfile: 'dockerfile' },
    globs: { 'Dockerfile.*': 'dockerfile', 'Containerfile.*': 'dockerfile' },
  },
];

// Mutated in place so every reader (components and plain modules) sees updates.
export const LSP_KINDS: LspKindSpec[] = $state(FALLBACK);

/** Replaces the kinds with the server's registry; a malformed answer is ignored. */
export function setLspKinds(kinds: unknown) {
  if (!kinds || typeof kinds !== 'object') return;
  const next: LspKindSpec[] = [];
  type Wire = Partial<LspKindSpec> & { download?: unknown };
  for (const [kind, k] of Object.entries(kinds as Record<string, Wire>)) {
    if (!k || typeof k !== 'object') continue;
    next.push({
      kind,
      label: k.label ?? kind,
      extensions: k.extensions ?? {},
      filenames: k.filenames ?? {},
      globs: k.globs ?? {},
      install: k.install ?? null,
      onPath: k.onPath,
      hasDownload: !!k.download,
      explicitOnly: !!k.explicitOnly,
      tools: Array.isArray(k.tools) ? k.tools : [],
    });
  }
  if (!next.length) return;
  if (JSON.stringify(next) === JSON.stringify($state.snapshot(LSP_KINDS))) return;
  LSP_KINDS.splice(0, LSP_KINDS.length, ...next);
}

export function lspLabel(kind: string): string {
  return LSP_KINDS.find((k) => k.kind === kind)?.label ?? kind;
}

const globRe = (glob: string) =>
  new RegExp('^' + glob.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');

/** The language id `spec` announces for `path`, or null; same order as the server. */
export function languageIdOf(spec: LspKindSpec, path: string): string | null {
  const base = path.slice(path.lastIndexOf('/') + 1);
  if (Object.hasOwn(spec.filenames, base)) return spec.filenames[base];
  const dot = base.lastIndexOf('.');
  if (dot >= 0) {
    const ext = base.slice(dot + 1).toLowerCase();
    if (Object.hasOwn(spec.extensions, ext)) return spec.extensions[ext];
  }
  for (const [glob, id] of Object.entries(spec.globs)) if (globRe(glob).test(base)) return id;
  return null;
}

/** Every kind that can serve `path`, with the language id the first one announces. */
export function lspLanguageFor(path: string): { kinds: LspKind[]; id: string } | null {
  let id: string | null = null;
  const kinds: LspKind[] = [];
  for (const k of LSP_KINDS) {
    const l = languageIdOf(k, path);
    if (!l) continue;
    id ??= l;
    kinds.push(k.kind);
  }
  return id ? { kinds, id } : null;
}

// The browser's `?folder=` value: the workspace the server remembers
// per-workspace choices (autostart, settings) under.
export function currentWorkspace(): string {
  return new URLSearchParams(location.search).get('folder') ?? '';
}

// The open project for a route that treats '' as none: '.' when the window has
// the served folder itself open (`?folder=`), '' when it has no folder.
export function openProject(): string {
  const folder = new URLSearchParams(location.search).get('folder');
  return folder === null ? '' : folder || '.';
}

// The servers list for this window: only servers its own workspace started.
export const lspTopic = () => `lsp:${currentWorkspace()}`;
export const lspListUrl = () => `/api/lsp?workspace=${encodeURIComponent(currentWorkspace())}`;

// Every workspace's servers, for the panel that manages them all. Never for
// picking a server to talk to: a window only uses its own workspace's.
export const lspListAllUrl = () => '/api/lsp';

// A workspace as the list entries name it ('.' for the served root) or as
// ?folder= does ('' for it), in one form for comparing.
export function sameWorkspace(a: string, b: string): boolean {
  const norm = (w: string) => w.replace(/^\.?\/+|\/+$/g, '').replace(/^\.$/, '');
  return norm(a) === norm(b);
}

const changed = () => window.dispatchEvent(new CustomEvent('gmd:lsp-changed'));

// Starts one server for `folder` (relative to the served root, '' = root) and
// remembers it for this workspace, so it starts again when a matching file
// opens. When nothing is installed locally the server answers 409 with the
// npx/uvx line it would run; that only happens after the user agrees to it.
// Resolves to an error message, or null on success or on a declined download.
// `workspace` defaults to this window's; the LSP panel passes another one to
// start a server for a different workspace.
// `signal` cancels a start: an abort mid-request closes the connection, which
// the server reads as "stop what this request started"; one that lands after
// the reply stops the server it started. Cancelled resolves null, like success.
export async function startLanguageServer(kind: LspKind, folder: string, workspace: string = currentWorkspace(), signal?: AbortSignal): Promise<string | null> {
  const post = (allowDownload: boolean) =>
    fetch('/api/lsp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind, folder, allowDownload, workspace }),
      signal,
    });
  // With a signal, note which servers exist first: an abort that crosses the
  // reply in flight leaves a server neither side knows to stop, found below.
  const ids = async () => { try { return new Set<string>(((await (await fetch(lspListAllUrl(), { cache: 'no-store' })).json()).servers ?? []).map((s: { id: string }) => s.id)); } catch { return null; } };
  const before = signal ? await ids() : null;
  try {
    let r = await post(false);
    if (r.status === 409) {
      const d = await r.json().catch(() => ({}));
      const pick = await choice(`No local ${kind} found for ${folder || 'the served root'}. Download and run it with: ${d.command ?? '(unknown command)'}`, ['Download', 'Cancel'], { key: `lsp-dl:${kind}`, signal });
      if (pick !== 'Download' || signal?.aborted) return null;
      r = await post(true);
    }
    if (!r.ok) {
      const d = await r.json().catch(() => ({}));
      return d.error ?? `start failed: HTTP ${r.status}`;
    }
    if (signal?.aborted) {
      const d = await r.json().catch(() => ({}));
      if (d.id) await stopLanguageServer(d.id, true);
    }
    return null;
  } catch (e) {
    if (signal?.aborted) {
      const after = before && (await ids());
      for (const id of after ?? []) if (!before?.has(id)) await stopLanguageServer(id, true);
      return null;
    }
    return String((e as Error)?.message ?? e);
  } finally {
    changed();
  }
}

async function call(url: string, init: RequestInit, what: string): Promise<string | null> {
  try {
    const r = await fetch(url, init);
    if (!r.ok && r.status !== 404) {
      const d = await r.json().catch(() => ({}));
      return d.error ?? `${what} failed: HTTP ${r.status}`;
    }
    return null;
  } catch (e) {
    return String((e as Error)?.message ?? e);
  } finally {
    changed();
  }
}

// `forget` also drops it from this workspace's remembered servers, so it does
// not start again on its own.
export function stopLanguageServer(id: string, forget: boolean): Promise<string | null> {
  return call(`/api/lsp?id=${encodeURIComponent(id)}${forget ? '&forget=1' : ''}`, { method: 'DELETE' }, 'stop');
}

export function restartLanguageServer(id: string): Promise<string | null> {
  return call('/api/lsp/restart', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id }),
  }, 'restart');
}

/** The server's stderr and window/logMessage lines, as plain text. */
export async function fetchLspLog(id: string): Promise<string> {
  try {
    const r = await fetch(`/api/lsp/log?server=${encodeURIComponent(id)}`, { cache: 'no-store' });
    return r.ok ? await r.text() : `log unavailable: HTTP ${r.status}`;
  } catch (e) {
    // A thrown fetch never reached the server. The query is `server=`, not
    // `id=`, because EasyPrivacy blocks any URL containing `/log?id=`; say so
    // in case some other content blocker has a rule of its own.
    return `${String((e as Error)?.message ?? e)}\n\nThe request never reached the server. A content blocker (uBlock Origin, for example) may have stopped it; allow this site in it and try again.`;
  }
}

// Asks the server to start whatever this workspace remembered for `path`.
// Once per path per page load; true when something started.
const autostartTried = new Set<string>();
export async function autostartFor(path: string): Promise<boolean> {
  if (autostartTried.has(path)) return false;
  autostartTried.add(path);
  try {
    const r = await fetch('/api/lsp/autostart', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspace: currentWorkspace(), path }),
    });
    if (!r.ok) return false;
    const d = (await r.json().catch(() => ({}))) as { started?: unknown[] };
    if (!d.started?.length) return false;
    changed();
    return true;
  } catch {
    return false;
  }
}

// Python files that get a server of their own whatever else is running: those
// in exercise folders, or any script when the user's settings say so. The
// bridge decides; this only keeps ordinary files from asking.
let scriptMode: { mode: string; exercises: boolean } = { mode: 'off', exercises: false };
export function setScriptMode(v: unknown) {
  if (v && typeof v === 'object') scriptMode = v as typeof scriptMode;
}
export function mayHaveOwnServer(path: string): boolean {
  if (!/\.pyi?$/i.test(path)) return false;
  if (scriptMode.mode === 'all') return true;
  return scriptMode.mode === 'exercises' && scriptMode.exercises && /(^|\/)teaching-exercises\/[^/]+\/[^/]+\//.test(path);
}

// The server may be stopped while the page is open (idle, or to make room), so
// a path asks again, but not more often than this.
const ASK_AGAIN_MS = 30_000;
const scriptAsked = new Map<string, { at: number; answer: Promise<boolean> }>();
/** Asks for `path`'s own server; true when one runs or just started. */
export function ownServerFor(path: string): Promise<boolean> {
  const last = scriptAsked.get(path);
  if (last && Date.now() - last.at < ASK_AGAIN_MS) return last.answer;
  const answer = (async () => {
    try {
      const r = await fetch('/api/lsp/autostart', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspace: currentWorkspace(), path }),
      });
      const d = (await r.json().catch(() => ({}))) as { started?: { script?: unknown }[] };
      if (!r.ok || !d.started?.length) return false;
      changed();
      return d.started.some((s) => s.script);
    } catch {
      return false;
    }
  })();
  scriptAsked.set(path, { at: Date.now(), answer });
  return answer;
}

/**
 * The server swapped an exercise's server for a new one (after a package
 * install). Cached "a server is on the way" answers describe the old one, so
 * they go; the client drops `replaces` before refreshing, so open tabs attach
 * to the new server now instead of on the next poll.
 */
export function lspReplaced(id: string, replaces: string) {
  scriptAsked.clear();
  autostartTried.clear();
  window.dispatchEvent(new CustomEvent('gmd:lsp-replaced', { detail: { id, replaces } }));
  changed();
}

export interface LspOffer {
  kind: LspKind;
  label: string;
  // where to start it, relative to the served root
  folder: string;
  available: boolean;
  install: string | null;
}

/** The servers the server suggests for `path` (none running is assumed). */
export async function fetchLspOffers(path: string): Promise<LspOffer[]> {
  try {
    const r = await fetch(`/api/lsp/offer?path=${encodeURIComponent(path)}&workspace=${encodeURIComponent(currentWorkspace())}`, { cache: 'no-store' });
    if (!r.ok) return [];
    return ((await r.json()) as { offers?: LspOffer[] }).offers ?? [];
  } catch {
    return [];
  }
}

/** Stops every running language server; resolves to an error message or null. */
export function stopAllLanguageServers(): Promise<string | null> {
  return call('/api/lsp/stop-all', { method: 'POST' }, 'stop all');
}

/** Removes every Java index folder no running server uses. Shared npm and uv caches are never touched. */
export function clearUnusedLspCaches(): Promise<string | null> {
  return call('/api/lsp/caches?unused=1', { method: 'DELETE' }, 'clear caches');
}

const mb = (n: number | null | undefined) => (n == null ? '?' : `${(n / 1024 ** 2).toFixed(n < 10 * 1024 ** 2 ? 1 : 0)} MB`);

/** Disk used by language servers, as plain text for the log popup. */
export async function fetchLspCachesText(): Promise<string> {
  try {
    const r = await fetch('/api/lsp/caches', { cache: 'no-store' });
    if (!r.ok) return `caches unavailable: HTTP ${r.status}`;
    const d = (await r.json()) as {
      owned: { id: string; folder: string | null; folderExists: boolean | null; bytes: number | null; lastUsed: string; inUse: boolean }[];
      shared: { name: string; path: string; bytes: number | null; note: string }[];
      servers: number;
      policy: { jdtlsMaxAgeDays: number; jdtlsCapBytes: number; idleStopMinutes: number };
    };
    const lines: string[] = [];
    lines.push(`Running language servers: ${d.servers}`);
    lines.push(`Idle stop: ${d.policy.idleStopMinutes ? `after ${d.policy.idleStopMinutes} min with no editor attached` : 'off'}`);
    lines.push('');
    const total = d.owned.reduce((n, o) => n + (o.bytes ?? 0), 0);
    lines.push(`Owned by the IDE (Java index folders): ${d.owned.length}, ${mb(total)}`);
    lines.push(`  kept under ${mb(d.policy.jdtlsCapBytes)}; dropped after ${d.policy.jdtlsMaxAgeDays} days unused or when the project is gone`);
    for (const o of d.owned) {
      const tag = o.inUse ? 'in use' : o.folderExists === false ? 'project gone' : `last used ${o.lastUsed.slice(0, 10)}`;
      lines.push(`  ${o.id}  ${mb(o.bytes).padStart(8)}  ${tag}  ${o.folder ?? '(unknown project)'}`);
    }
    lines.push('');
    lines.push('Shared download caches (measured only, never cleared here):');
    for (const s of d.shared) lines.push(`  ${s.name.padEnd(4)} ${mb(s.bytes).padStart(8)}  ${s.path}\n       ${s.note}`);
    return lines.join('\n');
  } catch (e) {
    return String((e as Error)?.message ?? e);
  }
}
