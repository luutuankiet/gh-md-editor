// A subset of dbt's node selection, evaluated in the browser over the already type-filtered lineage.
// Terms are space-separated (union). Each term: [@][N]+ body +[N], where body is a model name (with *
// wildcards), source:src.table, a file path, or a folder path ending in "/".
export type GNode = { id: string; type: string; name: string; path: string; mat?: string; src?: string; label?: string; tags?: string[] };
export type Graph = { nodes: GNode[]; edges: [string, string, number][] };

function walk(start: string[], adj: Map<string, string[]>, depth: number, out: Set<string>) {
  let frontier = start;
  for (let d = 0; d < depth && frontier.length; d++) {
    const next: string[] = [];
    for (const id of frontier) for (const n of adj.get(id) || []) if (!out.has(n)) { out.add(n); next.push(n); }
    frontier = next;
  }
}

function matches(n: GNode, body: string): boolean {
  if (body.startsWith('source:')) { const [s, t] = body.slice(7).split('.'); return n.type === 'source' && n.src === s && (!t || t === '*' || n.name === t); }
  if (body.includes('/')) return body.endsWith('/') ? n.path.startsWith(body) : n.path === body || n.path.endsWith('/' + body);
  if (body.includes('*')) return new RegExp('^' + body.split('*').map((s) => s.replace(/[.?+^$()[\]{}|\\]/g, '\\$&')).join('.*') + '$').test(n.name);
  return n.name === body;
}

export function select(g: Graph, selector: string): Set<string> {
  const up = new Map<string, string[]>(), down = new Map<string, string[]>();
  for (const [a, b] of g.edges) { (up.get(b) || up.set(b, []).get(b)!).push(a); (down.get(a) || down.set(a, []).get(a)!).push(b); }
  const out = new Set<string>();
  for (const term of selector.trim().split(/\s+/).filter(Boolean)) {
    const m = /^(@)?(?:(\d*)\+)?(.+?)(?:\+(\d*))?$/.exec(term);
    if (!m) continue;
    const [, at, pre, body, post] = m;
    const hit = g.nodes.filter((n) => matches(n, body)).map((n) => n.id);
    hit.forEach((id) => out.add(id));
    const depth = (s: string | undefined) => (s === undefined ? 0 : s === '' ? Infinity : Number(s));
    const ups = term.match(/^@?\d*\+/) ? depth(pre ?? '') : 0;
    const downs = /\+\d*$/.test(term) && post !== undefined ? depth(post) : 0;
    walk(hit, up, ups, out);
    const kids = new Set<string>(); walk(hit, down, at ? Infinity : downs, kids);
    kids.forEach((id) => out.add(id));
    if (at) { const anc = new Set<string>(); walk([...kids], up, Infinity, anc); anc.forEach((id) => out.add(id)); }
  }
  return out;
}
