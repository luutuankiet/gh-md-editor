// Data for the roadmaps view on the exercises home tab: today's plan, the
// roadmap list, one open roadmap with its learner view, and the node drawer.
// State lives here, not in the components, so switching tabs keeps it.

import type { Roadmap, RoadmapNode, CheckIn, ExerciseLink, ProgressMap } from './roadmap';
import type { LearnerView, LearnerNode, NodeState, Level } from './roadmap-fill';

export type RoadmapSummary = {
  id: string; title: string; source: string; version: number; updatedAt: string;
  nodes: number; progress: { done: number; learning: number; skip: number };
};
export type TodaySuggestion = { roadmap: string; id: string; why: string; difficulty: Level; open: ExerciseLink[]; /** One short sentence. */ reason?: string; /** Not part of the active focus session. */ outsideFocus?: boolean };
export type Today = { date: string; checkin: CheckIn | null; streak: number; suggested: TodaySuggestion[]; focus?: { id: string; title: string; passed: number; total: number } | null };
export type Load<T> = { data: T | null; loading: boolean; error: string | null };

const empty = <T>(): Load<T> => ({ data: null, loading: false, error: null });

export const rm = $state<{
  today: Load<Today>;
  list: Load<RoadmapSummary[]>;
  open: Load<{ roadmap: Roadmap; progress: ProgressMap; view: LearnerView }>;
  openId: string | null;
  nodeId: string | null;
  links: Load<ExerciseLink[]>;
}>({ today: empty(), list: empty(), open: empty(), openId: null, nodeId: null, links: empty() });

async function call<T>(url: string, init?: { method: string; body: unknown }): Promise<T> {
  const res = await fetch(url, init && { method: init.method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(init.body) });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
  return data as T;
}

// Runs one load into a slot; a newer load of the same slot wins over a slower older one.
const seqs = new Map<object, number>();
async function into<T>(slot: Load<T>, get: () => Promise<T>): Promise<void> {
  const mine = (seqs.get(slot) ?? 0) + 1;
  seqs.set(slot, mine);
  slot.loading = true;
  try {
    const data = await get();
    if (seqs.get(slot) === mine) Object.assign(slot, { data, error: null });
  } catch (e) {
    if (seqs.get(slot) === mine) slot.error = String((e as Error)?.message ?? e);
  } finally {
    if (seqs.get(slot) === mine) slot.loading = false;
  }
}

// Roadmap and node titles by roadmap id, so Today can show names, not raw ids.
export const names = $state<Record<string, { title: string; nodes: Record<string, string> }>>({});
function remember(r: Roadmap) {
  names[r.id] = { title: r.title, nodes: Object.fromEntries(r.nodes.map((n) => [n.id, n.title])) };
}
export const nodeName = (roadmap: string, id: string) => names[roadmap]?.nodes[id] ?? id.slice(id.lastIndexOf('.') + 1);
export const roadmapName = (roadmap: string) => names[roadmap]?.title ?? roadmap;

export const loadToday = () => into(rm.today, async () => {
  const t = await call<Today>('/api/today');
  const missing = [...new Set(t.suggested.map((s) => s.roadmap))].filter((id) => !names[id]);
  await Promise.all(missing.map((id) => call<{ roadmap: Roadmap }>(`/api/roadmaps/${encodeURIComponent(id)}`).then((r) => remember(r.roadmap), () => {})));
  return t;
});
export const loadList = () => into(rm.list, () => call<{ roadmaps: RoadmapSummary[] }>('/api/roadmaps').then((r) => r.roadmaps));

export function openRoadmap(id: string | null) {
  rm.openId = id;
  rm.nodeId = null;
  if (!id) return Promise.resolve();
  const q = encodeURIComponent(id);
  return into(rm.open, async () => {
    const [full, view] = await Promise.all([
      call<{ roadmap: Roadmap; progress: ProgressMap }>(`/api/roadmaps/${q}`),
      call<LearnerView>(`/api/learner?roadmap=${q}`),
    ]);
    remember(full.roadmap);
    return { roadmap: full.roadmap, progress: full.progress, view };
  });
}

// Reloads what is on screen after a grader run, without closing the open topic.
export async function refreshOpen(): Promise<void> {
  void loadToday();
  const id = rm.openId, node = rm.nodeId;
  if (!id) return;
  const q = encodeURIComponent(id);
  await into(rm.open, async () => {
    const [full, view] = await Promise.all([
      call<{ roadmap: Roadmap; progress: ProgressMap }>(`/api/roadmaps/${q}`),
      call<LearnerView>(`/api/learner?roadmap=${q}`),
    ]);
    remember(full.roadmap);
    return { roadmap: full.roadmap, progress: full.progress, view };
  });
  if (node && rm.nodeId === node) await openNode(node);
}

// The server's `why` as the words the map uses; "prereqs done" is always true here, so it is dropped.
export function whyWords(why: string): string[] {
  if (why.startsWith('review')) return ['Passed, due for review'];
  return [why.includes('in progress') ? 'In progress' : 'Not started', ...(why.includes('optional') ? ['Optional'] : [])];
}

export function openNode(id: string | null) {
  rm.nodeId = id;
  if (!id) return Promise.resolve();
  return into(rm.links, () => call<{ exercises: ExerciseLink[] }>(`/api/nodes/${encodeURIComponent(id)}/exercises`).then((r) => r.exercises));
}

