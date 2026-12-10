#!/usr/bin/env node
// Dev-only: builds server/dbt/functions/snowflake.json and postgres.json, the offline catalogs behind SQL function
// hover in dbt models on those warehouses (a DocCatalog, see src/lib/hover-docs.ts). The BigQuery catalog has its
// own generator, scripts/gen-sql-functions.mjs; entries here have the same shape: sig, doc, returns, example, url.
//   snowflake: the "all functions" table for names and pages, then each function's page once (the paragraphs under
//              its title, then the Syntax and Returns sections). Snowflake's docs carry no open licence, so an entry
//              keeps only the signature, the first sentence of the description and of Returns, and the page link;
//              no examples and no long excerpts.
//   postgres:  every page of the "Functions and Operators" chapter; one entry per function name from the rows of
//              its function tables (overloads merged), plus functions documented by a synopsis block (COALESCE, ...).
// Usage: node scripts/gen-sql-functions-dialects.mjs <snowflake|postgres> [cacheDir]
//   needs network; pages are fetched one at a time with a pause. With cacheDir, pages already saved there are
//   reused, so a re-run after a parser change sends no requests.
import { writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const DIALECT = process.argv[2];
const CACHE = process.argv[3] || '';
if (!['snowflake', 'postgres'].includes(DIALECT)) { console.error('usage: gen-sql-functions-dialects.mjs <snowflake|postgres> [cacheDir]'); process.exit(2); }
const OUT = new URL('../server/dbt/functions/' + DIALECT + '.json', import.meta.url);
const SUMMARY_MAX = 200, DOC_MAX = 700, RET_MAX = 200, EX_LINES = 18, SIG_LINES = 12;

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", '#x27': "'", nbsp: ' ' };
const ent = (s) => s.replace(/&(#?\w+);/g, (m, e) => ENT[e] ?? (e[0] === '#' ? String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : m));
const text = (h) => ent(h.replace(/<[^>]+>/g, ''));
const flat = (h) => text(h).replace(/\s+/g, ' ').trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cut = (s, max) => (s.length > max ? s.slice(0, max).replace(/\s+\S*$/, '') + ' …' : s);
// First sentence of a paragraph, at most SUMMARY_MAX characters.
const sentence = (s) => cut((s.split('\n')[0].match(/^.*?[.!?](?=\s|$)/) || [s.split('\n')[0]])[0].trim(), SUMMARY_MAX);
const lines = (code, max) => { const l = code.replace(/^\n+|\s+$/g, '').split('\n'); return l.slice(0, max).join('\n') + (l.length > max ? '\n…' : ''); };

let fetched = 0;
async function get(u) {
  const file = CACHE && path.join(CACHE, u.replace(/^https?:\/\//, '').replace(/[^\w.-]+/g, '_') + '.html');
  if (file && existsSync(file)) return readFileSync(file, 'utf8');
  if (fetched++) await sleep(700);
  const r = await fetch(u, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; docs-indexer)' } });
  if (!r.ok) throw new Error(u + ' ' + r.status);
  const h = await r.text();
  if (file) { mkdirSync(CACHE, { recursive: true }); writeFileSync(file, h); }
  return h;
}

/** Paragraphs and lists of an html fragment as plain text, joined into a doc string of at most DOC_MAX. */
function prose(h) {
  const out = [];
  for (const m of h.matchAll(/<(p|ul|ol)\b[^>]*>([^]*?)<\/\1>/g)) {
    if (out.join('\n\n').length >= DOC_MAX) break;
    const t = m[1] === 'p' ? flat(m[2]) : [...m[2].matchAll(/<li\b[^>]*>([^]*?)<\/li>/g)].map((l) => '• ' + flat(l[1])).join('\n');
    if (t) out.push(t);
  }
  return cut(out.join('\n\n'), DOC_MAX + 200);
}

// ---------------------------------------------------------------------------------------------------- Snowflake

async function snowflake() {
  const BASE = 'https://docs.snowflake.com';
  const ALL = BASE + '/en/sql-reference/functions-all';
  const all = await get(ALL);
  const rows = [...all.matchAll(/<tr><td><a href="((?:\/en)?\/sql-reference\/functions\/[^"#]+)[^"]*">([^<]+)<\/a><\/td><td>([^]*?)<\/td>/g)];
  const pages = new Map(), entries = {};
  const stats = { rows: rows.length, sig: 0, desc: 0, returns: 0, skipped: [], failed: [] };
  for (const [, href, rawName, sum] of rows) {
    // "AI_COMPLETE (Single string)" names a variant of AI_COMPLETE; "LENGTH, LEN" and "SEQ1 / SEQ2" name several
    // functions on one page; "[ NOT ] LIKE", "CAST , ::" and other operators are not calls and are dropped.
    const names = ent(rawName).replace(/\s*\(.*\)\s*$/, '').replace(/\s*\u2014.*$/, '').split(/\s*[,/]\s*/).map((n) => n.trim()).filter((n) => /^[A-Za-z_][\w$.]*$/.test(n));
    if (!names.length) { stats.skipped.push(rawName); continue; }
    for (const name of names) {
    const key = name.toLowerCase();
    if (entries[key]) continue;
    const url = BASE + (href.startsWith('/en/') ? href : '/en' + href);
    if (!pages.has(url)) pages.set(url, await get(url).catch((e) => { stats.failed.push(String(e)); return ''; }));
    const p = parseSnowflake(pages.get(url));
    const e = { sig: p.sig || name, doc: sentence(p.doc || flat(sum)) };
    if (p.returns) e.returns = sentence(p.returns);
    e.url = url;
    entries[key] = e;
    stats.sig += !!p.sig; stats.desc += !!p.doc; stats.returns += !!p.returns;
    }
  }
  return {
    catalog: {
      label: 'Snowflake docs',
      source: ALL + ' (generated ' + today() + '). Signatures and one-sentence summaries from the Snowflake SQL function ' +
        'reference, © Snowflake Inc.; each entry links to its page for the full description and examples.',
      entries,
    },
    stats: { ...stats, pages: pages.size },
  };
}

function parseSnowflake(page) {
  const h1 = page.indexOf('<h1');
  if (h1 < 0) return {};
  const body = page.slice(h1);
  const firstSection = body.search(/<section data-section="/);
  const intro = body.slice(body.indexOf('</h1>') + 5, firstSection < 0 ? undefined : firstSection);
  const sec = {};
  for (const m of body.matchAll(/<section data-section="([\w-]+)">([^]*?)(?=<section data-section="|<\/article>|$)/g)) sec[m[1]] ??= m[2];
  const pres = (h) => [...(h || '').matchAll(/<pre\b[^>]*>([^]*?)<\/pre>/g)].map((m) => text(m[1]));
  const sig = pres(sec.syntax)[0];
  const ret = sec.returns ? cut(prose(sec.returns).split('\n\n')[0], RET_MAX) : '';
  return { sig: sig ? lines(sig.split(/\n\s*\n/)[0], SIG_LINES) : '', doc: prose(intro), returns: ret };
}

// ---------------------------------------------------------------------------------------------------- PostgreSQL

async function postgres() {
  const BASE = 'https://www.postgresql.org/docs/current/';
  const index = await get(BASE + 'functions.html');
  const urls = [...new Set([...index.matchAll(/href="(functions-[\w-]+\.html)"/g)].map((m) => BASE + m[1]))];
  const version = index.match(/PostgreSQL:\s*Documentation:\s*(\d+)/)?.[1] || index.match(/PostgreSQL (\d+(?:\.\d+)?) Documentation/)?.[1] || '';
  const found = new Map(); // name -> { sigs, returns, doc, example, url }
  const stats = { pages: urls.length, rows: 0, synopsis: [] };
  for (const url of urls) {
    const page = await get(url).catch((e) => { console.error(String(e)); return ''; });
    const tableAt = [...page.matchAll(/<div class="table" id="([\w-]+)"/g)].map((m) => [m.index, m[1]]);
    for (const m of page.matchAll(/<td class="func_table_entry">([^]*?)<\/td>/g)) {
      const ps = [...m[1].matchAll(/<p\b([^>]*)>([^]*?)<\/p>/g)];
      if (!ps.length || !/func_signature/.test(ps[0][1])) continue;
      // A row can carry several signature lines (overloads sharing one description).
      const sigPs = ps.filter((p) => /func_signature/.test(p[1]));
      // Each signature line names its own function (json_build_object, then jsonb_build_object).
      const rowSigs = sigPs.map((p) => {
        const t = flat(p[2]), arrow = t.lastIndexOf(' → ');
        const fn = [...p[2].matchAll(/<code class="function">([\w.]+)<\/code>/g)].map((n) => n[1].toLowerCase());
        return [fn, arrow > 0 ? t.slice(0, arrow) : t, arrow > 0 ? t.slice(arrow + 3) : ''];
      });
      const names = [...new Set(rowSigs.flatMap(([fn]) => fn))];
      if (!names.length) continue; // an operator row
      stats.rows++;
      const desc = [], examples = [];
      for (const [, attrs, inner] of ps.slice(1)) {
        if (/func_signature/.test(attrs)) continue;
        const t = flat(inner);
        if (/^\s*<code class="literal">/.test(inner) && / → /.test(t)) examples.push(t);
        else if (t) desc.push(t);
      }
      const table = tableAt.filter(([at]) => at < m.index).pop();
      for (const name of names) {
        const f = found.get(name) ?? found.set(name, { sigs: [], returns: [], doc: '', example: '', url: url + (table ? '#' + table[1] : '') }).get(name);
        for (const [fn, sig, ret] of rowSigs) {
          if (!fn.includes(name)) continue;
          if (!f.sigs.includes(sig)) f.sigs.push(sig);
          if (ret && !f.returns.includes(ret)) f.returns.push(ret);
        }
        if (!f.doc) f.doc = cut(desc.join('\n\n'), DOC_MAX + 200);
        if (!f.example && examples.length) f.example = examples.slice(0, 3).join('\n');
      }
    }
    // Functions shown as a synopsis block in their own section (COALESCE, NULLIF, GREATEST, ...), not in a table.
    for (const s of page.matchAll(/<div class="sect2" id="([\w-]+)">([^]*?)(?=<div class="sect2"|<div class="navfooter"|$)/g)) {
      const syn = [...s[2].matchAll(/<pre class="synopsis">([^]*?)<\/pre>/g)];
      if (!syn.length) continue;
      const last = syn[syn.length - 1];
      const after = s[2].slice(last.index + last[0].length);
      const doc = prose(after.split(/<pre\b/)[0]);
      const ex = after.match(/<pre class="programlisting">([^]*?)<\/pre>/);
      for (const sy of syn) {
        const names = [...new Set([...sy[1].matchAll(/<code class="function">([\w.]+)<\/code>/g)].map((n) => n[1].toLowerCase()))];
        for (const name of names) {
          if (found.has(name)) continue;
          // The synopsis may list several functions; keep the line that names this one.
          const sig = text(sy[1]).split('\n').map((l) => l.trim()).filter((l) => l && l.toLowerCase().includes(name)).join('\n');
          found.set(name, { sigs: [sig || name.toUpperCase()], returns: [], doc, example: ex ? lines(text(ex[1]), EX_LINES) : '', url: url + '#' + s[1] });
          stats.synopsis.push(name);
        }
      }
    }
  }
  const entries = {};
  for (const [name, f] of [...found].sort(([a], [b]) => a.localeCompare(b))) {
    const sigs = f.sigs.slice(0, 6);
    const e = { sig: sigs.join('\n') + (f.sigs.length > 6 ? '\n… ' + (f.sigs.length - 6) + ' more overloads' : ''), doc: f.doc };
    if (f.returns.length) e.returns = cut(f.returns.join(' or '), RET_MAX);
    if (f.example) e.example = f.example;
    e.url = f.url;
    entries[name] = e;
  }
  return {
    catalog: {
      label: 'PostgreSQL docs',
      source: BASE + 'functions.html' + (version ? ' (PostgreSQL ' + version + ', generated ' : ' (generated ') + today() + '). Excerpts of the PostgreSQL ' +
        'documentation, © The PostgreSQL Global Development Group, under the PostgreSQL License; each entry links to its page.',
      entries,
    },
    stats: { ...stats, synopsis: stats.synopsis.length },
  };
}

const today = () => new Date().toISOString().slice(0, 10);
const { catalog, stats } = DIALECT === 'snowflake' ? await snowflake() : await postgres();
mkdirSync(new URL('.', OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(catalog) + '\n');
const es = Object.values(catalog.entries);
console.log(JSON.stringify({ out: OUT.pathname, functions: es.length, fetched, withReturns: es.filter((e) => e.returns).length, withExample: es.filter((e) => e.example).length, ...stats }, null, 1));
