// Images in server-mode markdown: where a relative image is served from in the
// preview, where a pasted image is saved, and how the size presets rewrite the
// source. Pure string work with no DOM, so it runs under node as well.
//
// The one sized form written is raw `<img src alt width>`: width only, never
// height. It is the only sizing syntax that renders on both GitHub and VS Code;
// `{width=}` attributes and `=400x` suffixes render as literal text on GitHub.

import { resolveHref } from './preview-links';

const SCHEME = /^[a-z][a-z\d+.-]*:/i;

// --- preview: relative src -> /api/raw -------------------------------------

/**
 * The URL a preview image should load from, or null to leave `src` alone.
 * Relative paths resolve against the markdown file's folder, `/x.png` against
 * the workspace root; both become the server's raw-file route, so they load
 * regardless of the IDE page's own URL.
 *
 * @param src     the image `src`, entities already decoded
 * @param tabPath the markdown file's server path (root-relative or absolute)
 * @param folder  the workspace (`?folder=`), '' for the served root
 */
export function previewImageUrl(src: string, tabPath: string, folder: string): string | null {
  const p = imageServerPath(src, tabPath, folder);
  return p === null ? null : `/api/raw?path=${encodeURIComponent(p)}`;
}

/** The server path a relative image `src` names, or null when it is not a local path. */
export function imageServerPath(src: string, tabPath: string, folder: string): string | null {
  const s = src.trim();
  if (!s || s.startsWith('#') || s.startsWith('//') || SCHEME.test(s) || s.startsWith('/api/')) return null;
  const rooted = s.startsWith('/');
  const anchor = rooted ? folder.replace(/\/+$/, '') : tabPath;
  if (!rooted && !tabPath) return null;
  const absolute = anchor.startsWith('/');
  const base = rooted ? '/' + anchor.replace(/^\/+/, '') + (anchor ? '/' : '') : '/' + anchor.replace(/^\/+/, '');
  const r = resolveHref(s, base.replace(/\/{2,}/g, '/'));
  if (!r || r.abs === '/') return null;
  return absolute ? r.abs : r.abs.replace(/^\/+/, '');
}

