// dbt language features on core: Cmd+click / F12 targets, hover cards and diagnostics while typing for
// ref(), source() and macro calls. Everything runs in the browser against one symbol index fetched from
// GET /api/dbt/symbols (models, sources, macros with file and line), so a check costs no round trip.
// Dynamic arguments (anything that is not a string literal) are skipped, never flagged.
import { DBT_API, toDbtPath } from './api';
import { EditorView, hoverTooltip, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import type { EditorState, Extension } from '@codemirror/state';
import { setDiagnostics, type Diagnostic } from '@codemirror/lint';
import { publish, type LspDiagnostic } from '../lsp/diag-store.svelte';
import { errorParts } from './errlinks';
import { dbt } from './state.svelte';
import { fnCard, inJinja } from './sqlfn';
import { docCardHtml, lookupDoc, type DocCatalog } from '../hover-docs';

// --- Fusion: the same features through the node-owned dbt lsp connection (POST /api/dbt/lsp) -------------

const onFusion = () => dbt.engine === 'fusion' && dbt.state === 'ready';
function lspPos(state: EditorState, pos: number) { const l = state.doc.lineAt(pos); return { line: l.number - 1, character: pos - l.from }; }
async function fusionLsp(method: string, path: string, position?: { line: number; character: number }) {
  const r = await fetch(DBT_API + 'lsp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method, path, position }) });
  return r.ok ? (await r.json()).result : null;
}
type LspRange = { start: { line: number; character: number }; end: { line: number; character: number } };
type LspLoc = { uri?: string; range?: LspRange; targetUri?: string; targetSelectionRange?: LspRange; targetRange?: LspRange };
/** Go to definition on either engine: Fusion asks dbt lsp, core uses the symbol index. */
export async function definitionAtAsync(path: string, state: EditorState, pos: number): Promise<Target | null> {
  if (!onFusion()) return definitionAt(state, pos);
  try {
    const r = await fusionLsp('textDocument/definition', path, lspPos(state, pos));
    const loc = (Array.isArray(r) ? r[0] : r) as LspLoc | null;
    const p = loc?.targetUri ?? loc?.uri, rg = loc?.targetSelectionRange ?? loc?.targetRange ?? loc?.range;
    return p ? { path: p, line: (rg?.start.line ?? 0) + 1 } : await fusionRefFile(state, pos);
  } catch { return null; }
}
// dbt lsp resolves ref() only inside a model, not inside a macro body; the lineage graph still knows the file.
async function fusionRefFile(state: EditorState, pos: number): Promise<Target | null> {
  const c = callAt(state.doc.toString(), pos);
  const a = c?.name === 'ref' ? c.args.filter((x) => !x.kw) : [];
  const name = a.length >= 2 ? a[1].value : a[0]?.value;
  if (!name) return null;
  const j = await (await fetch(DBT_API + 'graph', { cache: 'no-cache' })).json() as { nodes?: { name: string; path?: string }[] };
  const n = (j.nodes || []).find((x) => x.name === name && x.path);
  return n?.path ? { path: n.path, line: 1 } : null;
}
/** ref('name') to the file named after the model (or seed), found by file name; scope is the dbt workspace,
 * '.' at the served root. Works with dbt stopped: the index-backed lookup needs a running engine. */
export async function refFileByName(state: EditorState, pos: number, scope: string): Promise<Target | null> {
  const c = callAt(state.doc.toString(), pos);
  const a = c && !c.pkg && c.name === 'ref' ? c.args.filter((x) => !x.kw) : [];
  const name = a.length >= 2 ? a[1].value : a[0]?.value;
  if (!name || !/^[\w.-]+$/.test(name)) return null;
  try {
    const r = await fetch('/api/quickopen?q=' + encodeURIComponent(name) + '&path=' + encodeURIComponent(scope));
    const files = ((await r.json()) as { files?: { path: string }[] }).files ?? [];
    const rank = (p: string) => {
      const m = /(?:^|\/)([^/]+)\.(sql|py|csv)$/i.exec(p);
      if (!m || m[1] !== name) return -1;
      return (/(^|\/)(dbt_packages|dbt_internal_packages|target)\//.test(p) ? 0 : 3) - ['sql', 'py', 'csv'].indexOf(m[2].toLowerCase()) / 10;
    };
    const best = files.map((f) => ({ p: f.path, r: rank(f.path) })).filter((x) => x.r >= 0).sort((x, y) => y.r - x.r)[0];
    return best ? { path: scope === '.' ? best.p : scope + '/' + best.p, line: 1 } : null;
  } catch { return null; }
}
// dbt lsp has no hover for the project's own macros; GET /api/dbt/macros scans macros/ for their signature,
// doc comment and line. Read once per page (cleared on a failed read so the next hover asks again).
type ScannedMacro = { name: string; args: string; line: number; doc: string; pkg: string | null; path: string };
let ownMacros: Promise<ScannedMacro[]> | null = null;
async function fusionMacroCard(name: string): Promise<string | null> {
  ownMacros ??= fetch(DBT_API + 'macros', { cache: 'no-cache' }).then((r) => r.json()).then((j) => j.macros as ScannedMacro[]).catch(() => { ownMacros = null; return []; });
  const m = (await ownMacros).find((x) => x.name === name && x.pkg == null);
  return m ? '<b>' + esc(m.name) + '(' + esc(m.args) + ')</b> <span class="k">macro</span>' + (m.doc ? '<p>' + mdLite(m.doc) + '</p>' : '') + '<p class="k">' + esc(m.path) + ':' + m.line + '</p>' : null;
}
// Fusion hover markdown: inline bold and code, "- " lists, "#" headings and pipe tables.
function mdInline(s: string): string {
  return esc(s).replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '<code>$1</code>');
}
function mdLite(s: string): string {
  const out: string[] = [], lines = s.split('\n');
  const cells = (l: string) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^\s*\|/.test(l)) {
      const rows: string[][] = [];
      for (; i < lines.length && /^\s*\|/.test(lines[i]); i++) if (!/^\s*\|[\s:|-]+\|?\s*$/.test(lines[i])) rows.push(cells(lines[i]));
      i--;
      out.push('<table>' + rows.map((r, n) => '<tr>' + r.map((c) => (n ? '<td>' : '<th>') + mdInline(c) + (n ? '</td>' : '</th>')).join('') + '</tr>').join('') + '</table>');
    } else if (/^\s*[-*] /.test(l)) {
      const items: string[] = [];
      for (; i < lines.length && /^\s*[-*] /.test(lines[i]); i++) items.push('<li>' + mdInline(lines[i].replace(/^\s*[-*] /, '')) + '</li>');
      i--;
      out.push('<ul>' + items.join('') + '</ul>');
    } else if (/^#{1,6} /.test(l)) out.push('<b>' + mdInline(l.replace(/^#+ /, '')) + '</b><br>');
    else if (l.trim()) out.push(mdInline(l) + '<br>');
  }
  return out.join('');
}
async function fusionDiagnostics(view: EditorView, path: string) {
  try {
    const j = await (await fetch(DBT_API + 'diagnostics', { cache: 'no-store' })).json();
    const list = ((j.files || {})[path] || []) as { range: LspRange; severity?: number; message: string }[];
    const doc = view.state.doc, at = (p: { line: number; character: number }) => { const l = doc.line(Math.min(p.line + 1, doc.lines)); return Math.min(l.from + p.character, l.to); };
    show(view, path, list.map((d) => ({ from: at(d.range.start), to: at(d.range.end), severity: d.severity && d.severity > 1 ? 'warning' : 'error', message: d.message } as Problem)));
  } catch { /* engine stopped */ }
}

type Model = { id: string; name: string; pkg: string; type: string; v: string | number | null; latest: string | number | null; path: string | null; line: number; desc: string; mat: string | null; cols: number; parents: number; children: number };
type Source = { id: string; source: string; name: string; pkg: string; path: string | null; line: number; desc: string; sdesc: string; cols: number; children: number };
type Macro = { id: string; calls?: string[]; dispatch?: { name: string; ns: string | null; impl: string | null; cands: string[] }; name: string; pkg: string; path: string | null; line: number; desc: string; sig: { params: string[]; required: number; varargs: boolean; kwargs: boolean } | null };
export type DbtIndex = { gen: number; project: string; models: Model[]; sources: Source[]; macros: Macro[]; byName: Map<string, Model[]>; macrosByName: Map<string, Macro[]>; pkgs: Set<string>; macroById: Map<string, Macro>; callers: Map<string, number> };

let index: DbtIndex | null = null;
let loading: Promise<DbtIndex | null> | null = null;
const listeners = new Set<() => void>();

/** Fetch (or confirm) the symbol index. Cheap when unchanged: the server answers {unchanged} for the same gen. */
export function loadIndex(force = false): Promise<DbtIndex | null> {
  if (loading && !force) return loading;
  loading = (async () => {
    try {
      const r = await fetch(DBT_API + 'symbols' + (index ? '?have=' + index.gen : ''), { cache: 'no-store' });
      if (!r.ok) return index;
      const j = await r.json();
      if (j.unchanged) return index;
      const byName = new Map<string, Model[]>(), macrosByName = new Map<string, Macro[]>();
      for (const m of j.models as Model[]) (byName.get(m.name) ?? byName.set(m.name, []).get(m.name)!).push(m);
      for (const m of j.macros as Macro[]) (macrosByName.get(m.name) ?? macrosByName.set(m.name, []).get(m.name)!).push(m);
      const macroById = new Map((j.macros as Macro[]).map((m) => [m.id, m])), callers = new Map<string, number>();
      for (const m of j.macros as Macro[]) for (const c of m.calls ?? []) callers.set(c, (callers.get(c) ?? 0) + 1);
      for (const m of j.models as (Model & { macros?: string[] })[]) for (const c of m.macros ?? []) callers.set(c, (callers.get(c) ?? 0) + 1);
      index = { ...j, byName, macrosByName, pkgs: new Set((j.macros as Macro[]).map((m) => m.pkg)), macroById, callers };
      for (const fn of listeners) fn();
      return index;
    } catch { return index; } finally { loading = null; }
  })();
  return loading;
}

// --- parsing -------------------------------------------------------------------

type Arg = { value: string | null; from: number; to: number; kw?: string };
export type Call = { name: string; pkg: string | null; from: number; to: number; nameFrom: number; args: Arg[]; dynamic: boolean };

/** Jinja expression and statement spans; comments are skipped. */
function jinjaSpans(text: string): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  const rx = /\{\{|\{%|\{#/g;
  let m: RegExpExecArray | null;
  while ((m = rx.exec(text))) {
    const close = m[0] === '{{' ? '}}' : m[0] === '{%' ? '%}' : '#}';
    const end = text.indexOf(close, m.index + 2);
    if (end < 0) break;
    if (m[0] !== '{#') out.push({ from: m.index + 2, to: end });
    rx.lastIndex = end + 2;
  }
  return out;
}

/** Split call arguments at top-level commas; string literals become values, anything else is dynamic. */
function parseArgs(text: string, open: number): { args: Arg[]; end: number; dynamic: boolean } | null {
  const args: Arg[] = [];
  let depth = 0, i = open + 1, start = i, dynamic = false;
  const push = (to: number) => {
    const raw = text.slice(start, to);
    const lead = raw.length - raw.trimStart().length;
    const t = raw.trim();
    if (!t) return;
    const kw = /^(\w+)\s*=\s*/.exec(t);
    const val = kw ? t.slice(kw[0].length) : t;
    const lit = /^(['"])([^'"]*)\1$/.exec(val) || (kw && /^\d+(\.\d+)?$/.exec(val) ? [val, '', val] : null);
    if (!lit) dynamic = true;
    const vFrom = start + lead + (kw ? kw[0].length : 0);
    args.push({ value: lit ? lit[2] : null, from: vFrom + (lit && lit[1] ? 1 : 0), to: vFrom + val.length - (lit && lit[1] ? 1 : 0), kw: kw?.[1] });
  };
  for (; i < text.length; i++) {
    const c = text[i];
    if (c === "'" || c === '"') { const e = text.indexOf(c, i + 1); if (e < 0) return null; i = e; continue; }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) { if (c !== ')') return null; push(i); return { args, end: i + 1, dynamic }; }
      depth--;
    } else if (c === ',' && depth === 0) { push(i); start = i + 1; }
  }
  return null;
}

/** Every call inside Jinja: ref, source, and anything else that looks like name( or pkg.name(. */
export function findCalls(text: string): Call[] {
  const out: Call[] = [];
  for (const s of jinjaSpans(text)) {
    const body = text.slice(s.from, s.to);
    const rx = /(?:([A-Za-z_]\w*)\.)?([A-Za-z_]\w*)\s*\(/g;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(body))) {
      const before = body[m.index - 1];
      if (before === '.' || before === '|' || /\w/.test(before ?? '')) continue;
      // Skip anything inside a string literal of the span.
      const q = body.slice(0, m.index).replace(/\\./g, '');
      if (((q.match(/'/g)?.length ?? 0) % 2) || ((q.match(/"/g)?.length ?? 0) % 2)) continue;
      const open = s.from + m.index + m[0].length - 1;
      const p = parseArgs(text, open);
      if (!p) continue;
      out.push({ name: m[2], pkg: m[1] ?? null, from: s.from + m.index, to: p.end, nameFrom: s.from + m.index + (m[1] ? m[1].length + 1 : 0), args: p.args, dynamic: p.dynamic });
    }
  }
  return out;
}

// --- resolution ------------------------------------------------------------------

const BUILTINS = new Set(('ref source config var env_var is_incremental log print return run_query statement exceptions adapter modules ' +
  'fromjson tojson fromyaml toyaml set set_strict zip zip_strict range dict list lipsum cycler joiner namespace load_result ' +
  'load_relation load_cached_relation api write render try_or_compiler_error diff_of_two_dicts local_md5 invocation_id caller ' +
  'varargs kwargs builtins doc metric selected_resources graph flags model this target context store_result store_raw_result ' +
  'debug super loop submit_python_job function if for macro call filter test materialization snapshot docs elif else ' +
  'not and or in is none true false True False None get_where_subquery dbt_version project_name run_started_at database schema ' +
  'sql_header persist_docs').split(' '));

function versionOf(c: Call) { const a = c.args.find((x) => x.kw === 'v' || x.kw === 'version'); return a ? a.value : undefined; }

export function resolveModel(idx: DbtIndex, c: Call): Model | null {
  const pos = c.args.filter((a) => !a.kw);
  const name = pos.length >= 2 ? pos[1].value : pos[0]?.value;
  const pkg = pos.length >= 2 ? pos[0].value : null;
  if (!name) return null;
  const cands = (idx.byName.get(name) ?? []).filter((m) => !pkg || m.pkg === pkg);
  const v = versionOf(c);
  if (v != null) return cands.find((m) => String(m.v) === String(v)) ?? null;
  return cands.find((m) => m.v == null || String(m.v) === String(m.latest)) ?? cands[0] ?? null;
}
export function resolveSource(idx: DbtIndex, c: Call): Source | null {
  const [a, b] = c.args.filter((x) => !x.kw);
  return idx.sources.find((s) => s.source === a?.value && s.name === b?.value) ?? null;
}
export function resolveMacro(idx: DbtIndex, c: Call): Macro | null {
  const all = idx.macrosByName.get(c.name) ?? [];
  if (c.pkg) return all.find((m) => m.pkg === c.pkg) ?? null;
  return all.find((m) => m.pkg === idx.project) ?? all.find((m) => !m.pkg.startsWith('dbt')) ?? all[0] ?? null;
}

function lev(a: string, b: string): number {
  const d = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0]; d[0] = i;
    for (let j = 1; j <= b.length; j++) { const t = d[j]; d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = t; }
  }
  return d[b.length];
}
function nearest(name: string, pool: Iterable<string>): string | null {
  let best: string | null = null, bd = Math.max(2, Math.floor(name.length / 3)) + 1;
  for (const p of pool) { if (Math.abs(p.length - name.length) >= bd) continue; const d = lev(name, p); if (d < bd) { bd = d; best = p; } }
  return best;
}
const hint = (n: string | null) => (n ? "; did you mean '" + n + "'?" : '');

/** Names a file defines for itself: set targets, for loop variables, macro and generic test names and their parameters. */
function localNames(text: string): Set<string> {
  const s = new Set<string>();
  for (const m of text.matchAll(/\{%-?\s*(?:set|for)\s+([\w\s,]+?)\s*(?:=|in\b|-?%\})/g)) for (const n of m[1].split(',')) s.add(n.trim());
  for (const m of text.matchAll(/\{%-?\s*(?:macro|test|materialization)\s+(\w+)\s*\(([^)]*)\)/g)) { s.add(m[1]); for (const a of m[2].split(',')) s.add(a.split('=')[0].trim()); }
  return s;
}

export type Problem = { from: number; to: number; severity: 'error' | 'warning'; message: string };

const BLOCKS = new Set(['if', 'for', 'macro', 'call', 'filter', 'materialization', 'test', 'snapshot', 'docs', 'raw']);

/** Static checks: unknown ref, source or macro, macro argument count, unbalanced Jinja. */
export function check(text: string, idx: DbtIndex | null): Problem[] {
  const out: Problem[] = [];
  // Unbalanced delimiters: an opener with no closer before the next opener.
  const opens = /\{\{|\{%|\{#/g;
  let m: RegExpExecArray | null;
  while ((m = opens.exec(text))) {
    const close = m[0] === '{{' ? '}}' : m[0] === '{%' ? '%}' : '#}';
    const end = text.indexOf(close, m.index + 2);
    const nextOpen = text.slice(m.index + 2).search(/\{\{|\{%/);
    if (end < 0 || (m[0] !== '{#' && nextOpen >= 0 && m.index + 2 + nextOpen < end)) {
      out.push({ from: m.index, to: m.index + 2, severity: 'error', message: "unclosed '" + m[0] + "': no matching '" + close + "'" });
      if (end < 0) break;
    }
    opens.lastIndex = Math.max(m.index + 2, end + 2);
  }
  const stack: { tag: string; from: number; to: number }[] = [];
  // A tag inside a {# #} comment (a commented-out old macro) is not a block; blank comments, offsets kept.
  const live = text.replace(/\{#[\s\S]*?#\}/g, (c) => c.replace(/[^\n]/g, ' '));
  for (const t of live.matchAll(/\{%-?\s*(end)?(\w+)([^%]*)-?%\}/g)) {
    const [, end, tag, rest] = t;
    const from = t.index!, to = from + t[0].length;
    if (!end && (BLOCKS.has(tag) || (tag === 'set' && !rest.includes('=')))) stack.push({ tag, from, to });
    else if (end) {
      const top = stack[stack.length - 1];
      if (top && top.tag === tag) stack.pop();
      else out.push({ from, to, severity: 'error', message: "'end" + tag + "' without a matching '" + tag + "'" + (top ? " (open block is '" + top.tag + "')" : '') });
    }
  }
  for (const b of stack) out.push({ from: b.from, to: b.to, severity: 'error', message: "'" + b.tag + "' block is never closed with 'end" + b.tag + "'" });
  if (!idx) return out;
  const locals = localNames(text);
  for (const c of findCalls(text)) {
    if (c.dynamic && (c.name === 'ref' || c.name === 'source')) continue;
    if (!c.pkg && c.name === 'ref') {
      const pos = c.args.filter((a) => !a.kw);
      const nameArg = pos.length >= 2 ? pos[1] : pos[0];
      if (!nameArg?.value || resolveModel(idx, c)) continue;
      const v = versionOf(c);
      const known = idx.byName.get(nameArg.value);
      const msg = known && v != null ? "model '" + nameArg.value + "' has no version " + v
        : pos.length >= 2 && known ? "model '" + nameArg.value + "' is not in package '" + pos[0].value + "'"
        : "unknown model '" + nameArg.value + "' in ref()" + hint(nearest(nameArg.value, idx.byName.keys()));
      out.push({ from: nameArg.from, to: nameArg.to, severity: 'error', message: msg });
    } else if (!c.pkg && c.name === 'source') {
      const [a, b] = c.args.filter((x) => !x.kw);
      if (!a?.value || !b?.value || resolveSource(idx, c)) continue;
      const tables = idx.sources.filter((s) => s.source === a.value);
      if (!tables.length) out.push({ from: a.from, to: a.to, severity: 'error', message: "unknown source '" + a.value + "'" + hint(nearest(a.value, new Set(idx.sources.map((s) => s.source)))) });
      else out.push({ from: b.from, to: b.to, severity: 'error', message: "source '" + a.value + "' has no table '" + b.value + "'" + hint(nearest(b.value, tables.map((s) => s.name))) });
    } else {
      if (c.pkg && !idx.pkgs.has(c.pkg)) continue; // adapter.x(), modules.x(), a variable's method
      if (!c.pkg && (BUILTINS.has(c.name) || locals.has(c.name))) continue;
      const mac = resolveMacro(idx, c);
      const nameTo = c.nameFrom + c.name.length;
      if (!mac) {
        const pool = c.pkg ? idx.macros.filter((x) => x.pkg === c.pkg).map((x) => x.name) : idx.macrosByName.keys();
        out.push({ from: c.nameFrom, to: nameTo, severity: 'error', message: (c.pkg ? "package '" + c.pkg + "' has no macro '" + c.name + "'" : "unknown macro '" + c.name + "'") + hint(nearest(c.name, pool)) });
        continue;
      }
      const sig = mac.sig;
      if (!sig || c.dynamic) continue;
      const positional = c.args.filter((a) => !a.kw).length;
      const kws = new Set(c.args.filter((a) => a.kw).map((a) => a.kw!));
      const names = sig.params.map((p) => p.split('=')[0].trim());
      const missing = names.slice(positional, sig.required).filter((n) => !kws.has(n));
      if (positional > names.length && !sig.varargs) out.push({ from: c.nameFrom, to: nameTo, severity: 'error', message: "macro '" + c.name + "' takes at most " + names.length + ' arguments, got ' + positional });
      else if (missing.length && !sig.kwargs) out.push({ from: c.nameFrom, to: nameTo, severity: 'warning', message: "macro '" + c.name + "' is missing argument" + (missing.length > 1 ? 's ' : ' ') + missing.join(', ') });
    }
  }
  return out;
}

/** The call whose name or literal argument covers pos. */
export function callAt(text: string, pos: number): Call | null {
  let best: Call | null = null;
  for (const c of findCalls(text)) if (pos >= c.nameFrom && pos <= c.to && (!best || c.nameFrom > best.nameFrom)) best = c;
  return best;
}

/** `word` names the symbol at the target when it differs from the clicked one (a dispatch implementation). */
export type Target = { path: string; line: number; word?: string };
export function definitionAt(state: EditorState, pos: number): Target | null {
  const idx = index;
  if (!idx) return null;
  const c = callAt(state.doc.toString(), pos);
  if (!c) return null;
  let hit: Model | Source | Macro | null = !c.pkg && c.name === 'ref' ? resolveModel(idx, c) : !c.pkg && c.name === 'source' ? resolveSource(idx, c) : resolveMacro(idx, c);
  // A dispatching macro: go to the implementation dbt picks for this adapter (the Macro chain tab lists the others).
  const impl = hit && 'dispatch' in hit && hit.dispatch?.impl ? idx.macroById.get(hit.dispatch.impl) : undefined;
  if (impl?.path) hit = impl;
  return hit?.path ? { path: hit.path, line: hit.line, word: impl?.path ? impl.name : undefined } : null;
}

const esc = (s: string) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!);
function card(c: Call, idx: DbtIndex): string | null {
  if (!c.pkg && c.name === 'ref') {
    const m = resolveModel(idx, c);
    if (!m) return null;
    return '<b>' + esc(m.name) + '</b> <span class="k">' + esc(m.type) + (m.mat ? ' · ' + esc(m.mat) : '') + (m.v != null ? ' · v' + esc(String(m.v)) : '') + '</span>' +
      (m.desc ? '<p>' + esc(m.desc) + '</p>' : '<p class="k">No description</p>') +
      '<p class="k">' + m.cols + ' documented columns · ' + m.parents + ' parents · ' + m.children + ' children' + (m.pkg !== idx.project ? ' · package ' + esc(m.pkg) : '') + '</p>' +
      (m.path ? '<p class="k">' + esc(m.path) + '</p>' : '');
  }
  if (!c.pkg && c.name === 'source') {
    const s = resolveSource(idx, c);
    if (!s) return null;
    return '<b>' + esc(s.source + '.' + s.name) + '</b> <span class="k">source</span>' + (s.desc || s.sdesc ? '<p>' + esc(s.desc || s.sdesc) + '</p>' : '<p class="k">No description</p>') +
      '<p class="k">' + s.cols + ' documented columns · ' + s.children + ' children</p>' + (s.path ? '<p class="k">' + esc(s.path) + ':' + s.line + '</p>' : '');
  }
  const mac = resolveMacro(idx, c);
  if (!mac) return null;
  return '<b>' + esc(mac.pkg + '.' + mac.name) + '(' + esc(mac.sig?.params.join(', ') ?? '') + ')</b> <span class="k">macro</span>' +
    (mac.desc ? '<p>' + esc(mac.desc) + '</p>' : '') +
    (mac.dispatch ? '<p class="k">dispatches to ' + (mac.dispatch.impl ? '<b>' + esc(mac.dispatch.impl.replace(/^macro\./, '')) + '</b>' : 'nothing found') +
      (mac.dispatch.cands.length > 1 ? ' (also ' + mac.dispatch.cands.slice(1).map((x) => esc(x.replace(/^macro\./, ''))).join(', ') + ')' : '') + '</p>' : '') +
    '<p class="k">called by ' + (idx.callers.get(mac.id) ?? 0) + '</p>' + (mac.path ? '<p class="k">' + esc(mac.path) + ':' + mac.line + '</p>' : '<p class="k">built into dbt</p>');
}

const toLsp = (state: EditorState, p: Problem): LspDiagnostic => {
  const a = state.doc.lineAt(p.from), b = state.doc.lineAt(p.to);
  return { range: { start: { line: a.number - 1, character: p.from - a.from }, end: { line: b.number - 1, character: p.to - b.from } }, severity: p.severity === 'error' ? 1 : 2, message: p.message, source: 'dbt' } as LspDiagnostic;
};
function show(view: EditorView, path: string, probs: Problem[]) {
  const diags: Diagnostic[] = probs.map((p) => ({ from: p.from, to: Math.max(p.to, p.from), severity: p.severity, message: p.message, source: 'dbt' }));
  view.dispatch(setDiagnostics(view.state, diags));
  publish('dbt', path, probs.map((p) => toLsp(view.state, p)));
}

export let lastCheckMs = 0;

/** Editor extension for one dbt project file; path is workspace-relative. */
export function dbtLanguage(path: string): Extension {
  const plugin = ViewPlugin.fromClass(class {
    timer: ReturnType<typeof setTimeout> | null = null;
    off: () => void;
    constructor(readonly view: EditorView) {
      const fn = () => this.run();
      listeners.add(fn);
      this.off = () => listeners.delete(fn);
      void loadIndex().then(() => this.run());
    }
    update(u: ViewUpdate) {
      if (!u.docChanged) return;
      if (this.timer) clearTimeout(this.timer);
      this.timer = setTimeout(() => this.run(), 250);
    }
    run() {
      // Fusion reports diagnostics for the saved file; the browser-side checks belong to the core index.
      if (onFusion()) { void fusionDiagnostics(this.view, path); return; }
      const t0 = performance.now();
      const probs = check(this.view.state.doc.toString(), index);
      lastCheckMs = performance.now() - t0;
      show(this.view, path, probs);
    }
    destroy() { this.off(); if (this.timer) clearTimeout(this.timer); publish('dbt', path, []); }
  });
  const hover = hoverTooltip(async (view, pos) => {
    // A dbt built-in or a catalogued SQL function under the pointer is dbtBuiltinHover's card, on every engine.
    if (await builtinAt(view.state, pos) || await fnCard(view.state, pos)) return null;
    if (onFusion()) {
      const c = callAt(view.state.doc.toString(), pos);
      const r = await fusionLsp('textDocument/hover', path, lspPos(view.state, pos)).catch(() => null) as { contents?: string | { value?: string } } | null;
      const v = typeof r?.contents === 'string' ? r.contents : r?.contents?.value;
      const w = view.state.wordAt(pos);
      if (!v) { const html = c && await fusionMacroCard(c.name); return html ? { pos: c!.nameFrom, end: c!.to, above: true, create: () => { const dom = document.createElement('div'); dom.className = 'cm-dbt-hover'; dom.innerHTML = html; return { dom }; } } : null; }
      return { pos: c?.nameFrom ?? w?.from ?? pos, end: c?.to ?? w?.to ?? pos, above: true, create: () => { const dom = document.createElement('div'); dom.className = 'cm-dbt-hover'; dom.innerHTML = mdLite(v); return { dom }; } };
    }
    const idx = index;
    const c = idx && callAt(view.state.doc.toString(), pos);
    const html = c && card(c, idx!);
    if (!c || !html) return null;
    return { pos: c.nameFrom, end: c.to, above: true, create: () => { const dom = document.createElement('div'); dom.className = 'cm-dbt-hover'; dom.innerHTML = html; return { dom }; } };
  }, { hoverTime: 250 });
  // Compile-on-save is driven by CodeTab from the shell's gmd:saved event, after the write succeeds.
  return [plugin, hover, hoverTheme];
}

const hoverTheme = EditorView.baseTheme({ '.cm-dbt-hover': { padding: '6px 10px', maxWidth: '460px', maxHeight: '360px', overflow: 'auto', fontSize: '12px', lineHeight: '1.45' }, '.cm-dbt-hover p': { margin: '4px 0 0' }, '.cm-dbt-hover .k': { opacity: '0.7' }, '.cm-dbt-hover pre.sig, .cm-dbt-hover pre.ex': { margin: '0', whiteSpace: 'pre-wrap', fontFamily: 'var(--mono, monospace)' }, '.cm-dbt-hover pre.ex': { margin: '6px 0 0', padding: '4px 6px', background: 'rgba(128,128,128,0.12)', borderRadius: '3px' }, '.cm-dbt-hover a': { color: 'inherit' }, '.cm-dbt-hover ul': { margin: '2px 0 4px', paddingLeft: '18px' }, '.cm-dbt-hover table': { borderCollapse: 'collapse', margin: '4px 0' }, '.cm-dbt-hover th, .cm-dbt-hover td': { border: '1px solid rgba(128,128,128,0.35)', padding: '1px 6px', textAlign: 'left', verticalAlign: 'top' } });

// --- dbt built-ins (ref, this, is_incremental(), adapter.*, ...): an offline card from the vendored builtins.json
// (data from the dbt docs; the generator is not shipped). Needs no engine, so it is attached to every .sql file
// of a dbt project, dbt off, core or Fusion.
let builtins: Promise<DocCatalog> | null = null;
const loadBuiltins = () => (builtins ??= import('./builtins.json').then((m) => (m.default ?? m) as DocCatalog));

/** The built-in named at pos inside Jinja (the dotted member if catalogued, else its head), with its range. */
export async function builtinAt(state: EditorState, pos: number): Promise<{ from: number; to: number; html: string } | null> {
  const line = state.doc.lineAt(pos), s = line.text, i = pos - line.from;
  let a = i, b = i;
  while (a > 0 && /[\w.]/.test(s[a - 1])) a--;
  while (b < s.length && /\w/.test(s[b])) b++;
  if (a === b || !inJinja(state.doc.toString(), pos)) return null;
  // Inside a string literal of the tag ('my_model' in ref('my_model')) is the ref card's, not ours.
  const open = Math.max(s.lastIndexOf('{{', a), s.lastIndexOf('{%', a));
  const q = s.slice(Math.max(open, 0), a).replace(/\\./g, '');
  if (((q.match(/'/g)?.length ?? 0) % 2) || ((q.match(/"/g)?.length ?? 0) % 2)) return null;
  // A keyword argument name (database= in get_relation(database=...)) is not the built-in of that name.
  if (/^\s*=(?!=)/.test(s.slice(b))) return null;
  const upto = s.slice(a, b), head = upto.split('.')[0];
  const cat = await loadBuiltins();
  const name = lookupDoc(cat, upto) ? upto : lookupDoc(cat, head) ? head : null;
  if (!name) return null;
  // A project macro of the same name is the user's own, and keeps the index card.
  const idx = index;
  if (idx?.macrosByName.get(name)?.some((m) => m.pkg === idx.project)) return null;
  return { from: line.from + a, to: line.from + a + name.length, html: docCardHtml(name, lookupDoc(cat, name)!, cat.label) };
}

/** Hover cards that need no engine: dbt built-ins inside Jinja, the warehouse's SQL functions outside it. */
export function dbtBuiltinHover(): Extension {
  return [hoverTooltip(async (view, pos) => {
    const b = await builtinAt(view.state, pos) ?? await fnCard(view.state, pos);
    if (!b) return null;
    return { pos: b.from, end: b.to, above: true, create: () => { const dom = document.createElement('div'); dom.className = 'cm-dbt-hover'; dom.innerHTML = b.html; return { dom }; } };
  }, { hoverTime: 250 }), hoverTheme];
}

/** After a save: compile the saved text; a compile error that points into this file shows at its line. */
export async function compileOnSave(view: EditorView, path: string) {
  dbt.saved++;
  if (onFusion()) { for (const ms of [800, 2500, 6000]) setTimeout(() => void fusionDiagnostics(view, path), ms); return; }
  const text = view.state.doc.toString();
  void loadIndex();
  if (check(text, index).some((p) => p.severity === 'error')) return;
  try {
    const r = await fetch(DBT_API + 'compile', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path, text, mode: { warehouse: 'block' } }) });
    const j = await r.json();
    if (j.superseded || view.state.doc.toString() !== text) return;
    const probs = check(text, index);
    if (j.error && !j.blocked?.length) {
      const own = errorParts(String(j.error)).find((p) => p.path === toDbtPath(path) && p.line);
      const ln = view.state.doc.line(Math.min(own?.line ?? Number(/\bline (\d+)/.exec(String(j.error))?.[1] ?? 1), view.state.doc.lines));
      probs.push({ from: ln.from, to: ln.to, severity: 'error', message: String(j.error).split('\n').filter(Boolean).slice(0, 4).join(' ') });
    }
    show(view, path, probs);
  } catch { /* the compiled pane shows engine errors */ }
}
