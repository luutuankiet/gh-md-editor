// Links and pasteable context for files in this IDE, shared by the explorer's
// Copy link / Copy as context and the editor's Copy lines as link / as context.

// An address that opens this file in this IDE on any browser that can reach
// the host (a folder opens as its own workspace). The access token is left
// out on purpose: a link is meant to be pasted, the cookie already carries it.
// `rel` is the path relative to `folder`; `lines` is a 1-based line or range,
// which the app reads back on open and highlights.
export function ideLink(folder: string, rel: string, opts: { dir?: boolean; lines?: [number, number] } = {}): string {
  const enc = (s: string) => encodeURIComponent(s).replace(/%2F/g, '/');
  const base = `${location.origin}${location.pathname}`;
  if (opts.dir) return `${base}?folder=${enc(rel)}`;
  const l = opts.lines;
  const line = l ? `&line=${l[0] === l[1] ? l[0] : `${l[0]}-${l[1]}`}` : '';
  return `${base}?folder=${enc(folder)}&file=${enc(rel)}${line}`;
}

// The served root and its separator, fetched once. The explorer gets it as a
// prop; an editor asks here when it first needs an absolute path.
let rootP: Promise<{ root: string; sep: string } | null> | null = null;
export function serverRoot(): Promise<{ root: string; sep: string } | null> {
  rootP ??= fetch('/api/root').then((r) => (r.ok ? r.json() : null)).catch(() => null);
  return rootP;
}

export function absPath(info: { root: string; sep: string } | null, rel: string): string {
  if (!info) return rel;
  if (rel.startsWith('/')) return rel; // outside-root anchor: already absolute
  if (!rel) return info.root;
  return info.root + info.sep + rel.split('/').join(info.sep);
}

// One file in the copy-as-context shape. The explorer's copy is built by the
// server (apiContext in server/index.mjs, which ships unbundled and cannot
// import this); keep the two shapes identical: `<context>` around
// `<file src="...">` blocks, body on its own lines. Extra attributes such as
// lines and url follow src.
export function contextPayload(src: string, body: string, attrs: Record<string, string> = {}): string {
  // Unescaped, as the server writes src: the payload is read by people and
  // models, and an &amp; inside the url would break pasting it into a browser.
  return contextOf([{ src, body, attrs }]);
}

// Several files in one `<context>`, one block each.
export function contextOf(files: { src: string; body: string; attrs?: Record<string, string> }[]): string {
  const blocks = files.map(({ src, body, attrs = {} }) => {
    const extra = Object.entries(attrs).map(([k, v]) => ` ${k}="${v}"`).join('');
    return `<file src="${src}"${extra}>\n${body}\n</file>`;
  });
  return `<context>\n${blocks.join('\n')}\n</context>\n`;
}

// A link to lines of `path` (relative to the served root), opening in the
// workspace `folder` when the file is inside it.
export function lineLink(folder: string, path: string, lines: [number, number]): string {
  const ws = folder.replace(/\/+$/, '');
  return ideLink(ws, ws && path.startsWith(ws + '/') ? path.slice(ws.length + 1) : path, { lines });
}

// The 1-based line span a selection covers: first selected line to last, over
// every non-empty range. A range that ends at the very start of a line (a
// whole-line drag) does not count that line. Null when nothing is selected.
export function selectedLineSpan(
  doc: { lineAt(pos: number): { number: number; from: number } },
  ranges: readonly { from: number; to: number; empty: boolean }[],
): [number, number] | null {
  let a = Infinity, b = -Infinity;
  for (const r of ranges) {
    if (r.empty) continue;
    const first = doc.lineAt(r.from).number;
    const endLine = doc.lineAt(r.to);
    const last = endLine.from === r.to && endLine.number > first ? endLine.number - 1 : endLine.number;
    a = Math.min(a, first);
    b = Math.max(b, last);
  }
  return a === Infinity ? null : [a, b];
}