const IMG_TAG = /<img\b[^>]*>/gi;
const SRC_ATTR = /(\ssrc\s*=\s*)("([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;

/**
 * Rewrites every local `<img src>` in rendered preview HTML to the raw-file
 * route, keeping the original value in `data-md-src`. Images inside code are
 * already escaped (`&lt;img`) by the renderer, so the tag pattern cannot reach
 * them.
 */
export function rewritePreviewImages(html: string, tabPath: string, folder: string): string {
  if (!html.includes('<img')) return html;
  return html.replace(IMG_TAG, (tag) => {
    if (/\sdata-md-src\s*=/i.test(tag)) return tag;
    const m = SRC_ATTR.exec(tag);
    if (!m) return tag;
    const raw = m[3] ?? m[4] ?? m[5] ?? '';
    const url = previewImageUrl(decodeEntities(raw), tabPath, folder);
    if (!url) return tag;
    const keep = raw.replace(/"/g, '&quot;');
    return tag.replace(SRC_ATTR, `$1"${url}" data-md-src="${keep}"`);
  });
}

// --- source: find and resize one image -------------------------------------

export type ImageToken = {
  from: number;
  to: number;
  kind: 'md' | 'html';
  alt: string;
  src: string;
  title: string | null;
};

const MD_IMAGE = /!\[((?:[^\]\\\n]|\\.)*)\]\(\s*(<[^>\n]*>|(?:[^\s()\\]|\\.|\([^\s()]*\))+)(?:\s+("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\((?:[^)\\]|\\.)*\)))?\s*\)/g;
const HTML_IMAGE = /<img\b[^>]*>/gi;

/** Every `![alt](src)` and `<img>` in `text`, in source order, skipping code and comments. */
export function findImageTokens(text: string): ImageToken[] {
  const masked = maskCode(text);
  const out: ImageToken[] = [];
  for (const m of masked.matchAll(MD_IMAGE)) {
    const from = m.index!;
    const t = text.slice(from, from + m[0].length);
    const mm = new RegExp(MD_IMAGE.source).exec(t)!;
    let src = mm[2];
    if (src.startsWith('<')) src = src.slice(1, -1);
    const title = mm[3] ? unescapeMd(mm[3].slice(1, -1)) : null;
    out.push({ from, to: from + t.length, kind: 'md', alt: unescapeMd(mm[1]), src: unescapeMd(src), title });
  }
  for (const m of masked.matchAll(HTML_IMAGE)) {
    const from = m.index!;
    const t = text.slice(from, from + m[0].length);
    const src = attr(t, 'src');
    if (src === null) continue;
    out.push({ from, to: from + t.length, kind: 'html', alt: attr(t, 'alt') ?? '', src, title: attr(t, 'title') });
  }
  return out.sort((a, b) => a.from - b.from);
}

/**
 * The image the preview shows as the `nth` (0-based) image with source `src`
 * at or after `line` (1-based). Falls back to the `nth` such image anywhere
 * when the line holds none, so a stale line number still finds it.
 */
export function locateImage(text: string, line: number, src: string, nth: number): ImageToken | null {
  const all = findImageTokens(text).filter((t) => sameSrc(t.src, src));
  const start = lineStart(text, line);
  const after = all.filter((t) => t.from >= start);
  return after[nth] ?? all[nth] ?? null;
}

/**
 * The replacement text for one image token: `<img src alt width>` for a
 * width, or plain `![alt](src)` when `width` is null (the Full preset).
 */
export function resizeImageText(tok: ImageToken, original: string, width: number | null): string {
  if (width === null) {
    if (tok.kind === 'md') return original;
    return mdImage(tok.alt, tok.src, tok.title);
  }
  const w = String(Math.round(width));
  if (tok.kind === 'html') {
    let t = original.replace(/\s+height\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i, '');
    if (/\swidth\s*=/i.test(t)) return t.replace(/(\swidth\s*=\s*)("[^"]*"|'[^']*'|[^\s/>]+)/i, `$1"${w}"`);
    return t.replace(/\s*(\/?)>$/, (_, slash) => ` width="${w}"${slash ? ' /' : ''}>`);
  }
  return htmlImage(tok.src, tok.alt, w, tok.title);
}

/** The text inserted for a freshly pasted image, and where its alt text sits within it. */
export function pastedImageText(ref: string, width: number): { text: string; altFrom: number; altTo: number } {
  if (width > 0) {
    const text = htmlImage(ref, 'image', String(Math.round(width)), null);
    const at = text.indexOf('alt="') + 5;
    return { text, altFrom: at, altTo: at + 5 };
  }
  return { text: `![image](${ref})`, altFrom: 2, altTo: 7 };
}

function htmlImage(src: string, alt: string, width: string, title: string | null): string {
  const t = title ? ` title="${escapeAttr(title)}"` : '';
  return `<img src="${escapeAttr(src)}" alt="${escapeAttr(alt)}"${t} width="${width}">`;
}

function mdImage(alt: string, src: string, title: string | null): string {
  const a = alt.replace(/([\\[\]])/g, '\\$1');
  const s = /[\s()<>]/.test(src) ? `<${src.replace(/[<>]/g, (c) => encodeURIComponent(c))}>` : src;
  const t = title ? ` "${title.replace(/(["\\])/g, '\\$1')}"` : '';
  return `![${a}](${s}${t})`;
}

// --- paste: where the file goes ---------------------------------------------

const MIME_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/svg+xml': 'svg',
};

/** The file extension for an image MIME type, or null when it is not one we save. */
export function imageExtension(mime: string): string | null {
  return MIME_EXT[mime.toLowerCase().split(';')[0].trim()] ?? null;
}

/** `plan` for `notes/plan.md`; any character outside `[A-Za-z0-9._-]` becomes `-`. */
export function documentBaseName(docPath: string): string {
  const name = docPath.split('/').pop() ?? '';
  const stem = /\.(md|markdown|mdx)$/i.test(name) ? name.replace(/\.(md|markdown|mdx)$/i, '') : name.replace(/\.[^.]+$/, '');
  return (stem || 'image').replace(/[^A-Za-z0-9._-]/g, '-');
}

/** `20261213-142205`, local time. */
export function imageStamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * The folder a pasted image is saved in, relative to the markdown file: the
 * setting with `${documentBaseName}` filled in, normalised, no `./`.
 */
export function imageFolder(setting: string, docPath: string): string {
  const f = (setting || '').replace(/\$\{documentBaseName\}/g, documentBaseName(docPath));
  return normalizePath(f.replace(/^\/+/, '')).replace(/^\.$/, '');
}

/** The markdown reference (relative to the doc) and the server path for one image file. */
export function imageTarget(docPath: string, folder: string, fileName: string): { ref: string; serverPath: string } {
  const ref = normalizePath(folder ? `${folder}/${fileName}` : fileName);
  const slash = docPath.lastIndexOf('/');
  const docDir = slash < 0 ? '' : docPath.slice(0, slash) || '/';
  const serverPath = normalizePath(docDir ? `${docDir}/${ref}` : ref);
  return { ref, serverPath };
}

/** POSIX-style normalise: collapses `.`, `..` and repeated slashes, keeps a leading `/`. */
export function normalizePath(p: string): string {
  const abs = p.startsWith('/');
  const out: string[] = [];
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (out.length && out[out.length - 1] !== '..') out.pop();
      else if (!abs) out.push('..');
      continue;
    }
    out.push(seg);
  }
  return (abs ? '/' : '') + out.join('/') || (abs ? '/' : '.');
}

// --- helpers ----------------------------------------------------------------

function attr(tag: string, name: string): string | null {
  const m = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s"'=<>\`]+))`, 'i').exec(tag);
  if (!m) return null;
  return decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
}

function escapeAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[\da-f]+|#\d+|amp|quot|apos|lt|gt|#39);/gi, (all, e: string) => {
    const k = e.toLowerCase();
    if (k === 'amp') return '&';
    if (k === 'quot') return '"';
    if (k === 'apos' || k === '#39') return "'";
    if (k === 'lt') return '<';
    if (k === 'gt') return '>';
    const n = k.startsWith('#x') ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
    return Number.isFinite(n) ? String.fromCodePoint(n) : all;
  });
}

