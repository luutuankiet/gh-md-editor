// LookML hover without any I/O: find the parameter or value names in a file,
// the block each one sits in, and the dictionary entry for it. server.mjs is
// the process around this.
//
// Both scanners return the same list, sorted by position:
//   {from, to, path, param}         a parameter name
//   {from, to, path, param, value}  an allowed value written after it
// `path` holds the keywords of the enclosing blocks, outermost first. Names
// the user chose, comments, strings and code bodies are never in the list.
// Offsets are UTF-16, the unit LSP positions count in.

// --- .lkml ---------------------------------------------------------------------

// Values that run to `;;`.
const CODE_KEY = /^(sql|expression|html|js)(_\w+)?$/;
const KEY = /([A-Za-z_]\w*)\s*:(?!:)/y;
// A field, list entry or value: `orders.created_date`, `many_to_one`, `1_day`.
const WORD = /[\w][\w.-]*\*?/y;
const KEY_COLON = /\s*:(?!:)/y;
const OPENS_NAMED_BLOCK = /\s*\+?[\w.-]+\s*\{/y;
const OPENS_BLOCK = /\s*\{/y;

// Blocks that cannot sit inside the ones listed. Meeting one there means a
// closing brace is still missing above, so the open blocks are dropped and the
// rest of the file keeps its scopes while the user types.
const FIELDS = ['dimension', 'dimension_group', 'measure', 'filter', 'parameter'];
const FIELD_LEVEL = new Set([...FIELDS, 'set']);
const TOP_LEVEL = new Set(['view', 'explore']);

// A line that can only be LookML, met before the `;;` that would end a code
// value: that `;;` belongs to another parameter and this value is half-typed.
const LOOKML_LINE = /^[ \t]*(?:(?:sql|expression|html)(?:_\w+)?[ \t]*:(?!:)|(?:view|explore|join|dimension|dimension_group|measure|filter|parameter|set|derived_table)[ \t]*:[ \t]*\+?\w*[ \t]*\{)/m;

function lineEnd(text, at) {
  const end = text.indexOf('\n', at);
  return end < 0 ? text.length : end;
}

// Offset after a code value that starts at `at`.
function codeEnd(text, at) {
  const firstLine = lineEnd(text, at);
  const close = text.indexOf(';;', at);
  if (close < 0) return firstLine;
  if (close > firstLine && LOOKML_LINE.test(text.slice(firstLine + 1, close))) return firstLine;
  return close + 2;
}

// Offset after the string that opens at `at`. Strings may span lines, but a
// closing quote right after `key:` or `[` is the start of the next string, so
// this one was never closed and ends with its line.
function stringEnd(text, at) {
  const firstLine = lineEnd(text, at);
  let i = at + 1;
  while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
  if (i >= text.length) return firstLine;
  if (i > firstLine) {
    const before = text.slice(text.lastIndexOf('\n', i) + 1, i);
    if (/^\s*\w+\s*:\s*\[?\s*$/.test(before)) return firstLine;
  }
  return i + 1;
}

function matchAt(re, text, at) {
  re.lastIndex = at;
  return re.exec(text);
}

export function scanLkml(text) {
  const hits = [];
  // Open `{` and `[`: {open, param, named}. `param` is the keyword before it.
  let stack = [];
  // The parameter whose value comes next.
  let pending = null;
  let path = [];

  const setStack = (next) => {
    stack = next;
    path = stack.filter((f) => f.open === '{' && f.param).map((f) => f.param);
  };
  const dropUnclosed = (key) => {
    if (TOP_LEVEL.has(key)) return setStack([]);
    if (!FIELD_LEVEL.has(key)) return undefined;
    const field = stack.findIndex((f) => f.named && FIELDS.includes(f.param));
    if (field >= 0) setStack(stack.slice(0, field));
    return undefined;
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const top = stack[stack.length - 1];
    if (ch === '#') {
      i = lineEnd(text, i);
    } else if (ch === '"') {
      i = stringEnd(text, i);
      pending = null;
    } else if (ch === '$' && text[i + 1] === '{') {
      const close = text.indexOf('}', i);
      i = close < 0 || close > lineEnd(text, i) ? lineEnd(text, i) : close + 1;
    } else if (ch === '{' || ch === '[') {
      // `aggregates: [{ ... }]`: a block in a list belongs to the list's keyword.
      const param = pending?.param ?? (top?.open === '[' ? top.param : null);
      setStack([...stack, { open: ch, param, named: !!pending?.named }]);
      pending = null;
      i++;
    } else if (ch === '}') {
      const open = stack.findLastIndex((f) => f.open === '{');
      if (open >= 0) setStack(stack.slice(0, open));
      pending = null;
      i++;
    } else if (ch === ']') {
      if (top?.open === '[') setStack(stack.slice(0, -1));
      pending = null;
      i++;
    } else if (!/\w/.test(ch)) {
      i++;
    } else {
      // In a list `name:` is a field the user filters or sorts by. Two
      // parameters never start inside one, so `key: [a, b` left open ends at
      // the next line that opens a block or a code value.
      let inList = top?.open === '[';
      const key = matchAt(KEY, text, i);
      if (key && inList) {
        const name = key[1];
        const after = i + key[0].length;
        if (CODE_KEY.test(name) || matchAt(OPENS_NAMED_BLOCK, text, after) || matchAt(OPENS_BLOCK, text, after)) {
          while (stack[stack.length - 1]?.open === '[') stack.pop();
          setStack(stack);
          inList = false;
        }
      }
      if (key && !inList) {
        const param = key[1];
        const after = i + key[0].length;
        const named = !!matchAt(OPENS_NAMED_BLOCK, text, after);
        if (named) dropUnclosed(param);
        hits.push({ from: i, to: i + param.length, path, param });
        pending = { param, named };
        i = after;
        if (CODE_KEY.test(param)) {
          i = codeEnd(text, after);
          pending = null;
        }
        continue;
      }
      const word = matchAt(WORD, text, i)[0];
      const end = i + word.length;
      const param = pending?.param ?? (inList ? top.param : null);
      const ownName = pending?.named || (inList && matchAt(KEY_COLON, text, end));
      if (param && !ownName) hits.push({ from: i, to: end, path, param, value: word });
      // `dimension: id {` keeps the keyword for the brace.
      if (!pending?.named) pending = null;
      i = end;
    }
  }
  return hits;
}

// --- .dashboard.lookml (YAML) ----------------------------------------------------

const YAML_KEY = /^(\s*)((?:-\s+)*)([A-Za-z_]\w*)\s*:(?=\s|$)/;
const YAML_ITEM = /^(\s*)(-\s+)([\w.-]+)\s*(?:#.*)?$/;
const YAML_WORD = /^([\w.-]+)\s*(?:#.*)?$/;
const YAML_FLOW_LIST = /^\[([^\]{}"']*)/;

function yamlValues(text, from, push) {
  const word = YAML_WORD.exec(text);
  if (word) return push(from, word[1]);
  const list = YAML_FLOW_LIST.exec(text);
  if (!list) return undefined;
  for (const m of list[1].matchAll(/[\w.-]+/g)) push(from + 1 + m.index, m[0]);
  return undefined;
}

export function scanDashboard(text) {
  const hits = [];
  // Open mappings, outermost first: {col, path, key, type}. `key` is the last
  // key read in it and owns whatever is nested next. Hits keep a reference to
  // their mapping, because `type` picks the element scope and may be written
  // after the key being hovered.
  const open = [];
  // Lines indented deeper than this continue the scalar above them.
  let scalarCol = -1;

  for (const m of text.matchAll(/[^\r\n]+/g)) {
    const line = m[0];
    const indent = line.search(/\S/);
    if (indent < 0 || line[indent] === '#') continue;
    if (scalarCol >= 0 && indent > scalarCol) continue;
    scalarCol = -1;

    const key = YAML_KEY.exec(line);
    const bare = key ? null : YAML_ITEM.exec(line);
    if (!key && !bare) continue;
    const dashes = key ? key[2] : bare[2];
    const col = indent + dashes.length;
    // A dash may share its column with the key that owns the list.
    while (open.length && open.at(-1).col > indent) open.pop();
    const outer = open.at(-1);

    if (bare) {
      if (outer) hits.push({ from: m.index + col, to: m.index + col + bare[3].length, path: outer.path, param: outer.key, value: bare[3], item: outer });
      continue;
    }

    const sameMapping = !dashes && outer?.col === col;
    const item = sameMapping ? outer : { col, path: outer ? [...outer.path, outer.key] : ['dashboard'], key: null, type: null };
    if (!sameMapping) open.push(item);
    const param = key[3];
    item.key = param;
    const { path } = item;
    const from = m.index + col;
    hits.push({ from, to: from + param.length, path, param, item });

    const rest = line.slice(key[0].length);
    const value = rest.trim();
    if (!value || value[0] === '#') continue;
    scalarCol = col;
    if (param === 'type') item.type = YAML_WORD.exec(value)?.[1] ?? null;
    const valueFrom = m.index + key[0].length + rest.search(/\S/);
    yamlValues(value, valueFrom, (at, word) => hits.push({ from: at, to: at + word.length, path, param, value: word, item }));
  }
  return hits;
}

// --- lookup ----------------------------------------------------------------------

// Which scanner a file needs. Old `.view.lookml` files are another YAML
// dialect the dictionary does not describe.
export function fileKind(name) {
  const base = name.toLowerCase();
  if (base.endsWith('.dashboard.lookml')) return 'dashboard';
  if (base.endsWith('.lookml')) return null;
  return base === 'manifest.lkml' ? 'manifest' : 'model';
}

export function scan(text, kind) {
  if (!kind) return [];
  return kind === 'dashboard' ? scanDashboard(text) : scanLkml(text);
}

export function hitAt(hits, offset) {
  let lo = 0;
  let hi = hits.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (hits[mid].from <= offset) lo = mid + 1;
    else hi = mid;
  }
  const hit = hits[lo - 1];
  return hit && offset <= hit.to ? hit : null;
}

function scopesFor(hit, kind) {
  if (kind === 'dashboard') {
    // No shorter suffixes: `filters` under an element maps the user's own
    // field names and must not reach the LookML block of the same name.
    const full = hit.path.join('/');
    const typed = full === 'dashboard/elements' && hit.item?.type ? [`${full}:${hit.item.type}`] : [];
    return [...typed, full, ...(hit.path.length <= 2 ? ['*'] : [])];
  }
  if (!hit.path.length) return [kind, '*'];
  return [...hit.path.map((_, i) => hit.path.slice(i).join('/')), '*'];
}

const own = (obj, key) => (obj && Object.hasOwn(obj, key) ? obj[key] : undefined);

export function entryFor(data, hit, kind) {
  for (const scope of scopesFor(hit, kind)) {
    const id = own(own(data.scopes, scope), hit.param);
    const entry = id === undefined ? undefined : own(data.entries, id);
    if (entry) return entry;
  }
  return null;
}

// --- Markdown ----------------------------------------------------------------------

function fenced(code, lang) {
  const longest = Math.max(2, ...[...code.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}${lang}\n${code.replace(/\s+$/, '')}\n${fence}`;
}

// Entries we wrote ourselves link to the docs without passing as a quote.
function credit(entry) {
  const link = entry.url && `[Open the docs page](${entry.url})`;
  const quoted = entry.origin !== 'written' && 'Looker docs, CC BY 4.0';
  return [link, quoted].filter(Boolean).join(' · ');
}

// The definition cut after its opening paragraph, so the card can show what a
// parameter accepts before the details. An opening that ends in a colon keeps the
// list or sample it introduces.
function splitDefinition(text) {
  const blocks = text.match(/(?:^|\n\n)(?:```[\s\S]*?\n```(?=\n\n|$)|[\s\S]+?(?=\n\n|$))/g) ?? [text];
  let end = 1;
  while (end < blocks.length && blocks[end - 1].trimEnd().endsWith(':')) end++;
  return [blocks.slice(0, end).join(''), blocks.slice(end).join('').trimStart()];
}

export function renderParameter(entry, kind) {
  const [opening, details] = splitDefinition(entry.definition);
  const title = entry.title && entry.title !== entry.name ? ` · ${entry.title}` : '';
  return [
    `**\`${entry.name}\`**${title}`,
    opening,
    entry.accepts && `**Accepts:** ${entry.accepts}`,
    entry.default && `**Default:** ${entry.default}`,
    entry.usage && fenced(entry.usage, kind === 'dashboard' ? 'yaml' : 'lookml'),
    details,
    credit(entry),
  ].filter(Boolean).join('\n\n');
}

export function renderValue(entry, value) {
  const meaning = entry.values[value] || `An allowed value of \`${entry.name}\`.`;
  return [`**\`${value}\`** · value of \`${entry.name}\``, meaning, credit(entry)].join('\n\n');
}

// {from, to, markdown} for the name at `offset`, or null.
export function hoverAt(data, hits, offset, kind) {
  const hit = hitAt(hits, offset);
  const entry = hit && entryFor(data, hit, kind);
  if (!entry) return null;
  if (hit.value === undefined) return { from: hit.from, to: hit.to, markdown: renderParameter(entry, kind) };
  if (own(entry.values, hit.value) === undefined) return null;
  return { from: hit.from, to: hit.to, markdown: renderValue(entry, hit.value) };
}
