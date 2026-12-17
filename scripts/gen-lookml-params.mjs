#!/usr/bin/env node
// Dev-only: builds server/lookml/parameters.json, the offline dictionary behind LookML parameter hover.
// Reads Google's public Looker reference (the Markdown form of each page) and merges
// scripts/lookml-params-extra.json, which says where sub-parameters documented inside a parent page live and
// holds the few entries written by hand.
// Usage: node scripts/gen-lookml-params.mjs [cacheDir] [--out file] [--report file]
//   needs network; pages are fetched one at a time with a pause. With cacheDir, pages already saved there as
//   <page>.md are reused, so a re-run after a parser change sends no requests.
//   --out writes somewhere else than server/lookml/parameters.json; --report saves the printed report as JSON.
// .github/workflows/lookml-data.yml runs this every week and publishes the result for installed editors.
//
// A reference to a piece of the docs, used in the extra file and as the entry id:
//   "param-field-link"                 the whole page
//   "param-model-datagroup#sql_trigger" the section under that heading (the heading's anchor)
//   "param-x#anchor=name"              the same section, filed under another parameter name
//   "param-field-action@form_url"      the bullet or table row that defines the name on that page
import { writeFileSync, readFileSync, existsSync, mkdirSync, statSync, renameSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { SHAPE } from '../server/lookml/dictionary.mjs';

const BASE = 'https://docs.cloud.google.com/looker/docs/reference/';
const { values: OPTIONS, positionals } = parseArgs({ allowPositionals: true, options: { out: { type: 'string' }, report: { type: 'string' } } });
const OUT = OPTIONS.out ? pathToFileURL(path.resolve(OPTIONS.out)) : new URL('../server/lookml/parameters.json', import.meta.url);
const EXTRA = JSON.parse(readFileSync(new URL('./lookml-params-extra.json', import.meta.url), 'utf8'));
const CACHE = positionals[0] || '';
const SEEDS = ['lookml-quick-reference', 'param-lookml-dashboard', 'param-lookml-dashboard-element', 'param-lookml-dashboard-type'];
const DEF_MAX = 3200, USAGE_LINES = 24, VALUE_MAX = 400;
// Two guide pages outside the reference folder document parameters the reference only links to.
const GUIDES = ['period-over-period', 'lookml-refinements'];
const urlOf = (page) => (GUIDES.includes(page) ? new URL('../', BASE).href : BASE) + page;
// Overview pages and headings that look like a missing parameter in the report and are none.
const NOT_PARAMETERS = new RegExp('^(param-(field|join|model|view|project-manifest|lookml-dashboard-element|lookml-dashboard-type|view-timezone-values)$|param-field-parameter#parameters_of_type_|param-model-map-layer@identifier$|param-lookml-dashboard-[a-z-]+@advanced_viz_config$)');
const FIELD_SCOPES = ['dimension', 'dimension_group', 'measure', 'filter', 'parameter'];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let fetched = 0, oldest = Date.now();

async function getPage(page) {
  const file = CACHE && path.join(CACHE, page + '.md');
  if (file && existsSync(file)) {
    oldest = Math.min(oldest, statSync(file).mtimeMs);
    return readFileSync(file, 'utf8');
  }
  const text = await download(page);
  if (file) { mkdirSync(CACHE, { recursive: true }); writeFileSync(file, text); }
  return text;
}

class PageGone extends Error {}

/**
 * Only a 404 or 410 means the page is gone. Anything else is tried again and then stops the run: going on without
 * the page would quietly drop its parameters.
 */
async function download(page) {
  let problem;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (fetched++) await sleep(1500 + attempt * 10_000);
    try {
      const r = await fetch(urlOf(page) + '.md.txt', { headers: { 'user-agent': 'Mozilla/5.0 (compatible; docs-indexer)' }, signal: AbortSignal.timeout(30_000) });
      if (r.status === 404 || r.status === 410) throw new PageGone(page + ' ' + r.status);
      const text = r.ok ? await r.text() : '';
      if (text.trim() && r.headers.get('content-type')?.startsWith('text/markdown')) return text;
      problem = r.ok ? 'is not a docs page' : r.status;
    } catch (e) {
      if (e instanceof PageGone) throw e;
      problem = e.cause?.code ?? e.message;
    }
  }
  throw new Error(page + ' could not be fetched: ' + problem);
}

// ---- Markdown clean-up ----

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: ' ' };

