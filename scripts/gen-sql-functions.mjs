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
const MARK = /^(description|returns?(ed)? (data )?types?|return values?|examples?|definitions?|details|arguments?|supported argument types|limitations|constraints|caveats|related functions)$/i;

const cells = (inner) => [...inner.matchAll(/<tr\b[^>]*>([^]*?)<\/tr>/g)]
  .map((r) => [...r[1].matchAll(/<t[hd]\b[^>]*>([^]*?)<\/t[hd]>/g)].map((c) => flat(c[1]))).filter((r) => r.length);

function blockText(tag, inner) {
  if (tag === 'ul' || tag === 'ol') return [...inner.matchAll(/<li\b[^>]*>([^]*?)<\/li>/g)].map((m) => '• ' + flat(m[1])).join('\n');
  if (tag === 'table') return cells(inner).map((r) => r.join(' → ')).join('\n');
  return flat(inner);
}

/** A table as fixed-width text, columns padded to line up in the card's monospace block. */
function tableText(rows) {
  const w = rows[0].map((_, i) => Math.max(...rows.map((r) => (r[i] || '').length)));
  const lines = rows.map((r) => r.map((c, i) => (c || '').padEnd(w[i])).join('  ').trimEnd());
  return lines.slice(0, EX_LINES).join('\n') + (lines.length > EX_LINES ? '\n…' : '');
}

/**
 * A Return Data Type table read as types, not flattened text. Two shapes on the BigQuery pages:
 * one argument: rows INPUT and OUTPUT, one column per input type → "INT64 → INT64, NUMERIC → NUMERIC";
 * two arguments: header row INPUT + the second argument's types, one row per first-argument type, each cell the
 * result. When every cell is the wider of its two types in the header's order (or all but a few cells are),
 * that rule is the reading, with the odd cells named; otherwise each pair is listed.
 */
function returnTable(rows) {
  const head = rows[0];
  if (!head || head[0].toUpperCase() !== 'INPUT') return '';
  if (rows.length === 2 && rows[1][0].toUpperCase() === 'OUTPUT')
    return head.slice(1).map((t, i) => t + ' → ' + rows[1][i + 1]).join(', ');
  const order = head.slice(1), seen = new Set(), odd = [], pairs = [];
  let fits = true;
  for (const r of rows.slice(1)) {
    for (let j = 0; j < order.length; j++) {
      const a = r[0], b = order[j], out = r[j + 1];
      const key = [a, b].sort().join();
      if (!out || seen.has(key)) continue;
      seen.add(key);
      pairs.push(a + ', ' + b + ' → ' + out);
      const ia = order.indexOf(a), ib = j;
      if (ia < 0) { fits = false; continue; }
      if (out !== order[Math.max(ia, ib)]) odd.push(a + ', ' + b + ' → ' + out);
    }
  }
  if (fits && odd.length <= 3)
    return 'the wider argument type (' + order.join(' < ') + ')' + (odd.length ? ', except ' + odd.join('; ') : '');
  return pairs.join('; ');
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
  let part = '', sig = '', returns = '', example = '', retTable = '', callTable = '';
  const doc = [];
  // Some pages wrap a table's rows in <p> (DIV, MOD, POW: "<table></p><p><thead>..."): lift the table out of the
  // paragraphs so it reads as one table, not as paragraphs of run-together type names.
  sec = sec.replace(/<table\b[^]*?<\/table>/g, (t) => /<\/?p\b/.test(t) ? '</p>' + t.replace(/<\/?p\b[^>]*>/g, '') + '<p>' : t);
  for (const [tag, inner] of blocks(sec)) {
    const t = blockText(tag, inner).replace(/:$/, '');
    if (tag !== 'pre' && MARK.test(t)) { part = t.toLowerCase(); continue; }
    if (tag === 'table' && part.startsWith('return')) { retTable ||= returnTable(cells(inner)); continue; }
    if (tag === 'table' && part === 'description' && !callTable) {
      // Results of sample calls ("X | ABS(X)" rows): lined up as text, and the card's example when the
      // Examples part has no query.
      const rows = cells(inner);
      if (rows.slice(0, 2).flat().some((c) => /\w\(/.test(c))) {
        callTable = tableText(rows);
        if (doc.join('\n\n').length < DOC_MAX) doc.push('```\n' + callTable + '\n```');
        continue;
      }
    }
    if (tag === 'pre') {
      const code = text(inner).replace(/\s+$/, '');
      if (!part && !sig) sig = code.split(/\n\s*\n/)[0].split('\n').slice(0, 12).join('\n');
      else if (part === 'description' && doc.join('\n\n').length < DOC_MAX) {
        // A query the description refers to ("the following query ..."): kept as a fenced block, blank lines
        // dropped so the card's paragraph split keeps it whole.
        const lines = code.split('\n').filter((l) => l.trim());
        doc.push('```\n' + lines.slice(0, 8).join('\n') + (lines.length > 8 ? '\n…' : '') + '\n```');
      }
      else if (part.startsWith('return') && !returns) returns = flat(inner); // a STRUCT<...> type as a code block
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
  // A table beats the sentence that introduces it ("determined by the argument types with the following table").
  if (retTable) returns = retTable;
  // No return part, but the description names the type in a sentence of its own ("... never fails. Returns FLOAT64.").
  if (!returns) returns = /(?:^|\. )Returns (?:an? )?(INT64|FLOAT64|NUMERIC|BIGNUMERIC|BOOL|STRING|BYTES|DATE|DATETIME|TIME|TIMESTAMP|GEOGRAPHY|JSON|INTERVAL)\./.exec(doc[0] || '')?.[1] || '';
  if (!example && callTable) {
    example = callTable;
    const i = doc.indexOf('```\n' + callTable + '\n```');
    if (i >= 0) doc.splice(i, 1);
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
// A synonym's section is one line ("Synonym of CEIL(X)"): it shares the target's return type and example.
for (const e of Object.values(entries)) {
  const m = /^(?:an? )?(?:synonym|alias) (?:of|for) (\w+(?:\.\w+)*)/i.exec(e.doc);
  const to = m && entries[m[1].toLowerCase()];
  if (!to) continue;
  if (!e.returns && to.returns) e.returns = to.returns;
  if (!e.example && to.example) e.example = to.example;
}
// Kept in key order with url last, as the main loop writes them.
for (const [k, e] of Object.entries(entries)) { const { url, ...rest } = e; entries[k] = { ...rest, url }; }
stats.noReturns = Object.keys(entries).filter((k) => !entries[k].returns);
stats.noExample = Object.keys(entries).filter((k) => !entries[k].example);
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
console.log(JSON.stringify({ out: OUT.pathname, functions: n, pages: pages.size, fetched, withSyntax: stats.sig, withDescription: stats.desc, withReturns: stats.returns, withExample: stats.example, extra: stats.extra, noSection: stats.noSection,
  // Gaps the reference pages leave; listed so the next regeneration shows them, never filled by hand.
  noReturns: stats.noReturns, noExample: stats.noExample }, null, 1));
