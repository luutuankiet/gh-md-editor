// Client for the streamed /api/search endpoint (NDJSON: {t:'f',path},
// {t:'m',line,text,cols}, {t:'done',matches,files,truncated}, {t:'err',error}).
// The search editor tab uses it; the param rules live here so a second caller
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
}

export const DEFAULT_CONTEXT = 3;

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
  // rg lets the last matching glob win, so excludes go after includes.
  const globs = [
    ...o.include.split(',').map((g) => g.trim()).filter(Boolean),
    ...o.exclude.split(',').map((g) => g.trim()).filter(Boolean).map((g) => (g.startsWith('!') ? g : `!${g}`)),
  ];
  if (globs.length) params.set('glob', globs.join(','));
  if (o.ignored) params.set('ignored', '1');
  return params;
}

export interface StreamHandlers {
  onFile: (path: string) => void;
  onHit: (line: number, text: string, cols: [number, number][]) => void;
  onContext?: (line: number, text: string) => void;
  // Called after each network chunk is parsed, so the caller can batch.
  onChunk?: () => void;
  onDone: (truncated: boolean) => void;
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
    let truncated = false;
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
        else if (ev.t === 'm') h.onHit(ev.line, ev.text ?? '', ev.cols ?? []);
        else if (ev.t === 'c') h.onContext?.(ev.line, ev.text ?? '');
        else if (ev.t === 'done') truncated = !!ev.truncated;
        else if (ev.t === 'err') h.onError(ev.error);
      }
      h.onChunk?.();
    }
    h.onDone(truncated);
  } catch (e) {
    if ((e as Error)?.name !== 'AbortError') h.onError(String((e as Error)?.message ?? e));
  }
}
