// Lineage canvas preferences, per workspace in localStorage: shown resource types, the last selector,
// and dragged node positions per selector (the 50 most recent selectors are kept).
const key = (ws: string) => 'gmd:dbt-lineage:' + ws;
export const DEFAULT_TYPES = ['model', 'seed', 'source'];
export type Prefs = { types: string[]; selector: string; pos: Record<string, Record<string, [number, number]>>; order: string[]; showMat?: boolean; showTags?: boolean };

export function loadPrefs(ws: string): Prefs {
  try { const p = JSON.parse(localStorage.getItem(key(ws)) || '{}'); return { types: p.types || DEFAULT_TYPES, selector: p.selector || '', pos: p.pos || {}, order: p.order || [], showMat: !!p.showMat, showTags: !!p.showTags }; }
  catch { return { types: DEFAULT_TYPES, selector: '', pos: {}, order: [] }; }
}

export function savePrefs(ws: string, p: Prefs) {
  p.order = p.order.filter((k) => p.pos[k]);
  while (p.order.length > 50) delete p.pos[p.order.shift()!];
  try { localStorage.setItem(key(ws), JSON.stringify(p)); } catch {}
}

export function touchPos(p: Prefs, sel: string) {
  p.order = [...p.order.filter((k) => k !== sel), sel];
  return (p.pos[sel] ||= {});
}
