// Resource-type icons for dbt nodes: original line drawings (16x16, stroke = currentColor), a short tag
// and a tint per type. Used by the lineage canvas; reusable anywhere an icon for a dbt type is needed.
// `tile` is the pastel fill of the type tile on lineage cards (same hex as the official dbt extension, both themes).
export type DbtIcon = { abbr: string; color: string; tile: string; svg: string };
const s = (d: string) => '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + d + '</svg>';
export const DBT_ICONS: Record<string, DbtIcon> = {
  model: { abbr: 'MDL', color: '#4f9fe0', tile: '#d6edff', svg: s('<path d="M8 1.8 13.5 4.8v6.4L8 14.2 2.5 11.2V4.8z"/><path d="M2.5 4.8 8 7.8l5.5-3M8 7.8v6.4"/>') },
  source: { abbr: 'SRC', color: '#3fb27f', tile: '#9affed', svg: s('<ellipse cx="8" cy="3.8" rx="5" ry="1.8"/><path d="M3 3.8v8.4c0 1 2.2 1.8 5 1.8s5-.8 5-1.8V3.8M3 8c0 1 2.2 1.8 5 1.8S13 9 13 8"/>') },
  seed: { abbr: 'SED', color: '#8bc34a', tile: '#bdfead', svg: s('<path d="M8 14V7.5M8 9C8 5.5 5.5 3.5 2.5 3.5 2.5 6.8 5 9 8 9zM8 7.5c0-2.6 2-4.3 5.5-4.3 0 2.8-2.2 4.3-5.5 4.3z"/>') },
  snapshot: { abbr: 'SNP', color: '#b07ce8', tile: '#fdb1ee', svg: s('<rect x="1.8" y="4.2" width="12.4" height="9" rx="1.5"/><path d="M5.5 4.2 6.6 2.4h2.8l1.1 1.8"/><circle cx="8" cy="8.7" r="2.4"/>') },
  test: { abbr: 'TST', color: '#d4b13f', tile: '#acffc1', svg: s('<path d="M6 1.8h4M6.6 1.8v4.4L3 12.6c-.5.9.1 1.6 1 1.6h8c.9 0 1.5-.7 1-1.6L9.4 6.2V1.8M4.6 9.8h6.8"/>') },
  unit_test: { abbr: 'UNT', color: '#d4b13f', tile: '#acffc1', svg: s('<circle cx="8" cy="8" r="6"/><path d="m5.3 8.2 1.9 1.9 3.6-3.9"/>') },
  exposure: { abbr: 'EXP', color: '#f07a6a', tile: '#ffbca5', svg: s('<path d="M2.2 11.5a5.8 5.8 0 1 1 11.6 0"/><path d="m8 11.5 3-3.6M8 11.5h.01"/>') },
  metric: { abbr: 'MET', color: '#e88a3c', tile: '#ffe8a1', svg: s('<path d="M2.5 13.5h11M4.5 11V8M8 11V4M11.5 11V6.5"/>') },
  semantic_model: { abbr: 'SEM', color: '#e05fa0', tile: '#ffb5c3', svg: s('<path d="M8 2 14 5 8 8 2 5z"/><path d="m2 8 6 3 6-3M2 11l6 3 6-3"/>') },
  saved_query: { abbr: 'SVQ', color: '#e05fa0', tile: '#fae6cb', svg: s('<path d="M3.5 2h7l2 2v10h-9z"/><path d="M5.8 7h4.4M5.8 9.5h4.4M5.8 12h2.4"/>') },
  macro: { abbr: 'MAC', color: '#5fb8c8', tile: '#febaba', svg: s('<path d="M5.5 2.5C4 2.5 4 3.5 4 5s-.6 2.3-1.6 3c1 .7 1.6 1.5 1.6 3s0 2.5 1.5 2.5M10.5 2.5c1.5 0 1.5 1 1.5 2.5s.6 2.3 1.6 3c-1 .7-1.6 1.5-1.6 3s0 2.5-1.5 2.5"/>') },
  analysis: { abbr: 'ANA', color: '#7b8fd8', tile: '#dac0ff', svg: s('<circle cx="7" cy="7" r="4.2"/><path d="m10.1 10.1 3.6 3.6"/>') },
  operation: { abbr: 'OPS', color: '#9aa0a6', tile: '#ebe9e9', svg: s('<circle cx="8" cy="8" r="2.2"/><path d="M8 1.8v2M8 12.2v2M1.8 8h2M12.2 8h2M3.6 3.6l1.4 1.4M11 11l1.4 1.4M3.6 12.4 5 11M11 5l1.4-1.4"/>') },
};
export const dbtIcon = (type: string): DbtIcon => DBT_ICONS[type] || DBT_ICONS.operation;

// Materialization pill on lineage cards: short label and dark-theme fill / border.
const MATS: Record<string, [string, string, string]> = {
  view: ['VIEW', '#4300ca', '#9075ff'],
  table: ['TABLE', '#105a20', '#31a753'],
  incremental: ['INC', '#8a1b00', '#f45200'],
  ephemeral: ['EPH', '#773501', '#d47500'],
  materialized_view: ['MAT VIEW', '#004895', '#1894f8'],
};
export const matPill = (m: string): { label: string; bg: string; border: string } => {
  const v = MATS[m.toLowerCase().replace(/ /g, '_')];
  return v ? { label: v[0], bg: v[1], border: v[2] } : { label: m.toUpperCase(), bg: '#4e4a49', border: '#968f8e' };
};
