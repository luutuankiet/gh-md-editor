// CTEs of a SQL statement, for "Preview CTE": finds the top-level WITH list and builds a query that
// runs every CTE up to the chosen one, then selects from it. Comments, quoted text and Jinja tags are
// skipped, and only parentheses at depth 0 delimit CTEs, so nested WITHs and subqueries stay inside
// their CTE. Works on compiled SQL and on a dbt model's source (where `{{ config(...) }}` may precede
// the WITH).

/** `at` is the offset of the CTE's name, `end` the offset just past its closing parenthesis. */
export type Cte = { name: string; at: number; end: number };

const JINJA_CLOSE: Record<string, string> = { '{': '}}', '%': '%}', '#': '#}' };

/** Masks comments, string/identifier literals and Jinja tags with spaces so offsets stay aligned. */
function mask(sql: string): string {
  let out = '', i = 0;
  while (i < sql.length) {
    const c = sql[i], d = sql[i + 1];
    let j = i;
    if (c === '{' && d in JINJA_CLOSE) { j = sql.indexOf(JINJA_CLOSE[d], i + 2); j = j < 0 ? sql.length : j + 2; }
    else if (c === '-' && d === '-' || c === '#') { j = sql.indexOf('\n', i); if (j < 0) j = sql.length; }
    else if (c === '/' && d === '*') { j = sql.indexOf('*/', i + 2); j = j < 0 ? sql.length : j + 2; }
    else if (c === "'" || c === '"' || c === '`') {
      j = i + 1;
      while (j < sql.length && sql[j] !== c) j += sql[j] === '\\' ? 2 : 1;
      j = Math.min(j + 1, sql.length);
    } else { out += c; i++; continue; }
    out += sql.slice(i, j).replace(/[^\n]/g, ' ');
    i = j;
  }
  return out;
}

/** The top-level CTEs in order, each with the offset just past its closing parenthesis. */
export function findCtes(sql: string): { withAt: number; ctes: Cte[] } | null {
  const m = mask(sql);
  const head = /^\s*with\s+(recursive\s+)?/i.exec(m.replace(/^[\s(]*/, (s) => ' '.repeat(s.length)));
  if (!head) return null;
  const withAt = m.search(/\bwith\b/i);
  let i = head[0].length;
  const ctes: Cte[] = [];
  const re = /\s*([\w.]+|\s+)\s*(\([^()]*\)\s*)?as\s*(not\s+)?(materialized\s+)?\(/iy;
  for (;;) {
    re.lastIndex = i;
    const r = re.exec(m);
    if (!r) break;
    const name = sql.slice(r.index, r.index + r[0].length).match(/^\s*([`"]?)([^`"\s(]+)\1/)?.[2] || r[1];
    let depth = 1, j = re.lastIndex;
    while (j < m.length && depth) { if (m[j] === '(') depth++; else if (m[j] === ')') depth--; j++; }
    if (depth) break;
    ctes.push({ name, at: r.index + (/^\s*/.exec(r[0])?.[0].length ?? 0), end: j });
    const comma = /^\s*,/.exec(m.slice(j));
    if (!comma) break;
    i = j + comma[0].length;
  }
  return ctes.length ? { withAt, ctes } : null;
}

/** A query that runs the CTEs up to and including `name` and selects from it. `keepHead` keeps the
 *  text before the WITH (a model's `{{ config() }}` and `{% set %}` tags), for a query built from a
 *  dbt model's source that the server compiles in the model's context. */
export function cteQuery(sql: string, name: string, keepHead = false): string | null {
  const f = findCtes(sql);
  const c = f?.ctes.find((x) => x.name === name);
  if (!f || !c) return null;
  return sql.slice(keepHead ? 0 : f.withAt, c.end) + '\nselect * from ' + name;
}
