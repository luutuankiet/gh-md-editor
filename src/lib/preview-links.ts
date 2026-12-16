// Where a link clicked in the server-mode markdown preview should go, when it
// points into the IDE rather than out of it. The preview's own document URL is
// the IDE page, so letting the browser follow `other.md` or `?file=other.md`
// reloads the whole IDE; the caller opens the target as a tab instead.
//
// Returns null for anything the IDE does not own (another origin, a mailto:,
// a same-origin path that is not a file link), which the browser keeps.

export type PreviewLinkTarget =
  | { kind: 'file'; file: string; line: string | null; dir: boolean; anchor: string | null }
  | { kind: 'other-workspace'; url: string };

const LINE_HASH = /^L\d+(-L?\d+)?$/i;
const norm = (p: string) => p.replace(/\/+$/, '');

function splitHash(hash: string): { line: string | null; anchor: string | null } {
  const h = hash.replace(/^#/, '');
  if (!h) return { line: null, anchor: null };
  if (LINE_HASH.test(h)) return { line: h, anchor: null };
  let anchor = h;
  try { anchor = decodeURIComponent(h); } catch { /* keep it raw */ }
  return { line: null, anchor };
}

// `abs` relative to the workspace root `ws`, with `..` for a path outside it.
export function relativeTo(ws: string, abs: string): string {
  if (!ws) return abs.replace(/^\/+/, '');
  if (abs === ws) return '.';
  if (abs.startsWith(ws + '/')) return abs.slice(ws.length + 1);
  const from = ws.split('/').filter(Boolean);
  const to = abs.split('/').filter(Boolean);
  let i = 0;
  while (i < from.length && i < to.length && from[i] === to[i]) i++;
  return [...from.slice(i).map(() => '..'), ...to.slice(i)].join('/');
}

/**
 * @param href   the anchor's raw `href` attribute, as written in the markdown
 * @param tabPath the path of the markdown tab the preview shows
 * @param folder the workspace this IDE tab shows (`?folder=`), '' for the root
 */
export function previewLinkTarget(href: string, tabPath: string, folder: string): PreviewLinkTarget | null {
  if (!href || href.startsWith('#')) return null;
  const ws = norm(folder);

  // An IDE link: `?folder=<ws>&file=<path>`, bare or as a same-origin URL.
  if (href.startsWith('?') || href.startsWith('//') || /^[a-z][a-z\d+.-]*:/i.test(href)) {
    let u: URL;
    try { u = new URL(href, location.origin + location.pathname); } catch { return null; }
    if (u.origin !== location.origin) return null;
    const q = u.searchParams;
    const file = q.get('file') ?? q.get('dir');
    if (file === null) return null;
    const linkFolder = q.get('folder');
    if (linkFolder !== null && norm(linkFolder) !== ws) return { kind: 'other-workspace', url: u.href };
    const { line, anchor } = splitHash(u.hash);
    return { kind: 'file', file, line: q.get('line') ?? line, dir: !q.has('file'), anchor };
  }

  // A path, as on GitHub: relative to the markdown file, or from the
  // workspace root when it starts with `/`.
  const base = href.startsWith('/') ? (ws || '') + '/' : '/' + tabPath.replace(/^\/+/, '');
  const r = resolveHref(href, base);
  if (!r) return null;
  const { line, anchor } = splitHash(r.hash);
  return { kind: 'file', file: relativeTo(ws, r.abs), line, dir: r.dir, anchor };
}

/**
 * The path a relative or root-relative `href` names, resolved the way a
 * browser resolves a link: against `base`, a `/`-rooted file or folder path
 * (a trailing `/` marks a folder). `..` never climbs above `/`. Shared by
 * preview links and preview images, so both read a path the same way.
 */
export function resolveHref(href: string, base: string): { abs: string; dir: boolean; hash: string } | null {
  let u: URL;
  try {
    u = new URL(href.startsWith('/') ? href.replace(/^\/+/, '') : href, 'http://gmd.invalid' + encodeURI(base).replace(/[?#]/g, encodeURIComponent));
  } catch { return null; }
  let abs = u.pathname;
  try { abs = decodeURIComponent(abs); } catch { /* keep it encoded */ }
  const dir = abs.length > 1 && abs.endsWith('/');
  abs = norm(abs) || '/';
  return { abs, dir, hash: u.hash };
}
