#!/usr/bin/env node
// Dev-only: builds server/dbt/functions/bigquery.json, the offline catalog behind SQL function hover in dbt
// models (a DocCatalog, see src/lib/hover-docs.ts). Reads Google's public GoogleSQL reference: the "all
// functions" table for names, summaries and anchors, then each category page once for the section under the
// function's heading (syntax block, Description, Return Data Type, first example).
// Usage: node scripts/gen-sql-functions.mjs [cacheDir]
//   needs network; pages are fetched one at a time with a pause. With cacheDir, pages already saved there are
//   reused, so a re-run after a parser change sends no requests.
import { writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const BASE = 'https://cloud.google.com';
const ALL = BASE + '/bigquery/docs/reference/standard-sql/functions-all';
const OUT = new URL('../server/dbt/functions/bigquery.json', import.meta.url);
const CACHE = process.argv[2] || '';
const DOC_MAX = 700, RET_MAX = 200, EX_LINES = 18;

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: ' ' };
const ent = (s) => s.replace(/&(#?\w+);/g, (m, e) => ENT[e] ?? (e[0] === '#' ? String.fromCharCode(Number(e.slice(1))) : m));
const text = (h) => ent(h.replace(/<[^>]+>/g, ''));
const flat = (h) => text(h).replace(/\s+/g, ' ').trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let fetched = 0;
async function get(u) {
  const file = CACHE && path.join(CACHE, u.replace(/^https?:\/\//, '').replace(/[^\w.-]+/g, '_') + '.html');
  if (file && existsSync(file)) return readFileSync(file, 'utf8');
  if (fetched++) await sleep(1500);
  const r = await fetch(u, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; docs-indexer)' } });
  if (!r.ok) throw new Error(u + ' ' + r.status);
  const h = await r.text();
  if (file) { mkdirSync(CACHE, { recursive: true }); writeFileSync(file, h); }
  return h;
}

// Block-level pieces of a function's section, in order: [tag, inner html].
const blocks = (h) => [...h.matchAll(/<(p|pre|ul|ol|table|h[2-6])\b[^>]*>([^]*?)<\/\1>/g)].map((m) => [m[1], m[2]]);
const MARK = /^(description|return (data )?types?|examples?|definitions?|details|arguments?|supported argument types|limitations|constraints|caveats|related functions)$/i;

function blockText(tag, inner) {
  if (tag === 'ul' || tag === 'ol') return [...inner.matchAll(/<li\b[^>]*>([^]*?)<\/li>/g)].map((m) => '• ' + flat(m[1])).join('\n');
  if (tag === 'table') return [...inner.matchAll(/<tr\b[^>]*>([^]*?)<\/tr>/g)].map((r) => [...r[1].matchAll(/<t[hd]\b[^>]*>([^]*?)<\/t[hd]>/g)].map((c) => flat(c[1])).join(' → ')).filter(Boolean).join('\n');
  return flat(inner);
}

/** Section of `page` under the heading with id=anchor, up to the next heading of the same or a higher level. */
function section(page, anchor) {
  const at = page.indexOf('id="' + anchor + '"');
  if (at < 0) return null;
  const hs = page.lastIndexOf('<h', at), level = Number(page[hs + 2]) || 2;
  const start = page.indexOf('>', at) + 1;
  const re = new RegExp('<h[1-' + level + ']\\b', 'g');
  re.lastIndex = start;
  const end = re.exec(page)?.index ?? page.length;
  return page.slice(start, end);
}

function parse(sec) {
  let part = '', sig = '', returns = '', example = '';
  const doc = [];
  for (const [tag, inner] of blocks(sec)) {
    const t = blockText(tag, inner).replace(/:$/, '');
    if (tag !== 'pre' && MARK.test(t)) { part = t.toLowerCase(); continue; }
    if (tag === 'pre') {
      const code = text(inner).replace(/\s+$/, '');
      if (!part && !sig) sig = code.split(/\n\s*\n/)[0].split('\n').slice(0, 12).join('\n');
      else if (part === 'description' && doc.join('\n\n').length < DOC_MAX) {
        // A query the description refers to ("the following query ..."): kept as a fenced block, blank lines
        // dropped so the card's paragraph split keeps it whole.
        const lines = code.split('\n').filter((l) => l.trim());
        doc.push('```\n' + lines.slice(0, 8).join('\n') + (lines.length > 8 ? '\n…' : '') + '\n```');
      }
      else if (part.startsWith('example') && !example) {
        const lines = code.split('\n');
        example = lines.slice(0, EX_LINES).join('\n') + (lines.length > EX_LINES ? '\n…' : '');
      }
      continue;
    }
    if (/^h\d$/.test(tag)) continue;
    if (part === 'description' && doc.join('\n\n').length < DOC_MAX) doc.push(t);
    else if (part.startsWith('return') && !returns) returns = t.replace(/\n/g, '; ');
  }
  let d = doc.join('\n\n');
  if (d.length > DOC_MAX + 200) d = d.slice(0, DOC_MAX).replace(/\s+\S*$/, '') + ' …';
  if (returns.length > RET_MAX) returns = returns.slice(0, RET_MAX).replace(/\s+\S*$/, '') + ' …';
  return { sig, doc: d, returns, example };
}

const all = await get(ALL);
const rows = [...all.matchAll(/<tr>\s*<td>\s*<a href="([^"#]+)#([^"]+)">\s*<code[^>]*>([^<]+)<\/code>\s*<\/a>\s*<\/td>\s*<td>([^]*?)<\/td>/g)];
const pages = new Map();
const entries = {};
const stats = { rows: rows.length, desc: 0, returns: 0, example: 0, sig: 0, noSection: [] };
for (const [, href, anchor, name, sum] of rows) {
  const key = name.trim().toLowerCase();
  if (entries[key]) continue;
  const url = (href.startsWith('http') ? '' : BASE) + href;
  if (!pages.has(url)) pages.set(url, await get(url).catch((e) => { console.error(String(e)); return ''; }));
  const sec = section(pages.get(url), anchor);
  const p = sec ? parse(sec) : { sig: '', doc: '', returns: '', example: '' };
  if (!sec) stats.noSection.push(key);
  const e = { sig: p.sig || name.trim(), doc: p.doc || flat(sum) };
  if (p.returns) e.returns = p.returns;
  if (p.example) e.example = p.example;
  e.url = url + '#' + anchor;
  entries[key] = e;
  stats.sig += !!p.sig; stats.desc += !!p.doc; stats.returns += !!p.returns; stats.example += !!p.example;
}
// Pages the "all functions" table does not list (CASE, COALESCE, IF, ...): every function heading on them.
const EXTRA = [BASE + '/bigquery/docs/reference/standard-sql/conditional_expressions'];
for (const url of EXTRA) {
  const page = await get(url).catch((e) => { console.error(String(e)); return ''; });
  pages.set(url, page);
  for (const [, anchor, name] of page.matchAll(/<h[23] id="([\w-]+)" data-text="([A-Z][A-Z0-9_.]*)"/g)) {
    const key = name.toLowerCase();
    if (entries[key]) continue;
    const p = parse(section(page, anchor));
    const e = { sig: p.sig || name, doc: p.doc };
    if (p.returns) e.returns = p.returns;
    if (p.example) e.example = p.example;
    e.url = url + '#' + anchor;
    entries[key] = e;
    stats.extra = (stats.extra || []).concat(key);
  }
}
const catalog = {
  label: 'BigQuery docs',
  source: ALL + ' (generated ' + new Date().toISOString().slice(0, 10) + '). Except as otherwise noted, the content of Google\'s ' +
    'documentation is licensed under the Creative Commons Attribution 4.0 License (https://creativecommons.org/licenses/by/4.0/), and ' +
    'code samples under the Apache 2.0 License. Descriptions, syntax and examples are excerpts of the GoogleSQL reference; each entry links to its page.',
  entries,
};
mkdirSync(new URL('.', OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(catalog) + '\n');
const n = Object.keys(entries).length;
console.log(JSON.stringify({ out: OUT.pathname, functions: n, pages: pages.size, fetched, withSyntax: stats.sig, withDescription: stats.desc, withReturns: stats.returns, withExample: stats.example, extra: stats.extra, noSection: stats.noSection }, null, 1));