function unescapeMd(s: string): string {
  return s.replace(/\\([!-/:-@[-`{-~])/g, '$1');
}

// Compares two spellings of one URL: the renderer percent-encodes what the
// source wrote raw (`café.png` becomes `caf%C3%A9.png`), so both sides are
// decoded before comparing.
export function sameSrc(a: string, b: string): boolean {
  const n = (s: string) => {
    let v = decodeEntities(s.trim());
    try { v = decodeURI(v); } catch { /* keep it */ }
    return v;
  };
  return n(a) === n(b);
}

function lineStart(text: string, line: number): number {
  let pos = 0;
  for (let i = 1; i < line; i++) {
    const nl = text.indexOf('\n', pos);
    if (nl < 0) return text.length;
    pos = nl + 1;
  }
  return pos;
}

// Code fences, inline code spans and HTML comments, blanked to spaces of the
// same length so offsets into the masked text are offsets into the original.
function maskCode(text: string): string {
  const blank = (s: string) => s.replace(/[^\n]/g, ' ');
  let out = '';
  let fence: string | null = null;
  for (const ln of text.split(/(?<=\n)/)) {
    const m = /^ {0,3}(`{3,}|~{3,})/.exec(ln);
    if (fence) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && !ln.trim().slice(m[1].length).trim()) fence = null;
      out += blank(ln);
    } else if (m) {
      fence = m[1];
      out += blank(ln);
    } else out += ln;
  }
  out = out.replace(/<!--[\s\S]*?-->/g, blank);
  return out.replace(/(`+)(?!`)[\s\S]*?[^`]\1(?!`)/g, blank);
}
