// Client for the streamed /api/search endpoint; the record shapes are listed
// above apiSearch in server/index.mjs. The sidebar and the search editor use it; the param rules live here so a second caller
// cannot drift from them (exclude rides the glob list as '!pat', path=folder).

export interface SearchOpts {
  q: string;
  matchCase: boolean;
  word: boolean;
  regex: boolean;
  include: string;
  exclude: string;
  ignored: boolean;
  // Lines shown around each match in the search editor. Optional so tabs saved
  // before it existed still restore; absent means the default of 3.
  context?: number;
  // Result cap; absent means the server default (2000), max 20000.
  limit?: number;
}

// Split a files-to-include/exclude box on commas outside braces, so
// *.{ts,svelte} stays one glob instead of two broken halves.
export function splitGlobs(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of s) {
    if (ch === '{') depth++;
    else if (ch === '}') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur);
  return out.map((g) => g.trim()).filter(Boolean);
}

// VS Code reads a plain path (no glob characters) as a folder: src/lib means
// everything under it. rg would match the folder itself and nothing inside.
// ./src anchors at the root; a bare name matches at any depth.
export function normaliseGlob(g: string): string[] {
  let p = g.trim();
  const rooted = p.startsWith('./');
  if (rooted) p = p.slice(2);
  if (p.endsWith('/')) p = p.replace(/\/+$/, '');
  if (!p) return [];
  if (/[*?[{]/.test(p)) return [rooted ? p : g.trim().replace(/\/+$/, '')];
  return rooted || p.includes('/') ? [p, `${p}/**`] : [`**/${p}`, `**/${p}/**`];
}

export const DEFAULT_CONTEXT = 3;

// Tooltip for the include-ignored toggle in both views. Mirrors what the
// server's ignored=1 actually lifts and keeps out.
export const IGNORED_HELP =
  'Also search files and folders that .gitignore hides (tmp/, build output, nested repositories). ' +
  'Still skipped: .git, node_modules, .venv, venv, __pycache__, target, .next, .svelte-kit, .cache, .turbo and .env files ' +
  '(name one in files to include to search it), plus anything listed in .ignore or .rgignore.';

export function searchParams(o: SearchOpts, folder: string, withContext = false): URLSearchParams {
  const params = new URLSearchParams({ q: o.q });
  if (withContext) {
    const n = o.context ?? DEFAULT_CONTEXT;
    if (n > 0) params.set('ctx', String(n));
  }
  if (folder) params.set('path', folder);
  if (o.matchCase) params.set('case', '1');
  if (o.word) params.set('word', '1');
  if (o.regex) params.set('regex', '1');
  // rg lets the last matching glob win, so excludes go after includes. One
  // param per glob: a comma inside braces must reach rg intact.
  for (const g of splitGlobs(o.include).flatMap(normaliseGlob)) params.append('glob', g);
  for (const g of splitGlobs(o.exclude)) {
    for (const n of normaliseGlob(g.startsWith('!') ? g.slice(1) : g)) params.append('glob', `!${n}`);
  }
  if (o.ignored) params.set('ignored', '1');
  if (o.limit) params.set('limit', String(o.limit));
  return params;
}

// A long line arrives cut to a window: text is the window, off where it starts
// in the full line (len chars long). cols are whole-line offsets, so subtract
// off to draw them. more counts matches on the line that were not sent.
export interface HitExtra { off?: number; len?: number; more?: number }

// The final record of a stream.
export interface SearchDone {
  matches: number;
  files: number;
  truncated: boolean; // stopped early for any reason
  timedOut: boolean; // the server's time limit stopped it
  preempted: boolean; // stopped because newer searches took its slot
  limit: number; // the result cap that applied
}

export interface StreamHandlers {
  onFile: (path: string) => void;
  onHit: (line: number, text: string, cols: [number, number][], extra: HitExtra) => void;
  // len is set when a long context line arrives cut to its first part.
  onContext?: (line: number, text: string, len?: number) => void;
  // The current file reached the per-file cap; more matches exist in it.
  onCut?: (path: string, max: number) => void;
  // Called after each network chunk is parsed, so the caller can batch.
  onChunk?: () => void;
  onDone: (truncated: boolean, done: SearchDone) => void;
  onError: (msg: string) => void;
}

export async function streamSearch(params: URLSearchParams, h: StreamHandlers, signal: AbortSignal): Promise<void> {
  try {
    const res = await fetch(`/api/search?${params}`, { signal });
    if (!res.ok || !res.body) {
      const body = await res.json().catch(() => ({}));
      h.onError(body?.error ?? `HTTP ${res.status}`);
      return;
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let tail = '';
    let fin: SearchDone = { matches: 0, files: 0, truncated: false, timedOut: false, preempted: false, limit: 0 };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      tail += dec.decode(value, { stream: true });
      const lines = tail.split('\n');
      tail = lines.pop() ?? '';
      for (const raw of lines) {
        if (!raw) continue;
        let ev: any;
        try { ev = JSON.parse(raw); } catch { continue; }
        if (ev.t === 'f') h.onFile(ev.path);
        else if (ev.t === 'm') h.onHit(ev.line, ev.text ?? '', ev.cols ?? [], { off: ev.off, len: ev.len, more: ev.more });
        else if (ev.t === 'c') h.onContext?.(ev.line, ev.text ?? '', ev.len);
        else if (ev.t === 'cut') h.onCut?.(ev.path, ev.max);
        else if (ev.t === 'done') fin = { matches: ev.matches ?? 0, files: ev.files ?? 0, truncated: !!ev.truncated, timedOut: !!ev.timedOut, preempted: !!ev.preempted, limit: ev.limit ?? 0 };
        else if (ev.t === 'err') h.onError(ev.error);
      }
      h.onChunk?.();
    }
    h.onDone(fin.truncated, fin);
  } catch (e) {
    if ((e as Error)?.name !== 'AbortError') h.onError(String((e as Error)?.message ?? e));
  }
}
