// SQL function hover for dbt models: signature, summary and a docs link for the project's warehouse
// dialect, from GET /api/dbt/functions (a catalog bundled with the server, loaded on first hover).
// Only plain SQL is looked at: a word inside {{ }} or {% %} belongs to Jinja and gets no function card.
import { DBT_API } from './api';
import type { EditorState } from '@codemirror/state';

type Fn = { sig: string; sum: string; url: string };
type Catalog = { dialect: string | null; fns: Record<string, Fn> | null };
let catalog: Promise<Catalog> | null = null;
export let lastCatalogMs = 0;

function load(): Promise<Catalog> {
  if (!catalog) {
    const t0 = performance.now();
    catalog = fetch(DBT_API + 'functions').then((r) => r.json() as Promise<Catalog>).then((c) => { lastCatalogMs = performance.now() - t0; if (!c.fns) catalog = null; return c; })
      .catch(() => { catalog = null; return { dialect: null, fns: null }; });
  }
  return catalog;
}

export function inJinja(text: string, pos: number): boolean {
  const open = Math.max(text.lastIndexOf('{{', pos), text.lastIndexOf('{%', pos), text.lastIndexOf('{#', pos));
  if (open < 0) return false;
  const close = Math.max(text.lastIndexOf('}}', pos - 1), text.lastIndexOf('%}', pos - 1), text.lastIndexOf('#}', pos - 1));
  return open > close;
}

/** The function name called at pos (word followed by "("), with its range; dotted names kept (net.host). */
export function fnAt(state: EditorState, pos: number): { name: string; from: number; to: number } | null {
  const line = state.doc.lineAt(pos);
  const s = line.text, i = pos - line.from;
  let a = i, b = i;
  while (a > 0 && /[\w.]/.test(s[a - 1])) a--;
  while (b < s.length && /[\w.]/.test(s[b])) b++;
  if (a === b || !/^\s*\(/.test(s.slice(b))) return null;
  const text = state.doc.toString();
  if (inJinja(text, pos)) return null;
  const lineStartComment = s.indexOf('--');
  if (lineStartComment >= 0 && lineStartComment < a) return null;
  return { name: s.slice(a, b), from: line.from + a, to: line.from + b };
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** Hover card HTML for the function at pos, or null when there is none for this dialect. */
export async function fnCard(state: EditorState, pos: number): Promise<{ from: number; to: number; html: string } | null> {
  const f = fnAt(state, pos);
  if (!f) return null;
  const c = await load();
  if (!c.fns) return null;
  let key = f.name.toLowerCase();
  if (!c.fns[key] && key.startsWith('safe.')) key = key.slice(5);
  const fn = c.fns[key];
  if (!fn) return null;
  const html = (fn.sig ? '<pre class="sig">' + esc(fn.sig) + '</pre>' : '<b>' + esc(f.name) + '</b>')
    + '<p>' + esc(fn.sum) + '</p><p><a href="' + esc(fn.url) + '" target="_blank" rel="noopener">' + esc(c.dialect || '') + ' docs</a></p>';
  return { from: f.from, to: f.to, html };
}
