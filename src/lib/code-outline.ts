import { ensureSyntaxTree, language, syntaxTree } from '@codemirror/language';
import type { EditorState } from '@codemirror/state';
import type { SyntaxNode, Tree } from '@lezer/common';
import {
  dockerfileOutline, iniOutline, isDockerfile, isMakefile, jinjaOutline, lookmlOutline,
  makefileOutline, shellOutline, sqlOutline, tomlOutline,
} from './code-outline-text';

// Same shape as the markdown outline (src/lib/markdown.ts) so one renderer
// serves both: headings for .md tabs, declarations for code tabs.
// What a row actually is, so the panel can show the symbol icons VS Code does.
// Optional on purpose: markdown headings come from src/lib/markdown.ts without
// one and render as a heading-level chip instead.
export type SymbolKind =
  | 'function'
  | 'class'
  | 'interface'
  | 'enum'
  | 'variable'
  | 'module'
  | 'rule';

export interface OutlineNode {
  level: number;
  text: string;
  line: number;
  // Document offsets spanning the whole declaration, not just its header —
  // what a double-click in the panel selects. Every builder already knows
  // these bounds; carrying them costs nothing and saves a re-parse.
  from: number;
  to: number;
  kind?: SymbolKind;
  // Just the declared identifier — no keywords, modifiers or parameter list.
  // `text` keeps the full labelled line because the outline panel reads better
  // with the signature visible; a breadcrumb or a symbol search wants the bare
  // name, and re-deriving it from `text` by regex would be guesswork the
  // grammar already answered.
  name?: string;
  children: OutlineNode[];
}

// An allowlist, not a suffix heuristic. The obvious heuristic (anything ending
// in Declaration/Definition) drowns the panel: the TypeScript grammar names
// every bound identifier a `VariableDefinition`, so imports and interface
// fields each became a row. These are the node types that actually correspond
// to something a reader would call a symbol, across the grammars CodeMirror
// ships.
const KIND_BY_NODE: Record<string, SymbolKind> = {
  // JavaScript / TypeScript
  FunctionDeclaration: 'function', MethodDeclaration: 'function', MethodDefinition: 'function',
  ClassDeclaration: 'class',
  InterfaceDeclaration: 'interface', TypeAliasDeclaration: 'interface',
  EnumDeclaration: 'enum',
  NamespaceDeclaration: 'module', ModuleDeclaration: 'module',
  VariableDeclaration: 'variable', PropertyDeclaration: 'variable',
  // Python
  FunctionDefinition: 'function', ClassDefinition: 'class', DecoratedStatement: 'module',
  // Go
  FunctionDecl: 'function', MethodDecl: 'function',
  TypeDeclaration: 'interface', TypeSpec: 'interface',
  VarDeclaration: 'variable', ConstDeclaration: 'variable',
  // Rust
  FunctionItem: 'function',
  StructItem: 'class', TraitItem: 'interface', ImplItem: 'class', ModItem: 'module',
  EnumItem: 'enum',
  ConstItem: 'variable', StaticItem: 'variable', TypeItem: 'interface', MacroItem: 'function',
  // C / C++ / Java / C#
  StructSpecifier: 'class', ClassSpecifier: 'class', EnumSpecifier: 'enum',
  FieldDeclaration: 'variable', ConstructorDeclaration: 'function',
  // CSS
  RuleSet: 'rule', KeyframesStatement: 'rule',
};

const DECL = new Set(Object.keys(KIND_BY_NODE));

// Keyword -> kind for the grammar-less fallback path.
const KIND_BY_KEYWORD: Record<string, SymbolKind> = {
  function: 'function', def: 'function', fn: 'function', func: 'function',
  sub: 'function', proc: 'function',
  class: 'class', struct: 'class', impl: 'class',
  interface: 'interface', type: 'interface', trait: 'interface',
  enum: 'enum',
  module: 'module', namespace: 'module',
  const: 'variable', let: 'variable', var: 'variable',
};

