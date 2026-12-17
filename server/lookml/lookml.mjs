// LookML hover and completion without any I/O: find the parameter or value names in a file,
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

// With `cursor` ({at}, the start of the word being typed) the scan also fills
// in where that is: cursor.block, cursor.path, and cursor.value for the
// parameter whose value belongs there. cursor.block stays unset in comments,
// strings and code. Hits carry `block`, the offset of the brace around them.
export function scanLkml(text, cursor = { at: -1 }) {
  const hits = [];
  // Open `{` and `[`: {open, param, named}. `param` is the keyword before it.
  let stack = [];
  // The parameter whose value comes next.
  let pending = null;
  let path = [];
  let block = -1;
  let reached = cursor.at < 0;

  const setStack = (next) => {
    stack = next;
    path = stack.filter((f) => f.open === '{' && f.param).map((f) => f.param);
    block = stack.findLast((f) => f.open === '{')?.at ?? -1;
  };
  const dropUnclosed = (key) => {
    if (TOP_LEVEL.has(key)) return setStack([]);
    if (!FIELD_LEVEL.has(key)) return undefined;
    const field = stack.findIndex((f) => f.named && FIELDS.includes(f.param));
    if (field >= 0) setStack(stack.slice(0, field));
    return undefined;
  };

  const reachCursor = () => {
    reached = true;
    const before = text.slice(0, cursor.at).trimEnd();
    const newLine = text.slice(before.length, cursor.at).includes('\n');
    const top = stack[stack.length - 1];
    // `key:` or `key: [a, b` left unfinished on a line above.
    const inList = top?.open === '[' && !(newLine && !/[[,]$/.test(before));
    const value = inList ? top.param : newLine ? null : pending?.param;
    Object.assign(cursor, { block, path, value: value ?? null, nothing: (inList && !value) || (!newLine && !!pending?.named) });
  };

  let i = 0;
  while (i < text.length) {
    if (!reached && i >= cursor.at) {
      if (i === cursor.at) reachCursor();
      reached = true;
    }
    const ch = text[i];
    const top = stack[stack.length - 1];
    if (ch === '#') {
      i = lineEnd(text, i);
      if (cursor.at <= i) reached = true;
    } else if (ch === '"') {
      i = stringEnd(text, i);
      if (cursor.at < i || (cursor.at === i && text[i - 1] !== '"')) reached = true;
      pending = null;
    } else if (ch === '$' && text[i + 1] === '{') {
      const close = text.indexOf('}', i);
      i = close < 0 || close > lineEnd(text, i) ? lineEnd(text, i) : close + 1;
    } else if (ch === '{' || ch === '[') {
      // `aggregates: [{ ... }]`: a block in a list belongs to the list's keyword.
      const param = pending?.param ?? (top?.open === '[' ? top.param : null);
      setStack([...stack, { open: ch, at: i, param, named: !!pending?.named }]);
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
        hits.push({ from: i, to: i + param.length, path, param, block });
        pending = { param, named };
        i = after;
        if (CODE_KEY.test(param)) {
          i = codeEnd(text, after);
          if (cursor.at < i || (cursor.at === i && text[i - 1] !== ';')) reached ||= cursor.at >= after;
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
  if (!reached) reachCursor();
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

// --- completion --------------------------------------------------------------------

// Parameters a block may hold more than once. Blocks with a name of their own
// (`dimension: id {`) repeat too, see valueForm.
const REPEATS = new Set(['access_filter', 'action', 'aggregate_table', 'allowed_value', 'assert', 'bind_filters', 'filters', 'form_param',
  'include', 'link', 'local_dependency', 'option', 'override_constant', 'param', 'remote_dependency', 'sql_step', 'user_attribute_param', 'when']);
const RETIRED = /^[^\n]*?(?:\bremoved in Looker \d|is a deprecated parameter)/i;
const CURSOR = 'lookml_cursor_here';

// Forms the docs show elsewhere, for entries whose own sample or wording misleads.
const FORMS = new Map(Object.entries({
  named: ['explore_source', 'override_constant', 'view'],
  string: ['distribution', 'increment_key', 'interval_trigger', 'label', 'max_cache_age', 'sri_hash', 'timezone'],
  list: ['cluster_keys', 'custom_timeframes', 'indexes', 'partition_keys', 'scoped_user_attributes', 'sortkeys'],
}).flatMap(([form, names]) => names.map((name) => [name, form])));

// What follows `name:`, read from the docs sample, else from the wording of
// what it accepts: code, named, block, list, string or plain.
function valueForm(scopes, entry) {
  const { name } = entry;
  if (CODE_KEY.test(name)) return 'code';
  if (FORMS.has(name)) return FORMS.get(name);
  const sample = new RegExp(`(?:^|[\\s{])${name}:[ \\t]*(.*)`).exec(entry.usage ?? '')?.[1];
  if (sample) {
    if (/^\{/.test(sample)) return 'block';
    if (/^\+?[\w.-]+\s*\{/.test(sample)) return 'named';
    if (/^\[/.test(sample)) return 'list';
    if (/^"/.test(sample)) return 'string';
    return 'plain';
  }
  if (Object.hasOwn(scopes, name)) return 'block';
  if (/^(?:A )?(?:square|list)/i.test(entry.accepts ?? '')) return 'list';
  return /^A string/i.test(entry.accepts ?? '') ? 'string' : 'plain';
}

// Snippet text. `$1` and `$2` are the places Tab goes to, and a tab character
// becomes the editor's own indentation.
const SNIPPETS = {
  code: ' $1 ;;',
  named: ' ${1:name} {\n\t$2\n\\}',
  block: ' {\n\t$1\n\\}',
  list: ' [$1]',
  string: ' "$1"',
  plain: ' ',
};

const plainText = (text) => text.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/`/g, '');

function shortAccepts(entry) {
  const text = plainText(entry.accepts ?? '').split('\n')[0].trim();
  return text.length > 60 ? `${text.slice(0, 57).trimEnd()}...` : text;
}

function parameterItems(data, scope, kind, used, hasColon) {
  const items = [];
  for (const [name, id] of Object.entries(own(data.scopes, scope) ?? {})) {
    const entry = own(data.entries, id);
    if (!entry || RETIRED.test(entry.definition)) continue;
    const form = kind === 'dashboard' ? null : valueForm(data.scopes, entry);
    if (used.has(name) && form !== 'named' && !REPEATS.has(name)) continue;
    const nested = kind === 'dashboard' && own(data.scopes, `${scope.split(':')[0]}/${name}`);
    const after = hasColon ? '' : form ? `:${SNIPPETS[form]}` : nested ? ':' : ': ';
    items.push({
      label: name, kind: 10, detail: shortAccepts(entry), newText: name + after,
      insertTextFormat: after.includes('$') ? 2 : 1, data: { id, kind },
    });
  }
  return items;
}

function valueItems(data, hit, kind, lead) {
  const entry = entryFor(data, hit, kind);
  if (!entry) return [];
  const id = Object.keys(data.entries).find((key) => data.entries[key] === entry);
  const boolean = /^(?:A )?Boolean|^`?yes`? or `?no`?/i.test(entry.accepts ?? '');
  const names = Object.keys(entry.values ?? {});
  return (names.length || !boolean ? names : kind === 'dashboard' ? ['true', 'false'] : ['yes', 'no'])
    .map((value) => ({ label: value, kind: 12, newText: lead + value, insertTextFormat: 1, data: { id, kind, value } }));
}

function lkmlItems(data, text, from, to, kind) {
  const cursor = { at: from };
  const hits = scanLkml(text, cursor);
  if (cursor.block === undefined || cursor.nothing) return [];
  const { path, block, value } = cursor;
  if (value) return valueItems(data, { path, param: value }, kind, text[from - 1] === ':' ? ' ' : '');
  const scope = path.length ? path.map((_, i) => path.slice(i).join('/')).find((s) => own(data.scopes, s)) : kind;
  const used = new Set(hits.filter((h) => h.block === block && h.value === undefined && h.from !== from).map((h) => h.param));
  return parameterItems(data, scope, kind, used, /^\s*:/.test(text.slice(to, lineEnd(text, to))));
}

const YAML_NAME_HERE = /^\s*(?:-\s+)*$/;
const YAML_VALUE_HERE = /^(\s*(?:-\s+)*)(\w+)\s*:(?:\s*|\s+\[(?:[\w.-]+\s*,\s*)*)$/;

function dashboardItems(data, text, from, to) {
  const start = text.lastIndexOf('\n', from - 1) + 1;
  const before = text.slice(start, from);
  const end = lineEnd(text, from);
  const value = YAML_VALUE_HERE.exec(before);
  if (value) {
    const at = start + value[1].length;
    const hit = scanDashboard(text).find((h) => h.from === at && h.value === undefined);
    return hit ? valueItems(data, hit, 'dashboard', before.endsWith(':') ? ' ' : '') : [];
  }
  if (!YAML_NAME_HERE.test(before)) return [];
  // A key in place of the line being typed shows which mapping it belongs to.
  const hits = scanDashboard(`${text.slice(0, from)}${CURSOR}:${text.slice(end)}`);
  const here = hits.find((h) => h.param === CURSOR);
  if (!here) return [];
  const full = here.path.join('/');
  const typed = `${full}:${here.item.type}`;
  const used = new Set(hits.filter((h) => h.item === here.item && h.value === undefined).map((h) => h.param));
  return parameterItems(data, own(data.scopes, typed) ? typed : full, 'dashboard', used, /^\s*:/.test(text.slice(to, end)));
}

// {from, to, items} for the word at `offset`, or null. The items start with
// what is typed, and are LSP items but for `newText`, which replaces from..to.
export function completeAt(data, text, offset, kind) {
  if (!kind) return null;
  let from = offset;
  while (from > 0 && /[\w.-]/.test(text[from - 1])) from--;
  // `- name` without its space, or a dash of its own, is not part of a word.
  const typed = text.slice(from, offset).toLowerCase();
  let to = offset;
  if (typed) while (to < text.length && /\w/.test(text[to])) to++;
  const items = (kind === 'dashboard' ? dashboardItems(data, text, from, to) : lkmlItems(data, text, from, to, kind))
    .filter((item) => item.label.startsWith(typed));
  return items.length ? { from, to, items } : null;
}

// The card for one item, from the `data` it was sent with.
export function describeItem(data, { id, kind, value } = {}) {
  const entry = own(data.entries, id);
  if (!entry) return null;
  return value === undefined ? renderParameter(entry, kind) : renderValue(entry, value);
}
