import type { EditorState } from '@codemirror/state';
import type { OutlineNode, SymbolKind } from './code-outline';

// Outline builders for languages whose grammar has no declaration nodes, or no
// grammar at all. Without one of these, such a file used to take the keyword
// line regex in code-outline.ts, which turned data lines that happen to start
// with `type`, `const`, `class`... into the whole outline (a LookML view showed
// every `type: string` as a row, a dbt model showed nothing useful).
//
// Each builder works on the text, not the parse tree: the legacy stream modes
// that cover most of these languages produce a flat token tree, and the SQL
// grammar cannot parse the Jinja that every dbt model is full of. Each returns
// its result even when it is empty, so a file with no structure gets an empty
// panel rather than an invented row.

const MAX_NODES = 400;
const MAX_LABEL = 90;
const PREVIEW = 48;
const MAX_LINES = 20_000;

function clip(s: string): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > MAX_LABEL ? `${one.slice(0, MAX_LABEL - 1)}…` : one;
}

function row(state: EditorState, from: number, to: number, text: string, kind: SymbolKind, name: string): OutlineNode {
  return { level: 1, text: clip(text), line: state.doc.lineAt(from).number, from, to, kind, name, children: [] };
}

// Flat rows in document order, each with its full span, nested by containment:
// a row that starts before the open row ends is inside it.
function nest(flat: OutlineNode[]): OutlineNode[] {
  const roots: OutlineNode[] = [];
  const stack: OutlineNode[] = [];
  flat.sort((a, b) => a.from - b.from || b.to - a.to);
  for (const n of flat.slice(0, MAX_NODES)) {
    while (stack.length && n.from >= stack[stack.length - 1].to) stack.pop();
    n.level = stack.length + 1;
    (stack.length ? stack[stack.length - 1].children : roots).push(n);
    stack.push(n);
  }
  return roots;
}

function lines(state: EditorState) {
  return Math.min(state.doc.lines, MAX_LINES);
}

// --- SQL and dbt ----------------------------------------------------------------
// Rows: dbt Jinja definition blocks ({% macro %}, {% test %}, {% snapshot %},
// {% materialization %}, {% docs %}), CTE names, and `create ... table/view`
// names. A plain `select` with none of those has an empty outline.

// Comments and string literals blanked to spaces, offsets and newlines kept, so
// a keyword or a paren inside either cannot start or end anything. Double
// quotes and backticks are identifiers in SQL and stay.
function maskSql(src: string): string {
  const out = src.split('');
  const blank = (a: number, b: number) => {
    for (let i = a; i < b; i++) if (out[i] !== '\n') out[i] = ' ';
  };
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '-' && d === '-') {
      const e = src.indexOf('\n', i);
      const end = e < 0 ? src.length : e;
      blank(i, end); i = end;
    } else if ((c === '/' && d === '*') || (c === '{' && d === '#')) {
      const close = c === '/' ? '*/' : '#}';
      const e = src.indexOf(close, i + 2);
      const end = e < 0 ? src.length : e + 2;
      blank(i, end); i = end;
    } else if (c === "'") {
      let j = i + 1;
      while (j < src.length && !(src[j] === "'" && src[j + 1] !== "'")) j += src[j] === "'" ? 2 : 1;
      blank(i + 1, j); i = j + 1;
    } else i++;
  }
  return out.join('');
}

// Offset just past the paren that closes the one at `open`, or the end.
function closeParen(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === '(') depth++;
    else if (s[i] === ')' && --depth === 0) return i + 1;
  }
  return s.length;
}