// `const load = async () => {}` is a VariableDeclaration to the grammar but a
// function to a reader. Promote it, the way VS Code's outline does.
//
// The arrow must be preceded by an actual parameter list, anchored to the
// assignment. A bare /=>/ also matches a regex literal that happens to contain
// one — which is how this very constant first mislabelled itself as a function.
const ARROW = /=\s*(async\s+)?(function\b|(\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>)/;

function refine(kind: SymbolKind | undefined, raw: string): SymbolKind | undefined {
  return kind === 'variable' && ARROW.test(raw) ? 'function' : kind;
}

// Files whose language CodeMirror has no grammar for (.svelte, .vue, shell,
// config dialects) still deserve an outline. Match the shapes that start a
// declaration in almost every C-family or scripting language and nest by
// indentation — crude, but far better than an empty panel.
const FALLBACK =
  /^(export\s+)?(default\s+)?(public\s+|private\s+|protected\s+|static\s+)*(async\s+)?(function|class|interface|type|enum|struct|impl|trait|module|namespace|def|fn|func|const|let|var|sub|proc)\b/;

const MAX_NODES = 400;
const MAX_LABEL = 90;
const MAX_FALLBACK_LINES = 5000;
// `syntaxTree` only returns what the incremental parser has covered so far,
// which on a freshly-mounted editor is roughly the viewport. Walking that gives
// an outline truncated at whatever happened to be on screen, and nothing forces
// a re-walk once the background parse catches up. Ask for the whole document
// with a budget instead; if the parser cannot finish in time, fall back to the
// partial tree rather than blocking the frame.
const PARSE_BUDGET_MS = 150;
// Past this size, paying the full-parse budget on every keystroke is what
// makes typing stutter — a multi-megabyte file cannot finish inside the budget
// anyway, so take whatever the incremental parser already has and move on.
const FULL_PARSE_MAX_BYTES = 400_000;
// How much of a JSON leaf value to show beside its key.
const JSON_PREVIEW = 48;

// Cutting at the first `{` or `=` turns `export async function load(x) {` into
// a clean label, but destructured bindings (`let { a, b } = ...`) cut down to a
// bare keyword — useless as a row. Detect that and keep the whole line instead.
const KEYWORD_ONLY =
  /^((export|default|async|public|private|protected|static)\s+)*(const|let|var|function|class|type|interface|enum|struct|def|fn|func)?$/;

function trim(s: string): string {
  const raw = s.trim().replace(/\s+/g, ' ');
  const cut = raw.replace(/\s*[{=].*$/, '').trim();
  const one = KEYWORD_ONLY.test(cut) ? raw : cut;
  return one.length > MAX_LABEL ? `${one.slice(0, MAX_LABEL - 1)}…` : one;
}

// One line of source, cut at the first body/assignment delimiter: enough to
// identify `export async function foo` without dragging in the whole signature.
function labelFor(state: EditorState, from: number, to: number): string {
  const line = state.doc.lineAt(from);
  const raw = state.doc.sliceString(from, Math.min(to, line.to));
  return trim(raw) || trim(line.text);
}

// Which child of a declaration holds its identifier. The grammars disagree on
// the spelling — VariableDefinition (JS/TS), VariableName (Python),
// BoundIdentifier (Rust), FieldIdentifier/TypeIdentifier (C family),
// DefinitionName (Go) — but all of them end in one of three suffixes. Matching
// the suffix covers grammars nobody has tested here yet; enumerating each
// grammar's vocabulary would silently return nothing for the next one added.
const NAME_NODE = /(?:Definition|Identifier|Name)$/;
// The suffix rule is deliberately loose, so verify what it caught actually
// looks like an identifier: a `PropertyName` can be a quoted string, a
// computed key, or a whole destructuring pattern.
const NAME_OK = /^[A-Za-z_$@#][\w$@#.-]{0,63}$/;
const NAME_FANOUT = 8;

// First identifier-ish child of a declaration, searched two levels deep:
// direct children cover most grammars, the extra level covers wrappers like
// Python's DecoratedStatement and Go's TypeDeclaration -> TypeSpec.
function nameFor(state: EditorState, node: SyntaxNode, depth = 2): string | undefined {
  let child = node.firstChild;
  for (let i = 0; child && i < NAME_FANOUT; i++, child = child.nextSibling) {
    if (!NAME_NODE.test(child.name)) continue;
    const raw = state.doc.sliceString(child.from, Math.min(child.to, child.from + 80));
    if (NAME_OK.test(raw)) return raw;
  }
  if (depth <= 1) return undefined;
  child = node.firstChild;
  for (let i = 0; child && i < NAME_FANOUT; i++, child = child.nextSibling) {
    const nested = nameFor(state, child, depth - 1);
    if (nested) return nested;
  }
  return undefined;
}

// FALLBACK's shapes again, this time capturing the identifier after the
// keyword: `export async function load(x)` -> `load`, `const rows = []` ->
// `rows`. Same source of truth problem as always — kept adjacent to FALLBACK
// so the two stay in step.
const FALLBACK_NAME =
  /^(?:export\s+)?(?:default\s+)?(?:(?:public|private|protected|static)\s+)*(?:async\s+)?(?:function|class|interface|type|enum|struct|impl|trait|module|namespace|def|fn|func|const|let|var|sub|proc)\s*\*?\s+([A-Za-z_$][\w$]*)/;

// Indentation-nested scan, used when there is no parse tree to walk.
function fallbackOutline(state: EditorState): OutlineNode[] {
  const roots: OutlineNode[] = [];
  const stack: { indent: number; node: OutlineNode }[] = [];
  const total = Math.min(state.doc.lines, MAX_FALLBACK_LINES);
  let count = 0;
  // End of the last line that carried content. Blocks close here rather than at
  // the dedented line that revealed the close, so a declaration does not absorb
  // the blank run that follows it.
  let lastEnd = 0;
  for (let i = 1; i <= total; i++) {
    const line = state.doc.line(i);
    const body = line.text.trimStart();
    // Blank lines carry no indentation signal. Reading one as column zero would
    // close every open declaration at the first empty line inside a function.
    if (!body) continue;
    const indent = line.text.length - body.length;
    // No parse tree here, so a declaration's block is the run of deeper-indented
    // lines that follows it, and this line stepping back out is what ends it.
    // Spans matter beyond double-click-to-select: the breadcrumb asks which
    // declaration encloses a position, which a header-only span never answers.
    while (stack.length && indent <= stack[stack.length - 1].indent) {
      stack.pop()!.node.to = lastEnd;
    }
    lastEnd = line.to;
    if (count >= MAX_NODES) continue;
    // The keyword must be followed by a name. `type: currency` or `const = 1`
    // is a data line in whatever dialect landed here, not a declaration.
    if (!FALLBACK.test(body) || !FALLBACK_NAME.test(body)) continue;
    const text = trim(body);
    if (!text) continue;
    const keyword = body.match(/[a-z]+/)?.[0] ?? '';
    const kind = refine(KIND_BY_KEYWORD[keyword], body);
    const name = body.match(FALLBACK_NAME)?.[1];
    const node: OutlineNode = {
      level: stack.length + 1,
      text,
      line: i,
      from: line.from,
      to: line.to,
      kind,
      name,
      children: [],
    };
    (stack.length ? stack[stack.length - 1].node.children : roots).push(node);
    stack.push({ indent, node });
    count += 1;
  }
  // Whatever is still open runs to the end of the scanned region.
  while (stack.length) stack.pop()!.node.to = lastEnd;
  return roots;
}

// JSON has no declarations to find, so its outline is its key structure —
// which is exactly what scanning an unfamiliar schema wants. The grammar
// already ships with @codemirror/lang-json; no language server involved.
function jsonOutline(state: EditorState, tree: Tree): OutlineNode[] {
  const roots: OutlineNode[] = [];
  const stack: { to: number; node: OutlineNode }[] = [];
  let count = 0;
  tree.iterate({
    enter: (n) => {
      if (count >= MAX_NODES) return false;
      if (n.name !== 'Property') return;
      const key = n.node.firstChild;
      const value = n.node.lastChild;
      if (!key) return;
      const name = state.doc.sliceString(key.from, key.to).replace(/^"|"$/g, '');
      if (!name) return;
      const vt = value?.name ?? '';
      // Objects and arrays are containers; anything else is a leaf, and
      // showing the value inline is what makes the panel read as a schema.
      const kind: SymbolKind = vt === 'Object' ? 'module' : vt === 'Array' ? 'enum' : 'variable';
      let text = name;
      if (value && kind === 'variable') {
        const raw = state.doc
          .sliceString(value.from, Math.min(value.to, value.from + JSON_PREVIEW))
          .replace(/\s+/g, ' ');
        text = `${name}: ${raw}${value.to - value.from > JSON_PREVIEW ? '…' : ''}`;
      }
      if (text.length > MAX_LABEL) text = `${text.slice(0, MAX_LABEL - 1)}…`;
      while (stack.length && n.from >= stack[stack.length - 1].to) stack.pop();
      const node: OutlineNode = {
        level: stack.length + 1,
        text,
        line: state.doc.lineAt(n.from).number,
        from: n.from,
        to: n.to,
        kind,
        name,
        children: [],
      };
      (stack.length ? stack[stack.length - 1].node.children : roots).push(node);
      stack.push({ to: n.to, node });
      count += 1;
      return;
    },
  });
  return roots;
}

// YAML, like JSON, has no declarations: none of its node types are in
// KIND_BY_NODE, so without this the walk below found nothing and dropped to
// fallbackOutline — whose keyword regex then picked up whatever YAML line
// happened to start with `type`, `class`, `const`... A dbt schema file showed a
// single stray `type: currency` row as its whole outline. Its key structure is
// the outline instead, built from @lezer/yaml's tree.
//
// A sequence item that is a mapping is labelled by its identifying key, the
// way dbt, Compose and Kubernetes files name their entries (`- name: orders`),
// so `models` opens onto model names rather than onto rows of `0`, `1`, `2`.
// Scalar sequence items (`- unique`) are not rows, matching the JSON outline.
const YAML_ID_KEYS = ['name', 'id', 'key', 'title'];
const YAML_MAP = new Set(['BlockMapping', 'FlowMapping']);
const YAML_SEQ = new Set(['BlockSequence', 'FlowSequence']);

function yamlUnwrap(n: SyntaxNode | null): SyntaxNode | null {
  // `&anchor value` and `!!tag value` wrap the value; the value is last.
  while (n && (n.name === 'Anchored' || n.name === 'Tagged')) n = n.lastChild;
  return n;
}

function yamlScalar(state: EditorState, n: SyntaxNode | null): string {
  if (!n) return '';
  return state.doc
    .sliceString(n.from, Math.min(n.to, n.from + JSON_PREVIEW + 1))
    .replace(/\s+/g, ' ')
    .replace(/^(["'])(.*)\1$/, '$2');
}

function yamlOutline(state: EditorState, tree: Tree): OutlineNode[] {
  let count = 0;
  const clip = (s: string) => (s.length > MAX_LABEL ? `${s.slice(0, MAX_LABEL - 1)}…` : s);
  const pairValue = (pair: SyntaxNode) => {
    const key = pair.getChild('Key');
    let v = pair.lastChild;
    if (v && (v === key || v.name === ':')) v = null;
    return { key, value: yamlUnwrap(v) };
  };
  const make = (from: number, to: number, level: number, text: string, kind: SymbolKind, name: string): OutlineNode => ({
    level, text: clip(text), line: state.doc.lineAt(from).number, from, to, kind, name, children: [],
  });

  // Rows for whatever a value holds: a mapping's pairs, a sequence's mapping
  // items. Anything else is a leaf and has no rows of its own.
  function walk(value: SyntaxNode | null, level: number, skip?: SyntaxNode): OutlineNode[] {
    const out: OutlineNode[] = [];
    if (!value) return out;
    if (YAML_MAP.has(value.name)) {
      for (let p = value.firstChild; p; p = p.nextSibling) {
        if (p.name !== 'Pair' || (skip && p.from === skip.from)) continue;
        if (count >= MAX_NODES) break;
        const { key, value: v } = pairValue(p);
        const name = yamlScalar(state, key);
        if (!name) continue;
        count += 1;
        const container = !!v && (YAML_MAP.has(v.name) || YAML_SEQ.has(v.name));
        const kind: SymbolKind = !container ? 'variable' : YAML_SEQ.has(v!.name) ? 'enum' : 'module';
        const preview = v && !container ? yamlScalar(state, v) : '';
        const text = preview ? `${name}: ${preview.length > JSON_PREVIEW ? `${preview.slice(0, JSON_PREVIEW)}…` : preview}` : name;
        const node = make(p.from, p.to, level, text, kind, name);
        node.children = container ? walk(v, level + 1) : [];
        out.push(node);
      }
    } else if (YAML_SEQ.has(value.name)) {
      for (let it = value.firstChild; it; it = it.nextSibling) {
        if (it.name !== 'Item') continue;
        if (count >= MAX_NODES) break;
        const inner = yamlUnwrap(it.lastChild);
        if (!inner || !YAML_MAP.has(inner.name)) continue;
        const pairs = inner.getChildren('Pair');
        const idPair = YAML_ID_KEYS.map((k) => pairs.find((p) => yamlScalar(state, p.getChild('Key')) === k))
          .find((p) => p && pairValue(p).value && !YAML_MAP.has(pairValue(p).value!.name) && !YAML_SEQ.has(pairValue(p).value!.name));
        // `- relationships: {...}` names itself through its one key; an extra
        // row above it would only repeat that key.
        if (!idPair && pairs.length === 1) {
          out.push(...walk(inner, level));
          continue;
        }
        // Start at the dash so a double-click selects the whole entry.
        const from = it.prevSibling?.name === '-' ? it.prevSibling.from : it.from;
        if (!pairs.length) continue;
        const label = yamlScalar(state, idPair ? pairValue(idPair).value : pairs[0].getChild('Key'));
        if (!label) continue;
        count += 1;
        const node = make(from, it.to, level, label, 'module', label);
        node.children = walk(inner, level + 1, idPair);
        out.push(node);
      }
    }
    return out;
  }

  const roots: OutlineNode[] = [];
  for (let doc = tree.topNode.firstChild; doc; doc = doc.nextSibling) {
    if (doc.name !== 'Document') continue;
    for (let c = doc.firstChild; c; c = c.nextSibling) roots.push(...walk(yamlUnwrap(c), 1));
  }
  return roots;
}

// Walk the parse tree in document order, keeping a stack of still-open
// declarations: a node entered before the top of the stack ends is nested
// inside it. Cheap (no re-parse) because CodeMirror already holds the tree.
// Builders keyed by the active language's name (`Language.name`), for grammars
// with no declaration nodes. Every SQL dialect reports `sql`; the INI,
// .properties and .env modes all report `properties`.
const TEXT_BUILDERS: Record<string, (state: EditorState) => OutlineNode[]> = {
  sql: sqlOutline,
  jinja: jinjaOutline,
  toml: tomlOutline,
  properties: iniOutline,
  shell: shellOutline,
  lookml: lookmlOutline,
};

// `filename` picks a builder where the language cannot: the Dockerfile mode
// has no name, and Makefiles have no grammar at all.
export function outlineFromState(state: EditorState, filename = ''): OutlineNode[] {
  const base = filename.slice(Math.max(filename.lastIndexOf('/'), filename.lastIndexOf('\\')) + 1);
  if (base && isMakefile(base)) return makefileOutline(state);
  if (base && isDockerfile(base)) return dockerfileOutline(state);
  const text = TEXT_BUILDERS[state.facet(language)?.name ?? ''];
  if (text) return text(state);
  const tree =
    state.doc.length <= FULL_PARSE_MAX_BYTES
      ? (ensureSyntaxTree(state, state.doc.length, PARSE_BUDGET_MS) ?? syntaxTree(state))
      : syntaxTree(state);
  if (!tree || tree.length === 0) return fallbackOutline(state);
  if (tree.type.name === 'JsonText') return jsonOutline(state, tree);
  // Returned even when empty: a YAML file of bare scalars has no outline, and
  // fallbackOutline would only invent one from keyword-shaped lines.
  if (tree.type.name === 'Stream' && tree.topNode.getChild('Document')) return yamlOutline(state, tree);
  const roots: OutlineNode[] = [];
  const stack: { to: number; node: OutlineNode }[] = [];
  let count = 0;
  tree.iterate({
    enter: (n) => {
      if (count >= MAX_NODES) return false;
      if (!DECL.has(n.name)) return;
      const text = labelFor(state, n.from, n.to);
      if (!text) return;
      const kind = refine(KIND_BY_NODE[n.name], state.doc.lineAt(n.from).text);
      while (stack.length && n.from >= stack[stack.length - 1].to) stack.pop();
      const node: OutlineNode = {
        level: stack.length + 1,
        text,
        line: state.doc.lineAt(n.from).number,
        from: n.from,
        to: n.to,
        kind,
        name: nameFor(state, n.node),
        children: [],
      };
      (stack.length ? stack[stack.length - 1].node.children : roots).push(node);
      stack.push({ to: n.to, node });
      count += 1;
      return;
    },
  });
  return roots.length ? roots : fallbackOutline(state);
}
