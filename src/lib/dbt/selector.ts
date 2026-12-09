// Lineage selector text. The engine evaluates it (dbt-core's NodeSelector, Fusion's listNodes), so this
// file only splits what the user typed into dbt's --select and --exclude, accepting a pasted command line
// such as `dbt ls -s tag:daily,config.materialized:table --exclude +stg_x`.
export type GNode = { id: string; type: string; name: string; path: string; mat?: string; src?: string; label?: string; tags?: string[] };
export type Graph = { nodes: GNode[]; edges: [string, string, number][]; gen?: number };

export function splitSelector(text: string): { select: string; exclude: string } {
  const sel: string[] = [], exc: string[] = [];
  let into: string[] | null = sel;
  const toks = text.trim().split(/\s+/).filter(Boolean);
  if (toks[0] === 'dbt') toks.splice(0, /^[a-z]+$/.test(toks[1] || '') ? 2 : 1);
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (/^(-s|--select|-m|--models?)$/.test(t)) into = sel;
    else if (t === '--exclude') into = exc;
    else if (t === '--selector' && toks[i + 1]) sel.push('selector:' + toks[++i]);
    else if (t.startsWith('-')) into = null; // any other flag and its values are not selection
    else into?.push(t);
  }
  return { select: sel.join(' '), exclude: exc.join(' ') };
}
