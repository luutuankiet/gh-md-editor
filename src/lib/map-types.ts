export type Pin = { parent: string; dx: number; dy: number };

export type MapSettings = {
  hold: number;
  center: number;
  repel: number;
  link: number;
  linkDistance: number;
  nodeSize: number;
  linkThickness: number;
  labelZoom: number;
  showPrinciples: boolean;
  showGuesses: boolean;
  onlyMatches: boolean;
  practiceColours: boolean;
};

export type MapOverrides = {
  version: 1;
  remove: { from: string; to: string; kind?: string }[];
  main: Record<string, string>;
};

export type MapState = {
  version: 1;
  pins: Record<string, Pin>;
  settings: Partial<MapSettings>;
  overrides: MapOverrides;
};

export type MapFilter = {
  only: string | null;
  hiddenKinds: string[];
  hiddenIds: string[];
  status: 'all' | 'open' | 'done';
};

export type MapLight =
  | { kind: 'none' }
  | { kind: 'lineage'; id: string }
  | { kind: 'route'; roadmap: string }
  | { kind: 'matches'; ids: string[]; current: string | null }
  | { kind: 'focus'; ids: string[]; next: string | null };   // the active session's exercises, and the one to do next
