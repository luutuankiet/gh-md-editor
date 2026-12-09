// CTEs of a compiled SQL statement, for "Preview CTE": finds the top-level WITH list and builds a query
// that runs every CTE up to the chosen one, then selects from it. Comments and quoted text are skipped,
// and only parentheses at depth 0 delimit CTEs, so nested WITHs and subqueries stay inside their CTE.

export type Cte = { name: string; end: number };

/** Masks comments and string/identifier literals with spaces so offsets stay aligned. */
function mask(sql: string): string {
  let out = '', i = 0;
  while (i < sql.length) {
    const c = sql[i], d = sql[i + 1];
    let j = i;
    if (c === '-' && d === '-' || c === '#') { j = sql.indexOf('\n', i); if (j < 0) j = sql.length; }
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
    ctes.push({ name, end: j });
    const comma = /^\s*,/.exec(m.slice(j));
    if (!comma) break;
    i = j + comma[0].length;
  }
  return ctes.length ? { withAt, ctes } : null;
}

/** A query that runs the CTEs up to and including `name` and selects from it. */
export function cteQuery(sql: string, name: string): string | null {
  const f = findCtes(sql);
  const c = f?.ctes.find((x) => x.name === name);
  if (!f || !c) return null;
  return sql.slice(f.withAt, c.end) + '\nselect * from ' + name;
}
