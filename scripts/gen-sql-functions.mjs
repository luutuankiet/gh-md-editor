#!/usr/bin/env node
// Dev-only: builds server/dbt/functions/bigquery.json, the catalog behind SQL function hover in dbt
// models. Reads Google's public GoogleSQL reference (the "all functions" table for names and summaries,
// then each category page for the syntax block under the function's heading).
// Usage: node scripts/gen-sql-functions.mjs   (needs network; re-run when Google adds functions)
import { writeFileSync, mkdirSync } from 'node:fs';

const BASE = 'https://cloud.google.com';
const ALL = BASE + '/bigquery/docs/reference/standard-sql/functions-all';
const OUT = new URL('../server/dbt/functions/bigquery.json', import.meta.url);

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: ' ' };
const text = (h) => h.replace(/<[^>]+>/g, '').replace(/&(#?\w+);/g, (m, e) => ENT[e] ?? (e[0] === '#' ? String.fromCharCode(Number(e.slice(1))) : m)).replace(/\s+\n/g, '\n');
const get = async (u) => { const r = await fetch(u); if (!r.ok) throw new Error(u + ' ' + r.status); return r.text(); };

const all = await get(ALL);
const licence = (all.match(/Except as otherwise noted[^]*?Apache 2\.0 License<\/a>/) || [''])[0];
const rows = [...all.matchAll(/<tr>\s*<td>\s*<a href="([^"#]+)#([^"]+)">\s*<code[^>]*>([^<]+)<\/code>\s*<\/a>\s*<\/td>\s*<td>([^]*?)<\/td>/g)];
const pages = new Map();
const fns = {};
for (const [, href, anchor, name, sum] of rows) {
  const url = (href.startsWith('http') ? '' : BASE) + href;
  if (!pages.has(url)) pages.set(url, await get(url).catch(() => ''));
  const page = pages.get(url);
  const at = page.indexOf('id="' + anchor + '"');
  let sig = '';
  if (at >= 0) {
    const pre = page.slice(at, at + 6000).match(/<pre[^>]*>([^]*?)<\/pre>/);
    if (pre) sig = text(pre[1]).trim().split('\n').slice(0, 8).join('\n');
  }
  const key = name.trim().toLowerCase();
  if (!fns[key]) fns[key] = { sig, sum: text(sum).replace(/\s+/g, ' ').trim(), url: url + '#' + anchor };
}
const meta = {
  source: ALL,
  licence: text(licence).replace(/\s+/g, ' ').trim() + ' (CC BY 4.0: https://creativecommons.org/licenses/by/4.0/). Summaries and syntax are copied from Google\'s GoogleSQL reference; each entry links to its page.',
  generated: new Date().toISOString().slice(0, 10),
  count: Object.keys(fns).length,
};
mkdirSync(new URL('.', OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify({ meta, fns }) + '\n');
console.log('wrote', OUT.pathname, meta.count, 'functions from', pages.size, 'pages');