export const saveCheckin = (date: string, c: Partial<CheckIn> & { energy: number }) =>
  call<{ checkin: CheckIn }>(`/api/checkins/${date}`, { method: 'PUT', body: c });

// "I already know this" writes progress done by hand, which the learner view shows as claimed.
// null clears the mark. `source` is only passed to put an earlier mark back as it was.
export const setProgress = (roadmap: string, node: string, state: 'done' | 'learning' | 'skip' | null, source = 'manual') =>
  call(`/api/roadmaps/${encodeURIComponent(roadmap)}/progress`, { method: 'POST', body: { node, state, source } });
export const fetchProgress = (roadmap: string) =>
  call<{ progress: Record<string, { state: 'done' | 'learning' | 'skip'; at?: string; source?: string }> }>(`/api/roadmaps/${encodeURIComponent(roadmap)}/progress`).then((r) => r.progress);

// ---------- display helpers

// What the map draws: the learner state plus the due and rusty flags, and
// locked for a new node whose prereqs are not met (it is not on the frontier).
export type Look = 'locked' | 'todo' | 'learning' | 'claimed' | 'done' | 'due' | 'rusty' | 'skip';
export function lookOf(n: LearnerNode | undefined, frontier: Set<string>, isLeaf: boolean): Look {
  if (!n) return 'todo';
  if (n.state === 'done') return n.rusty ? 'rusty' : n.evidence.due ? 'due' : 'done';
  if (n.state === 'new' && isLeaf && !frontier.has(n.id)) return 'locked';
  return ({ new: 'todo', learning: 'learning', claimed: 'claimed', skip: 'skip' } as Record<NodeState, Look>)[n.state];
}

// Codicon names, each checked against @vscode/codicons/dist/codicon.css.
// Passed is the grader's word, Marked done is the reader's own.
export const LOOKS: Record<Look, { icon: string; label: string }> = {
  locked: { icon: 'lock', label: 'Not started (learn earlier topics first)' },
  todo: { icon: 'circle-large-outline', label: 'Not started' },
  learning: { icon: 'circle-large-outline mark-doing', label: 'In progress' },
  claimed: { icon: 'pass', label: 'Marked done' },
  done: { icon: 'pass-filled', label: 'Passed' },
  due: { icon: 'history', label: 'Passed, due for review' },
  rusty: { icon: 'warning', label: 'Passed, review overdue' },
  skip: { icon: 'circle-slash', label: 'Skipped' },
};

// Sections: milestones (or top-level nodes) in order, each with its
// descendants flattened in tree order and a depth for indenting.
export type Row = { node: RoadmapNode; depth: number; leaf: boolean };
export function sectionsOf(r: Roadmap): { head: RoadmapNode; rows: Row[] }[] {
  const kids = new Map<string, RoadmapNode[]>();
  for (const n of r.nodes) {
    const k = n.parent ?? '';
    if (!kids.has(k)) kids.set(k, []);
    kids.get(k)!.push(n);
  }
  for (const list of kids.values()) list.sort((a, b) => a.order - b.order);
  const walk = (id: string, depth: number, out: Row[]) => {
    for (const n of kids.get(id) ?? []) {
      out.push({ node: n, depth, leaf: !kids.has(n.id) });
      walk(n.id, depth + 1, out);
    }
    return out;
  };
  return (kids.get('') ?? []).map((head) => ({ head, rows: walk(head.id, 0, []) }));
}

export const pct = (x: number) => `${Math.round(x * 100)}%`;
export const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

// The server keys an exercise as sha1(real path).slice(0, 16). crypto.subtle
// is missing on plain http over a LAN, so this is a small SHA-1 of our own.
export function sha1Hex(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const len = bytes.length;
  const words = new Uint32Array((((len + 8) >> 6) + 1) * 16);
  for (let i = 0; i < len; i++) words[i >> 2] |= bytes[i] << (24 - (i % 4) * 8);
  words[len >> 2] |= 0x80 << (24 - (len % 4) * 8);
  words[words.length - 1] = len * 8;
  const h = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];
  const w = new Uint32Array(80);
  const rol = (x: number, n: number) => (x << n) | (x >>> (32 - n));
  for (let b = 0; b < words.length; b += 16) {
    for (let t = 0; t < 80; t++) w[t] = t < 16 ? words[b + t] : rol(w[t - 3] ^ w[t - 8] ^ w[t - 14] ^ w[t - 16], 1);
    let [a, bb, c, d, e] = h;
    for (let t = 0; t < 80; t++) {
      const f = t < 20 ? (bb & c) | (~bb & d) : t < 40 ? bb ^ c ^ d : t < 60 ? (bb & c) | (bb & d) | (c & d) : bb ^ c ^ d;
      const k = t < 20 ? 0x5a827999 : t < 40 ? 0x6ed9eba1 : t < 60 ? 0x8f1bbcdc : 0xca62c1d6;
      const tmp = (rol(a, 5) + f + e + k + w[t]) >>> 0;
      e = d; d = c; c = rol(bb, 30) >>> 0; bb = a; a = tmp;
    }
    h[0] = (h[0] + a) >>> 0; h[1] = (h[1] + bb) >>> 0; h[2] = (h[2] + c) >>> 0; h[3] = (h[3] + d) >>> 0; h[4] = (h[4] + e) >>> 0;
  }
  return h.map((x) => x.toString(16).padStart(8, '0')).join('');
}