const SQL_NAME = String.raw`[A-Za-z_][\w$]*|"[^"\n]+"|\x60[^\x60\n]+\x60|\[[^\]\n]+\]`;
const SQL_WITH = /\bwith(\s+recursive)?\b/gi;
const SQL_CTE_HEAD = new RegExp(String.raw`\s*(${SQL_NAME})\s*(?:\([^()]*\)\s*)?as\s*(?:(?:not\s+)?materialized\s*)?\(`, 'iy');
const SQL_CTE_NEXT = /\s*,/y;
const SQL_CREATE = new RegExp(
  String.raw`\bcreate\s+(?:or\s+replace\s+)?(?:(?:temp|temporary|transient|volatile|global|local|materialized|secure|recursive|external|unlogged|unique|clustered|nonclustered|incremental)\s+)*(table|view|function|procedure|schema|index|macro|sequence|trigger|stage|stream|task)\s+(?:if\s+not\s+exists\s+)?((?:${SQL_NAME})(?:\s*\.\s*(?:${SQL_NAME}))*|\{\{[^}]*\}\})`,
  'gi',
);
const JINJA_DEFS = 'macro|test|snapshot|materialization|docs';
const SQL_JINJA = new RegExp(String.raw`\{%-?\s*(end)?(${JINJA_DEFS})\b([\s\S]*?)-?%\}`, 'gi');
const JINJA_KIND: Record<string, SymbolKind> = {
  macro: 'function', test: 'function', materialization: 'function', snapshot: 'class', docs: 'module', block: 'module',
};
const CREATE_KIND: Record<string, SymbolKind> = {
  table: 'class', view: 'class', stage: 'class', stream: 'class', sequence: 'variable', index: 'variable',
  schema: 'module', function: 'function', procedure: 'function', macro: 'function', trigger: 'function', task: 'function',
};