/** Prose only: escapes, HTML, images and link targets. Code spans keep their text untouched. */
function cleanProse(s) {
  s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, '');
  // A lone backslash as code reads as an escaped code mark, so it goes; the docs name it in words as well.
  s = s.replace(/ ?`\\`/g, '').replace(/\\`/g, '`');
  const parts = s.split(/(`[^`]*`)/);
  return parts.map((part, i) => i % 2
    ? part.replace(/\\([_*|<>[\]{}])/g, '$1').replace(/<\/?var>/g, '')
    : part.replace(/\\([^\w\s])/g, '$1').replace(/<br\s*\/?>/g, ' ').replace(/<\/?[a-zA-Z][^>]*>/g, '')
      .replace(/&(#?\w+);/g, (m, e) => ENT[e] ?? m).replace(/ --- /g, ' - ')
  ).join('')
    // Some anchors hold brackets, which would end the link early in the hover renderer.
    .replace(/\]\(((?:[^()\s]|\([^()]*\))+)[^)]*\)/g, (m, url) => '](' + absolute(url).replace(/\(/g, '%28').replace(/\)/g, '%29') + ')')
    // The editor accepts https links only.
    .replace(/\]\(http:/g, '](https:').replace(/\[([^\]]*)\]\((?!https:)[^)]*\)/g, '$1')
    .replace(/[ \t]+/g, ' ')
    // A hover has no other sections, so these point at the docs or go.
    .replace(/\) sections? (?:on|of|in) this page/g, ') section of the Looker docs')
    .replace(/ ?\*See the `\w+` section[^*]*\*/g, '').trim();
}
/** "Added 21.14 For fields that ..." is a version badge glued to the text: the version becomes a sentence of its own. */
const unglueBadge = (s) => s.replace(/^Added v?(\d+\.\d+) (.*?)\.?$/s, '$2. Added in Looker $1.').replace(/^Removed v?(\d+\.\d+) /, 'Removed in Looker $1. ');
/** Text whose last sentence announces something that is not shown ("It looks like:") loses that sentence. */
function trimLeadIn(s) {
  if (!/:\s*$/.test(s)) return s;
  const clause = s.replace(/,? and looks like:\s*$/, '.');
  if (clause !== s) return clause;
  const ends = [...s.matchAll(/[.!?][*)]*(?=\s)/g)];
  return ends.length ? s.slice(0, ends.at(-1).index + ends.at(-1)[0].length) : '';
}
const absolute = (url) => new URL(url, BASE).href.replace(/\.md\.txt(?=#|$)/, '');

/** A page as blocks: heading, code, list, table, quote or paragraph, text already cleaned. */
function parseBlocks(text) {
  // A sample whose fence the docs escaped by mistake: it ends at its closing brace.
  text = text.replace(/^\\`\\`\\`\w*\n([^]*?\n\})[ \t]*$/gm, (m, body) => '\n```\n' + body.replace(/<br ?\/?>/g, '').trim() + '\n```\n').replace(/^\\`\\`\\`.*$/gm, '');
  const lines = text.replace(/\r/g, '').split('\n');
  const out = [];
  let i = 0;
  const blank = (l) => !l.trim() || /^\s*-\s*$/.test(l) || /^\s*<br\s*\/?>\s*$/.test(l);
  const isItem = (l) => /^\s{0,3}([-*]|\d+\.) /.test(l);
  while (i < lines.length) {
    const line = lines[i];
    if (blank(line)) { i++; continue; }
    const fence = /^(\s*)(`{3,})/.exec(line);
    if (fence) {
      const body = [];
      for (i++; i < lines.length && !lines[i].trim().startsWith(fence[2]); i++) body.push(lines[i].slice(fence[1].length));
      i++;
      out.push({ kind: 'code', text: dedent(body) });
    } else if (/^#{1,6} /.test(line)) {
      const [, marks, title] = /^(#+) (.*)$/.exec(line);
      out.push({ kind: 'heading', level: marks.length, text: cleanProse(title).replace(/\s*\{#.*\}$/, '') });
      i++;
    } else if (/^( {4}|\t)/.test(line)) {
      const body = [];
      while (i < lines.length && (/^( {4}|\t)/.test(lines[i]) || !lines[i].trim())) body.push(lines[i++]);
      out.push({ kind: 'code', text: dedent(body) });
    } else if (line.startsWith('|')) {
      const rows = [];
      for (; i < lines.length && lines[i].startsWith('|'); i++) rows.push(lines[i]);
      const cells = rows.filter((r) => !/^\|[-:| ]+\|?$/.test(r))
        .map((r) => r.replace(/^\|/, '').replace(/\|\s*$/, '').split(r.split('`').length % 2 ? /(?<!\\)\|(?=(?:[^`]*`[^`]*`)*[^`]*$)/ : /(?<!\\)\|/));
      out.push({ kind: 'table', raw: rows.join('\n'), rows: cells.map((r) => r.map(cleanProse)) });
    } else if (line.startsWith('>')) {
      const body = [];
      for (; i < lines.length && lines[i].startsWith('>'); i++) body.push(lines[i].replace(/^> ?/, ''));
      const inner = parseBlocks(body.filter((l) => !/^\[!\w+\]$/.test(l.trim())).join('\n'));
      out.push({ kind: 'quote', text: inner.map(blockText).filter(Boolean).join('\n\n') });
    } else if (isItem(line)) {
      let items = [];
      const flush = () => {
        // An item that holds only its marker carried a sample or an image.
        const kept = items.map((x) => /^\s*/.exec(x)[0].slice(0, 4) + cleanProse(x)).filter((x) => !/^\s*([-*]|\d+\.)$/.test(x));
        if (kept.length) out.push({ kind: 'list', text: kept.join('\n') });
        items = [];
      };
      while (i < lines.length) {
        const l = lines[i];
        const inner = /^(\s{2,})(`{3,})/.exec(l);
        if (inner) {
          const body = [];
          for (i++; i < lines.length && !lines[i].trim().startsWith(inner[2]); i++) body.push(lines[i]);
          i++;
          flush();
          out.push({ kind: 'code', text: dedent(body) });
          continue;
        }
        if (!lines[i - 1]?.trim() && /^\s{4,}(?:\w+: .*\{\s*$|\w+: \S+$|SELECT\b)/.test(l)) {
          const body = [];
          while (i < lines.length && (/^\s{4,}/.test(lines[i]) || !lines[i].trim())) body.push(lines[i++]);
          flush();
          out.push({ kind: 'code', text: dedent(body) });
          continue;
        }
        if (/^\s*([-*]|\d+\.) /.test(l)) items.push(l.replace(/^(\s*)\*/, '$1-'));
        else if (blank(l)) {
          const next = lines.slice(i).find((x) => !blank(x));
          if (!next || !(isItem(next) || /^\s{2,}\S/.test(next))) break;
        } else if (/^\s{2,}/.test(l)) {
          // Sample code and further paragraphs inside an item stay out of the list: the item's own text carries it.
          if (!items.length) { if (lines[i - 1]?.trim() && !/^\s*`{3}/.test(lines[i - 1])) break; items.push('  ' + l.trim()); }
          else if (!/^\s{6,}/.test(l) && lines[i - 1]?.trim()) items[items.length - 1] += ' ' + l.trim();
        } else if (items.length) items[items.length - 1] += ' ' + l.trim();
        else break;
        i++;
      }
      flush();
    } else {
      const body = [];
      while (i < lines.length && !blank(lines[i]) && !/^(#{1,6} |>|\||\s*```)/.test(lines[i]) && !(body.length && isItem(lines[i]))) body.push(lines[i++]);
      out.push({ kind: 'text', text: cleanProse(body.join(' ')) });
    }
  }
  return out;
}

function dedent(lines) {
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines.at(-1).trim()) lines.pop();
  const width = Math.min(...lines.filter((l) => l.trim()).map((l) => /^\s*/.exec(l)[0].length));
  return lines.map((l) => l.slice(width).trimEnd()).join('\n');
}

/** One block as hover Markdown. Tables become lists, since the hover renderer has no tables. */
function blockText(b) {
  if (b.kind === 'code') return (/^\s*(SELECT|WITH|CREATE)\b/i.test(b.text) ? '```sql\n' : '```lookml\n') + b.text.replace(/\n\s*\n/g, '\n') + '\n```';
  if (b.kind === 'heading') return '**' + b.text.replace(/\*\*/g, '') + '**';
  if (b.kind === 'table') return b.rows.slice(1).filter((r) => r[0]).map((r) => {
    const rest = r.slice(1).filter(Boolean);
    return '- ' + r[0] + (rest.length ? ': ' + rest.join('; ') : '');
  }).join('\n');
  return b.text;
}

const RULE = /\b(must|cannot|can't|don't|doesn't|not supported|only|error|require[sd]?|case-sensitive|overrides?|ignored)\b/i;
const EXAMPLE = /\b(this|that|the|following|previous|above) (\w+ )?(example|sample)\b|^(For example|The result|The above|Here)/i;

/**
 * Whole blocks in page order, up to the size limit. Over the limit, rules and notes are kept first, then the other
 * prose from the top, then the samples that still fit. Text that announces a missing block loses that sentence.
 */
function joinBlocks(list) {
  const all = list.map((b) => ({ kind: b.kind, text: blockText(b) })).filter((b) => b.text);
  if (!all.length) return '';
  all[0].text = longFirst(all[0].text, 0);
  const keep = new Set([all[0]]);
  let size = all[0].text.length;
  // A unit is one block, or a text ending on a colon with the list or sample it announces. It brings its heading along.
  const units = [];
  let heading = null;
  for (let i = 0; i < all.length; i++) {
    if (all[i].kind === 'heading') { heading = all[i]; continue; }
    const blocks = [all[i]];
    while (/:$/.test(blocks.at(-1).text) && all[i + 1] && all[i + 1].kind !== 'heading') blocks.push(all[++i]);
    units.push({ heading, blocks, text: blocks.map((b) => b.text).join('\n'), code: blocks.some((b) => b.kind === 'code') });
  }
  const take = (u) => {
    const add = [u.heading, ...u.blocks].filter((b) => b && !keep.has(b));
    const more = add.reduce((n, b) => n + b.text.length + 2, 0);
    if (size + more <= DEF_MAX) { add.forEach((b) => keep.add(b)); size += more; }
  };
  if (all.reduce((n, b) => n + b.text.length + 2, 0) <= DEF_MAX) all.forEach((b) => keep.add(b));
  else {
    const prose = units.filter((u) => !u.code && !EXAMPLE.test(u.text));
    prose.filter((u) => u.blocks[0].kind === 'quote' || u.text.startsWith('**Rules:')).forEach(take);
    prose.filter((u) => RULE.test(u.text)).forEach(take);
    prose.forEach(take);
    units.filter((u) => u.code).forEach(take);
    // The announcing text of a sample that did not fit can still hold a rule.
    for (const u of units.filter((x) => x.code && !keep.has(x.blocks[0]) && x.blocks[0].kind === 'text')) {
      const text = trimLeadIn(u.blocks[0].text);
      if (!text || EXAMPLE.test(text) || !RULE.test(text)) continue;
      u.blocks[0].text = text;
      take({ heading: u.heading, blocks: [u.blocks[0]] });
    }
  }
  const out = all.filter((b) => keep.has(b));
  for (let i = out.length - 1; i >= 0; i--) {
    const next = out[i + 1];
    const follows = next && next.kind !== 'heading' && all.indexOf(next) === all.indexOf(out[i]) + 1;
    if (out[i].kind === 'heading') { if (!next || next.kind === 'heading') out.splice(i, 1); }
    else if (out[i].kind !== 'code' && !follows) { out[i].text = trimLeadIn(out[i].text); if (!out[i].text) out.splice(i, 1); }
  }
  return out.map((x) => x.text).join('\n\n');
}
/** A first block that is over the limit alone (a very long list) keeps its first whole lines. */
function longFirst(t, index) {
  if (index || t.length <= DEF_MAX) return t;
  const at = t.lastIndexOf('\n', DEF_MAX);
  return at > 0 ? t.slice(0, at) : t;
}

// ---- Pages ----

const anchorOf = (heading) => heading.toLowerCase().replace(/\]\([^)]*\)/g, '').replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '_').replace(/^_+/, '');
const pages = new Map();

/** The site numbers a repeated heading: type, type_2, type_3. */
function withAnchors(blocks) {
  const count = {};
  for (const b of blocks) if (b.kind === 'heading' && b.level > 1) {
    const base = anchorOf(b.text);
    count[base] = (count[base] || 0) + 1;
    b.anchor = base + (count[base] > 1 ? '_' + count[base] : '');
  }
  return blocks;
}

async function crawl() {
  const queue = [...SEEDS, ...GUIDES];
  while (queue.length) {
    const page = queue.shift();
    if (pages.has(page)) continue;
    let text;
    try { text = await getPage(page); } catch (e) { if (!(e instanceof PageGone)) throw e; report.notFetched.push(String(e.message)); pages.set(page, null); continue; }
    pages.set(page, { page, blocks: withAnchors(parseBlocks(text)), text });
    for (const m of text.matchAll(/\/looker\/docs\/reference\/((?:param|lookml)-[a-z0-9-]+)/g)) queue.push(m[1]);
  }
  for (const [page, value] of pages) if (!value) pages.delete(page);
}

/** Blocks under the heading with this anchor, to the next heading as high. */
function section(p, anchor) {
  const at = p.blocks.findIndex((b) => b.anchor === anchor);
  if (at < 0) return null;
  const head = p.blocks[at];
  let end = at + 1;
  while (end < p.blocks.length && !(p.blocks[end].kind === 'heading' && p.blocks[end].level <= head.level)) end++;
  return { head, body: p.blocks.slice(at + 1, end) };
}

const hierarchy = (p) => p.blocks.find((b) => b.kind === 'table' && /^Hierarchy/.test(b.rows[0]?.[0] || b.rows[1]?.[0] || ''));
const LABELS = 'Default Value|Accepts|Special Rules|Possible Field Types|Required|Aliases?|Definition';

function facts(p) {
  const table = hierarchy(p);
  if (!table) return null;
  const row = table.rows.find((r) => /^Hierarchy/.test(r[0]));
  const right = row.slice(1).join(' ');
  const pick = (label) => new RegExp(`(?:^|\\s)${label}\\s+(.+?)(?=\\s+(?:${LABELS})\\s|$)`).exec(right)?.[1]?.trim() || null;
  const spans = [...row[0].matchAll(/`([^`]+)`/g)].map((m) => m[1]);
  return { name: spans.at(-1), parents: spans.slice(0, -1), field: /\[Field Type\]|param-field\)/.test(row[0]), types: pick('Possible Field Types'), accepts: pick('Accepts'), default: pick('Default Value'), rules: pick('Special Rules') };
}

const isRefersTo = (b) => b.kind === 'quote' && /^(?:\*\*Note:\*\* )?(This (page|section) refers to|`?\w+`? can also be used)/.test(b.text);
const clipCode = (code) => { const l = code.split('\n'); return l.slice(0, USAGE_LINES).join('\n') + (l.length > USAGE_LINES ? '\n...' : ''); };
const BOOLEAN = /^(?:A )?Boolean|^`?yes`? or `?no`?|`yes` \| `no`/i;

function pageEntry(page, as) {
  const p = pages.get(page);
  if (!p) return null;
  const f = facts(p);
  const name = as || f?.name || page.replace(/^param-(field|view|model|explore|manifest)-/, '').replace(/-/g, '_');
  const parts = ['definition', 'basics', 'things_to_consider', 'things_to_know'].map((a) => section(p, a)?.body).filter(Boolean);
  const body = parts.length ? parts.flat() : p.blocks.slice(p.blocks.indexOf(hierarchy(p)) + 1).filter((b) => b.kind !== 'table' && b.level !== 1);
  const extra = f?.rules ? [{ kind: 'text', text: '**Rules:** ' + f.rules }] : [];
  const usage = (section(p, 'usage')?.body || p.blocks).find((b) => b.kind === 'code');
  const title = p.blocks.find((b) => b.kind === 'heading' && b.level === 1)?.text;
  return finish({ name, title: title || name, definition: joinBlocks([...body.filter((b) => !isRefersTo(b)), ...extra]), accepts: f?.accepts || null, default: f?.default || null, usage: usage ? clipCode(usage.text) : null, values: {}, url: urlOf(page), origin: 'docs' });
}

function sectionEntry(page, anchor, as) {
  const p = pages.get(page), s = p && section(p, anchor);
  if (!s) return null;
  const name = as || /`([^`]+)`/.exec(s.head.text)?.[1] || s.head.text.split(' ')[0];
  // A sub-heading that is itself a parameter or a value has its own entry, so the text stops there.
  const child = s.body.findIndex((b) => b.kind === 'heading' && /^`\w+`/.test(b.text));
  const body = (child > 0 ? s.body.slice(0, child) : s.body).filter((b) => !isRefersTo(b));
  const usage = body.find((b) => b.kind === 'code');
  return finish({ name, title: s.head.text.replace(/`/g, ''), definition: joinBlocks(body), accepts: null, default: null, usage: usage ? clipCode(usage.text) : null, values: {}, url: urlOf(page) + '#' + anchor, origin: 'section' });
}

/** name -> text for each "- `name`: text" bullet and "| `name` | text |" row in these blocks. First one wins. */
function listed(blocks, into = {}) {
  const add = (cell, text) => {
    const m = /^(?:\*\*)?\[?`?([\w-]+)`?(?:\]\([^)]*\))?(?:\*\*)?(?: \([^)]*\))?$/.exec(cell.trim());
    if (m && text && !into[m[1]]) into[m[1]] = unglueBadge(text.trim());
  };
  for (const b of blocks) {
    if (b.kind === 'table') {
      // "Type | Category | Description" and "name | description | example": the Description cell is the meaning, else the longest one.
      const meaning = b.rows[0].findIndex((c, i) => i && /^\**Description/.test(c));
      for (const r of b.rows.slice(1)) add(r[0] || '', r[meaning] || r.slice(1).reduce((a, c) => (c.length > a.length ? c : a), ''));
    }
    if (b.kind === 'list') {
      for (const l of b.text.split('\n')) {
        const m = /^\s*- ((?:\*\*)?\[?`[\w-]+`(?:\]\([^)]*\))?(?:\*\*)?(?: \([^)]*\))?)(?::| - | is | are | )\s*(.*)$/.exec(l);
        if (m && !/^[^[]*\]\(/.test(m[2])) add(m[1], m[2]);
      }
    }
  }
  return into;
}

function listedEntry(page, name, within) {
  const p = pages.get(page);
  const blocks = p && (within ? section(p, within)?.body : p.blocks);
  const text = blocks && listed(blocks)[name];
  if (!text) return null;
  const sample = p.blocks.find((b) => b.kind === 'code' && new RegExp(`(^|\\s)${name}:`).test(b.text));
  return finish({ name, title: name, definition: text[0].toUpperCase() + text.slice(1), accepts: null, default: null, usage: sample ? clipCode(sample.text) : null, values: {}, url: urlOf(page) + (within ? '#' + within : ''), origin: 'section' });
}

/** A note, tip or warning above the meaning moves below the first paragraph that gives it. */
function meaningFirst(text) {
  const inline = /^(\*\*Note:\*\* This feature is in \[[^\]]*\]\([^)]*\)[^.]*\.) (\S.*?)(\n\n[\s\S]*)?$/.exec(text);
  if (inline) return inline[2] + '\n\n' + inline[1] + (inline[3] || '');
  const parts = text.split('\n\n');
  const first = parts.findIndex((p) => !/^(\*\*(Notes?|Tip|Important|Caution|Warning):?\*\*|- )/.test(p));
  if (first < 1 || /^(```|\*\*)/.test(parts[first])) return text;
  return [parts[first], ...parts.slice(0, first), ...parts.slice(first + 1)].join('\n\n');
}

function finish(e) {
  e.definition = meaningFirst(unglueBadge(e.definition));
  if (e.accepts && BOOLEAN.test(e.accepts)) e.values = { yes: '', no: '' };
  return e;
}

// ---- Entries ----

const report = { notFetched: [], unresolved: [], noParent: [], unplaced: [] };
const entries = {}, scopes = {};

/** The entry for a reference, built once. "page@name@section" reads the name from one section only. */
function entry(ref) {
  if (entries[ref]) return ref;
  const listedRef = /^([^#@]+)@([^@]+)(?:@(.+))?$/.exec(ref);
  const [, page, anchor, as] = /^([^#=]+)(?:#([^=]+))?(?:=(.+))?$/.exec(ref);
  const e = EXTRA.entries[ref] ? { name: ref.replace(/^.*[=.]/, ''), title: ref.replace(/^.*[=.]/, ''), accepts: null, default: null, usage: null, values: {}, ...EXTRA.entries[ref], url: urlOf(EXTRA.entries[ref].url), origin: 'written' }
    : listedRef ? listedEntry(...listedRef.slice(1)) : anchor ? sectionEntry(page, anchor, as) : pageEntry(page, as);
  if (!e) { report.unresolved.push(ref); return null; }
  entries[ref] = e;
  return ref;
}
function put(scope, name, ref, keep) {
  scopes[scope] ||= {};
  if (keep && scopes[scope][name]) return;
  const id = entry(ref);
  if (id) scopes[scope][name] = id;
}

await crawl();

// 1. A parameter's own page names its parent block in the hierarchy line.
const FILE_SCOPE = { manifest: 'manifest', model: 'model', explore: 'model', view: 'model', agent: 'model' };
for (const [page, p] of pages) {
  if (/dashboard/.test(page)) continue;
  const f = facts(p);
  if (!f?.name) continue;
  if (f.field || /^param-field-/.test(page)) {
    const types = (f.types || '').toLowerCase().replace(/dimension groups?/g, 'dimension_group');
    const hits = FIELD_SCOPES.filter((s) => (s === 'dimension' ? /dimensions?(?!_)/ : new RegExp(s)).test(types) || (/all|any/.test(types)));
    if (FIELD_SCOPES.includes(f.name)) put('view', f.name, page);
    else if (hits.length) for (const s of hits) put(s, f.name, page);
    else report.noParent.push(page + ' types=' + f.types);
  } else if (f.parents.length) put(f.parents.at(-1), f.name, page);
  else put(FILE_SCOPE[page.split('-')[1]] || 'model', f.name, page);
}

// 2. Dashboards: one page per element type, one section per parameter. Equal sections share one entry.
const seen = new Map();
const votes = {};
for (const [page, p] of pages) {
  const types = EXTRA.dashboardElementTypes[page];
  if (!types) continue;
  const usage = p.blocks.find((b) => b.kind === 'code')?.text || '';
  let parent = null;
  for (const b of p.blocks) {
    // One heading on the site lacks its code marks, so a bare snake_case heading counts too.
    const name = b.kind === 'heading' && b.level >= 3 && /^(?:`([A-Za-z_]\w*)`|[a-z]+(?:_[a-z]+)+$)/.exec(b.text)?.slice(0, 2).findLast(Boolean).replace(/`/g, '');
    if (b.kind === 'heading' && b.level <= 3) parent = name;
    if (!name) continue;
    // A deeper heading is a key inside the parameter above it, so `type` there must not replace the element's own.
    const scope = b.level > 3 && parent ? 'dashboard/elements/' + parent : 'dashboard/elements';
    const e = sectionEntry(page, b.anchor);
    if (!e?.definition) continue;
    e.values = optionValues(usage, name, section(p, b.anchor).body);
    const key = JSON.stringify([name, e.definition.replace(/param-lookml-dashboard-[a-z-]+/g, ''), e.values]);
    if (!seen.has(key)) { const id = page + '#' + b.anchor; seen.set(key, id); entries[id] = e; }
    const id = seen.get(key);
    const vote = (votes[scope] ||= {})[name] ||= {};
    vote[id] = (vote[id] || 0) + 1;
    if (scope === 'dashboard/elements') for (const t of types) (scopes['dashboard/elements:' + t] ||= {})[name] = id;
  }
}
for (const [scope, names] of Object.entries(votes))
  scopes[scope] = Object.fromEntries(Object.entries(names).map(([name, ids]) => [name, Object.entries(ids).sort((a, b) => b[1] - a[1])[0][0]]));

function sample(body) { return body.find((b) => b.kind === 'code')?.text || ''; }
/** Allowed values: the "name: a | b | c" line of the sample, with the meaning from the section's list if it has one. */
function optionValues(usage, name, body) {
  const line = new RegExp(`^\\s*(?:- )?${name}: *([^\\n]*\\|(?:[^\\n]*\\|\\s*\\n)*[^\\n]*)$`, 'm').exec(usage)?.[1];
  const meaning = listed(body);
  if (!line && usage !== sample(body)) return optionValues(sample(body), name, body);
  if (!line) return {};
  const options = line.split('|').map((x) => x.trim().replace(/^['"[]+|['"\]]+$/g, '')).filter((x) => /^[\w-]+$/.test(x));
  // One name left beside free text ("#2ca6cd | mediumblue") is a sample value, not a list of what is allowed.
  if (options.length < 2) return {};
  return Object.fromEntries(options.map((o) => [o, meaning[o] || '']));
}

// 3. Sub-parameters and corrections from the extra file. "like" copies another scope first.
for (const [scope, spec] of Object.entries(EXTRA.scopes)) {
  for (const base of spec.like || []) for (const [n, id] of Object.entries(scopes[base] || {})) (scopes[scope] ||= {})[n] ||= id;
  for (const [name, ref] of Object.entries(spec.names || {})) put(scope, name, ref);
  for (const name of spec.drop || []) delete scopes[scope]?.[name];
}

function onlyLetter(b, letter) {
  return b.kind === 'table' ? { ...b, rows: b.rows.filter((r, i) => !i || r.at(-1).split(' ').includes(letter)) } : b;
}

// 4. Allowed values that live in another page's table, list or headings.
for (const [ref, sources] of Object.entries(EXTRA.values)) {
  const id = entry(ref);
  if (!id) continue;
  const values = {};
  for (const source of sources) {
    if (typeof source === 'object') { Object.assign(values, source); continue; }
    // "|D" keeps the rows of the types table that are valid for that field type letter.
    const [, mode, page, anchor, letter] = /^(\w+):([^#]+)(?:#([^|]+))?(?:\|(\w+))?$/.exec(source);
    const p = pages.get(page);
    const body = anchor ? section(p, anchor)?.body : p.blocks;
    if (!body) { report.unresolved.push(source); continue; }
    if (mode === 'listed') for (const [k, v] of Object.entries(listed(letter ? body.map((b) => onlyLetter(b, letter)) : body))) values[k] ||= v;
    if (mode === 'examples') for (const [k, v] of Object.entries(listed(body))) values[k] ||= `Shows a number like \`${v.replace(/`/g, '')}\`.`;
    if (mode === 'headings') body.forEach((b, i) => {
      const k = b.kind === 'heading' && /^`?([a-z_]+)`?(?: \(.*\))?$/.exec(b.text)?.[1];
      const first = k && body.slice(i + 1).find((x) => x.kind === 'text' && x.text);
      if (first) values[k] ||= trimLeadIn(first.text);
    });
  }
  // "hourX" stands for hour2, hour3 and so on. The page lists the numbers, and real files hold those names.
  for (const source of sources.filter((s) => typeof s === 'string')) {
    const text = pages.get(/^\w+:([^#|]+)/.exec(source)[1]).blocks.map((b) => b.text || '').join('\n');
    for (const [, name, list] of text.matchAll(/In `(\w+X)` the `X` is replaced with ([\d, or]+)/g))
      if (values[name]) {
        const numbers = list.match(/\d+/g);
        for (const n of numbers) values[name.slice(0, -1) + n] ||= values[name].replace('with the specified number of', 'of ' + n);
        if (!values[name].includes(' X is ')) values[name] += ` X is ${numbers.slice(0, -1).join(', ')} or ${numbers.at(-1)}, for example \`${name.slice(0, -1) + numbers.at(-1)}\`.`;
      }
  }
  const only = EXTRA.valuesOnly[ref];
  entries[id].values = Object.fromEntries(Object.entries(values).filter(([k]) => !only || only.includes(k))
    .map(([k, v]) => [k, v.replace(/([^.])\.\.$/, '$1.')]).map(([k, v]) => [k, v.length > VALUE_MAX ? v.slice(0, v.lastIndexOf('. ', VALUE_MAX) + 1) || v : v]));
}

// Definitions rewritten by hand; the sample, values and link still come from the page.
for (const [ref, text] of Object.entries(EXTRA.definitions)) {
  if (entries[ref]) entries[ref].definition = text;
  else report.unresolved.push(ref);
}

// Entries whose page starts with a condition or the background get one sentence that says what the parameter does.
for (const [ref, text] of Object.entries(EXTRA.leads)) {
  if (entries[ref]) entries[ref].definition = text + '\n\n' + entries[ref].definition;
  else report.unresolved.push(ref);
}

// The element types are the pages themselves; no page lists them all.
const elementTypes = Object.fromEntries(Object.entries(EXTRA.dashboardElementTypes).flatMap(([page, types]) => types.map((t) =>
  [t, `Element of the kind "${page.replace('param-lookml-dashboard-', '').replace(/-/g, ' ')}". See [its parameters](${urlOf(page)}).`])));
for (const [scope, names] of Object.entries(scopes))
  if (/^dashboard\/elements(:|$)/.test(scope) && names.type) entries[names.type].values = elementTypes;

// 5. The last fallback: every name once, the most general block first.
const ORDER = ['dimension', 'measure', 'view', 'explore', 'model', 'join', 'manifest', 'dimension_group', 'parameter', 'filter', 'derived_table'];
const any = {};
for (const scope of [...ORDER, ...Object.keys(scopes).filter((s) => !s.startsWith('dashboard')), ...Object.keys(scopes)])
  for (const [name, id] of Object.entries(scopes[scope] || {})) any[name] ||= id;
scopes['*'] = any;

// Entries nothing points at are dropped, and both maps are written in a stable order.
const used = new Set(Object.values(scopes).flatMap((s) => Object.values(s)));
const sorted = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)));

// What the docs define and the dictionary lacks: it needs a line in the extra file. Reported, never fatal.
const known = new Set([...Object.keys(any), ...Object.values(entries).flatMap((e) => [e.name, ...Object.keys(e.values)])]);
const behind = new Set([...used].map((id) => entries[id].url.split('#')[0].split('/').pop()));
for (const [page, p] of pages) {
  const isDashboard = /^param-lookml-dashboard-/.test(page);
  if (isDashboard ? !EXTRA.dashboardElementTypes[page] && !behind.has(page) : /^param-/.test(page) && !behind.has(page)) report.unplaced.push(page);
  for (const b of p.blocks) {
    const name = b.kind === 'heading' && b.level > 1 && /^`([a-z][a-z0-9_]+)`/.exec(b.text)?.[1];
    if (name && !known.has(name)) report.unplaced.push(page + '#' + b.anchor);
    if (b.kind === 'table') for (const r of b.rows.slice(1)) {
      const row = /^\[?`([a-z][a-z0-9_]+)`/.exec(r[0] || '')?.[1];
      if (row && !known.has(row)) report.unplaced.push(page + '@' + row);
    }
    if (b.kind === 'code' && !isDashboard) for (const [, key] of b.text.matchAll(/^\s+([a-z][a-z_]+): *(?:["{[]|[\w+-]+(?: \{|$))/gm))
      if (!known.has(key)) report.unplaced.push(page + '@' + key);
  }
}
report.unplaced = [...new Set(report.unplaced)].filter((ref) => !NOT_PARAMETERS.test(ref)).sort();

const result = {
  source: {
    // `shape` is the version of this file's structure, `built` tells which of two copies is newer.
    shape: SHAPE, built: new Date().toISOString(),
    title: 'Looker reference documentation, Google Cloud', url: BASE + 'lookml-quick-reference',
    licence: 'CC BY 4.0', licenceUrl: 'https://creativecommons.org/licenses/by/4.0/', retrieved: new Date(oldest).toISOString().slice(0, 10),
    changes: 'Text was shortened and reformatted, tables were turned into lists, and some entries were rewritten by hand. Code samples are under the Apache 2.0 License.',
  },
  scopes: sorted(Object.fromEntries(Object.entries(scopes).filter(([, v]) => Object.keys(v).length).map(([k, v]) => [k, sorted(v)]))),
  entries: sorted(Object.fromEntries(Object.entries(entries).filter(([id]) => used.has(id)))),
};
mkdirSync(new URL('.', OUT), { recursive: true });
// Written beside the target and renamed, so a running server never reads half a file.
const partial = new URL(OUT + '.partial');
writeFileSync(partial, JSON.stringify(result) + '\n');
renameSync(partial, OUT);
const printed = JSON.stringify({ pages: pages.size, fetched, entries: used.size, bytes: statSync(OUT).size, ...report }, null, 1);
if (OPTIONS.report) writeFileSync(OPTIONS.report, printed + '\n');
console.log(printed);
console.log(Object.entries(scopes).filter(([s]) => !s.includes(':')).map(([s, v]) => s + ' ' + Object.keys(v).length).join(', '));
