// Lineage canvas preferences, per workspace in localStorage: shown resource types, the selector
// (either a template that follows the active model, or a pinned selector), the clicked node whose
// lineage is highlighted (hl; shown whenever that node is drawn, so it survives model switches), and dragged node
// positions per selector (the 50 most recent selectors are kept).
const key = (ws: string) => 'gmd:dbt-lineage:' + ws;
export const DEFAULT_TYPES = ['model', 'seed', 'source'];
// The selector follows the active model through tpl, where MODEL stands for the model name, so the
// levels the user set (2+{model}+3) carry over to the next model opened. A selector typed without
// the active model's name in it (tag:daily) is pinned: selector holds it and model switches leave it.
export const MODEL = '{model}';
export const DEFAULT_TPL = '1+' + MODEL + '+1';
export type Prefs = { types: string[]; selector: string; tpl: string; pinned: boolean; pos: Record<string, Record<string, [number, number]>>; order: string[]; showMat?: boolean; showTags?: boolean; hl?: string };

export function loadPrefs(ws: string): Prefs {
  // Prefs saved before tpl existed held a typed selector that never followed the model: start following.
  try {
    const p = JSON.parse(localStorage.getItem(key(ws)) || '{}');
    return { types: p.types || DEFAULT_TYPES, selector: p.selector || '', tpl: p.tpl || DEFAULT_TPL, pinned: !!p.tpl && !!p.pinned, pos: p.pos || {}, order: p.order || [], showMat: !!p.showMat, showTags: !!p.showTags, hl: p.hl || '' }; }
  catch { return { types: DEFAULT_TYPES, selector: '', tpl: DEFAULT_TPL, pinned: false, pos: {}, order: [] }; }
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

// The model name as a whole selector word: not inside a longer name, and not a path, method value or
// source name (path:models/x.sql, tag:x, source:s.x stay as typed).
const wordRe = (name: string) => new RegExp('(^|[^\\w:/.])' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\w./])', 'g');

/** The selector as a follow template, or null when the model name is not in it (a pinned selector). */
export function toTemplate(sel: string, name: string): string | null {
  if (!name || !wordRe(name).test(sel)) return null;
  return sel.replace(wordRe(name), (_m, p: string) => p + MODEL);
}

export const fromTemplate = (tpl: string, name: string) => tpl.split(MODEL).join(name);