const unquote = (s: string) => s.replace(/^["`[](.*)["`\]]$/, '$1');

// Jinja definition blocks. `{% macro x() %}` opens, `{% endmacro %}` closes;
// an unclosed block runs to the end of the file. Shared with the Jinja
// language, which adds `{% block %}`.
function jinjaBlocks(state: EditorState, masked: string, re: RegExp): OutlineNode[] {
  const flat: OutlineNode[] = [];
  const open: { tag: string; node: OutlineNode }[] = [];
  re.lastIndex = 0;
  for (let m; (m = re.exec(masked)) && flat.length < MAX_NODES; ) {
    const tag = m[2].toLowerCase();
    if (m[1]) {
      const at = open.map((o) => o.tag).lastIndexOf(tag);
      if (at >= 0) {
        open[at].node.to = m.index + m[0].length;
        open.splice(at);
      }
      continue;
    }
    // Arguments come from the source, not the mask: a default like `'x'` is
    // blanked in the mask but belongs in the label.
    const raw = state.doc.sliceString(m.index, m.index + m[0].length);
    const body = raw.replace(/^\{%-?\s*\w+/, '').replace(/-?%\}$/, '').trim();
    const name = /^[A-Za-z_][\w.]*/.exec(body)?.[0] ?? '';
    if (!name) continue;
    const node = row(state, m.index, state.doc.length, `${tag} ${body}`, JINJA_KIND[tag] ?? 'module', name);
    flat.push(node);
    open.push({ tag, node });
  }
  return flat;
}

export function sqlOutline(state: EditorState): OutlineNode[] {
  const src = state.doc.toString();
  const masked = maskSql(src);
  const flat = jinjaBlocks(state, masked, SQL_JINJA);

  // A CTE list is `with a as (...), b as (...)`: after `with`, read a head,
  // jump its body, and keep going while a comma follows. Anchoring each name
  // to the close of the previous body is what keeps `, x as (` elsewhere (a
  // window list, a select list) from reading as a CTE.
  SQL_WITH.lastIndex = 0;
  for (let m; (m = SQL_WITH.exec(masked)) && flat.length < MAX_NODES; ) {
    let at = m.index + m[0].length;
    for (;;) {
      SQL_CTE_HEAD.lastIndex = at;
      const h = SQL_CTE_HEAD.exec(masked);
      if (!h) break;
      const nameAt = h.index + h[0].indexOf(h[1]);
      const end = closeParen(masked, SQL_CTE_HEAD.lastIndex - 1);
      const name = unquote(h[1]);
      flat.push(row(state, nameAt, end, name, 'class', name));
      SQL_CTE_NEXT.lastIndex = end;
      if (!SQL_CTE_NEXT.exec(masked)) break;
      at = SQL_CTE_NEXT.lastIndex;
    }
  }

  SQL_CREATE.lastIndex = 0;
  for (let m; (m = SQL_CREATE.exec(masked)) && flat.length < MAX_NODES; ) {
    const what = m[1].toLowerCase();
    const name = m[2].replace(/\s+/g, '');
    const semi = masked.indexOf(';', m.index);
    const end = semi < 0 ? masked.length : semi + 1;
    flat.push(row(state, m.index, end, `${what} ${name}`, CREATE_KIND[what] ?? 'class', unquote(name.split('.').pop() ?? name)));
  }
  return nest(flat);
}

// Jinja templates on their own (.jinja, .j2): macros and blocks.
const JINJA_TPL = /\{%-?\s*(end)?(macro|block)\b([\s\S]*?)-?%\}/gi;
export function jinjaOutline(state: EditorState): OutlineNode[] {
  const src = state.doc.toString().replace(/\{#[\s\S]*?#\}/g, (c) => c.replace(/[^\n]/g, ' '));
  return nest(jinjaBlocks(state, src, JINJA_TPL));
}

// --- TOML -------------------------------------------------------------------------
// Tables and keys, nested by dotted path, the way the JSON and YAML outlines
// show key structure. Leaf keys carry a short value preview.

function splitDotted(path: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q = '';
  for (const c of path) {
    if (q) { if (c === q) q = ''; else cur += c; continue; }
    if (c === '"' || c === "'") { q = c; continue; }
    if (c === '.') { out.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  out.push(cur.trim());
  return out.filter(Boolean);
}

// Brackets still open after this value text, strings skipped.
function bracketDelta(s: string): number {
  let d = 0;
  let q = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === '\\' && q === '"') i++; else if (c === q) q = ''; continue; }
    if (c === '#') break;
    if (c === '"' || c === "'") q = c;
    else if (c === '[' || c === '{') d++;
    else if (c === ']' || c === '}') d--;
  }
  return d;
}

const TOML_HEADER = /^\[(\[)?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/;
const TOML_KEY = /^((?:"[^"]*"|'[^']*'|[A-Za-z0-9_-]+)(?:\s*\.\s*(?:"[^"]*"|'[^']*'|[A-Za-z0-9_-]+))*)\s*=\s*(.*)$/;

export function tomlOutline(state: EditorState): OutlineNode[] {
  const roots: OutlineNode[] = [];
  const parent = new Map<OutlineNode, OutlineNode | null>();
  // Table path -> its node; for an array of tables, the latest entry.
  const tables = new Map<string, OutlineNode>();
  let current: OutlineNode | null = null;
  let count = 0;
  let multi = '';
  let depth = 0;

  const attach = (node: OutlineNode, to: OutlineNode | null) => {
    node.level = to ? to.level + 1 : 1;
    (to ? to.children : roots).push(node);
    parent.set(node, to);
    // Every ancestor's span grows to cover what was added under it.
    for (let p = to; p; p = parent.get(p) ?? null) if (p.to < node.to) p.to = node.to;
  };

  for (let i = 1, n = lines(state); i <= n && count < MAX_NODES; i++) {
    const line = state.doc.line(i);
    const t = line.text.trim();
    if (multi) {
      if (t.includes(multi)) multi = '';
      continue;
    }
    if (depth > 0) { depth += bracketDelta(t); continue; }
    if (!t || t.startsWith('#')) continue;

    const h = TOML_HEADER.exec(t);
    if (h) {
      const path = splitDotted(h[2]);
      let up: OutlineNode | null = null;
      let rest = path;
      for (let k = path.length - 1; k > 0; k--) {
        const hit = tables.get(path.slice(0, k).join('.'));
        if (hit) { up = hit; rest = path.slice(k); break; }
      }
      const name = rest.join('.');
      const node = row(state, line.from, line.to, name, h[1] ? 'enum' : 'module', name);
      attach(node, up);
      tables.set(path.join('.'), node);
      current = node;
      count++;
      continue;
    }

    const k = TOML_KEY.exec(t);
    if (!k) continue;
    const name = splitDotted(k[1]).join('.');
    const value = k[2].replace(/\s+#.*$/, '').trim();
    for (const delim of ['"""', "'''"]) {
      if (value.startsWith(delim) && !value.slice(3).includes(delim)) multi = delim;
    }
    depth = multi ? 0 : Math.max(0, bracketDelta(value));
    const container = value.startsWith('[') || value.startsWith('{');
    const preview = container || multi ? '' : value;
    const text = preview ? `${name}: ${preview.length > PREVIEW ? `${preview.slice(0, PREVIEW)}…` : preview}` : name;
    const kind: SymbolKind = value.startsWith('[') ? 'enum' : value.startsWith('{') ? 'module' : 'variable';
    attach(row(state, line.from, line.to, text, kind, name), current);
    count++;
  }
  return roots;
}

// --- INI, .properties, .env ---------------------------------------------------
// Sections and keys. Keys only, no value preview: the same grammar serves
// `.env` files, and an outline is the one place a secret would otherwise be
// repeated on screen in a list built for skimming.

const INI_SECTION = /^\[\s*([^\]]+?)\s*\]/;
const INI_KEY = /^(?:export\s+)?((?:\\.|[^\s=:\\])+)\s*(?:[=:]|\s)/;

export function iniOutline(state: EditorState): OutlineNode[] {
  const roots: OutlineNode[] = [];
  let section: OutlineNode | null = null;
  let count = 0;
  let cont = false;
  for (let i = 1, n = lines(state); i <= n && count < MAX_NODES; i++) {
    const line = state.doc.line(i);
    const t = line.text.trim();
    const wasCont = cont;
    // A trailing backslash continues the value onto the next line.
    cont = /(^|[^\\])(\\\\)*\\$/.test(t);
    if (wasCont || !t || /^[#;!]/.test(t)) continue;
    const s = INI_SECTION.exec(t);
    if (s) {
      section = row(state, line.from, line.to, s[1], 'module', s[1]);
      roots.push(section);
      count++;
      continue;
    }
    const k = INI_KEY.exec(`${t} `);
    if (!k) continue;
    const node = row(state, line.from, line.to, k[1], 'variable', k[1]);
    if (section) {
      node.level = 2;
      section.children.push(node);
      section.to = line.to;
    } else roots.push(node);
    count++;
  }
  return roots;
}

// --- Dockerfile -------------------------------------------------------------------
// One row per build stage: `FROM image AS name` reads as `name (image)`.

const DOCKER_FROM = /^\s*FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i;

export function isDockerfile(name: string): boolean {
  return /(^|\.)(dockerfile|containerfile)$|^(dockerfile|containerfile)(\.|$)/i.test(name);
}

export function dockerfileOutline(state: EditorState): OutlineNode[] {
  const out: OutlineNode[] = [];
  let cont = false;
  for (let i = 1, n = lines(state); i <= n && out.length < MAX_NODES; i++) {
    const line = state.doc.line(i);
    const wasCont = cont;
    cont = /\\\s*$/.test(line.text);
    if (wasCont) continue;
    const m = DOCKER_FROM.exec(line.text);
    if (!m) continue;
    if (out.length) out[out.length - 1].to = line.from - 1;
    out.push(row(state, line.from, state.doc.length, m[2] ? `${m[2]} (${m[1]})` : m[1], 'module', m[2] ?? m[1]));
  }
  return out;
}

// --- shell ------------------------------------------------------------------------
// Functions: `name() {`, `function name {`, `function name() {`. A function
// ends at the first later line opening with `}` at its own indentation or less.

const SH_FN = /^(\s*)(?:function\s+([\w.:@+-]+)\s*(?:\(\s*\))?|([\w.:@+-]+)\s*\(\s*\))\s*(?:[{(]|$|#)/;

export function shellOutline(state: EditorState): OutlineNode[] {
  const flat: OutlineNode[] = [];
  const total = lines(state);
  for (let i = 1; i <= total && flat.length < MAX_NODES; i++) {
    const line = state.doc.line(i);
    const m = SH_FN.exec(line.text);
    if (!m) continue;
    const indent = m[1].length;
    const name = m[2] ?? m[3];
    let to = state.doc.length;
    // A one-line body closes on its own line.
    if (/\}\s*(;|#.*)?$/.test(line.text) && line.text.includes('{')) to = line.to;
    else {
      for (let j = i + 1; j <= total; j++) {
        const l = state.doc.line(j);
        const body = l.text.trimStart();
        if (/^[})]/.test(body) && l.text.length - body.length <= indent) { to = l.to; break; }
      }
    }
    flat.push(row(state, line.from, to, name, 'function', name));
  }
  return nest(flat);
}

// --- Makefile ---------------------------------------------------------------------
// Targets. Recipe lines start with a tab; variable assignments (`=`, `:=`,
// `::=`, `?=`, `+=`) and special targets such as `.PHONY` are not rows.

const MAKE_TARGET = /^([^\t#\s:=][^:=#]*?)\s*::?(?![:=])/;

export function isMakefile(name: string): boolean {
  return /^(GNUmakefile|makefile|Makefile)$|\.mk$|\.make$/.test(name);
}

export function makefileOutline(state: EditorState): OutlineNode[] {
  const out: OutlineNode[] = [];
  let define = false;
  for (let i = 1, n = lines(state); i <= n && out.length < MAX_NODES; i++) {
    const line = state.doc.line(i);
    const t = line.text;
    if (/^\s*define\b/.test(t)) define = true;
    if (define) { if (/^\s*endef\b/.test(t)) define = false; continue; }
    const m = MAKE_TARGET.exec(t);
    if (!m) continue;
    const name = m[1].trim();
    if (/^\.[A-Z_]+$/.test(name) || /^(ifeq|ifneq|ifdef|ifndef|else|endif|include|-include|export|override)\b/.test(name)) continue;
    if (out.length) out[out.length - 1].to = line.from - 1;
    out.push(row(state, line.from, state.doc.length, name, 'function', name));
  }
  return out;
}

// --- LookML -----------------------------------------------------------------------
// `view: orders {`, `dimension: id {`, `explore: x {` blocks, nested by their
// braces. Free-form values run to `;;` and can hold braces of their own
// (`${TABLE}.id`), so lines inside an unterminated value are skipped.

const LKML_BLOCK = /^\s*([a-z_]+)\s*:\s*([\w.+-]*)\s*\{\s*(#.*)?$/;
const LKML_KIND: Record<string, SymbolKind> = {
  view: 'class', explore: 'class', model: 'module', dashboard: 'module', join: 'module', extends: 'module',
  dimension: 'variable', dimension_group: 'variable', measure: 'variable', filter: 'variable', parameter: 'variable',
  derived_table: 'module', datagroup: 'module', test: 'function', access_grant: 'module', aggregate_table: 'module',
};

export function lookmlOutline(state: EditorState): OutlineNode[] {
  const roots: OutlineNode[] = [];
  const stack: OutlineNode[] = [];
  let inValue = false;
  let count = 0;
  for (let i = 1, n = lines(state); i <= n; i++) {
    const line = state.doc.line(i);
    const t = line.text.replace(/(^|\s)#.*$/, '').trim();
    if (inValue) { if (t.includes(';;')) inValue = false; continue; }
    if (!t) continue;
    const b = LKML_BLOCK.exec(t);
    if (b) {
      const label = b[2] ? `${b[1]}: ${b[2]}` : b[1];
      const node = row(state, line.from, state.doc.length, label, LKML_KIND[b[1]] ?? 'module', b[2] || b[1]);
      node.level = stack.length + 1;
      if (count < MAX_NODES) (stack.length ? stack[stack.length - 1].children : roots).push(node);
      stack.push(node);
      count++;
      continue;
    }
    if (/^\}/.test(t)) {
      const done = stack.pop();
      if (done) done.to = line.to;
      continue;
    }
    // `sql: ... ;;` on one line closes itself; one without `;;` runs on.
    if (/^[a-z_]+\s*:/.test(t) && !t.includes(';;') && !/[{[]\s*$/.test(t) && /^[a-z_]*(sql|html|expression|label_from_parameter|sql_[a-z_]+)\s*:/.test(t)) inValue = true;
  }
  return roots;
}
