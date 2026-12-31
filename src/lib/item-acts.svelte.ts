// What can be done to one item of the Map: marks by hand, focus, prompts, its
// place, opening it. The Map and the search results both use this, so an action
// does the same in both. Call it while a component starts: it holds effects.
import { toClipboard } from './clipboard';
import { exerciseUrl, fleet, home, openFromHome, remoteUrl, titleOf, type FleetRow, type HomeExercise } from './exercises-home.svelte';
import { focus } from './focus.svelte';
import { offerFor, startHere } from './stand-in.svelte';
import { copiesOf, fleetRowOf, nodeOfPath } from './learn-place.svelte';
import { pickId } from './pick.svelte';
import { itemOf, type SearchRow } from './learner-search.svelte';
import { itemHash } from './learn-link';
import { roadmapNodeId, type GraphNode, type LearningGraph } from './learning-graph';
import { MARKS, markTarget, readMark, writeMark, type Mark, type MarkEntry } from './map-actions';
import { focusScope, runFocus, type FocusAct, type FocusDone } from './map-focus';
import { map } from './map-store.svelte';
import { openRoadmap, rm } from './roadmaps.svelte';
import type { CardNote } from '../components/server/learn/MapCard.svelte';

export function itemActs({ graph, card, menu, openCard, onOpenExercise }: {
  graph: () => LearningGraph | null;
  card: () => string | null;       // the item whose card is open
  menu: () => string | null;       // the item whose menu is open
  openCard: (id: string) => void;  // the result and its Undo show there
  onOpenExercise: (i: HomeExercise) => void;
}) {
  let problem = $state('');

  // ---------- marks by hand, from the card and from the menu; the card says what happened

  let own = $state.raw<{ id: string; entry: MarkEntry | null } | null>(null);
  let note = $state.raw<(CardNote & { id: string; step?: number }) | null>(null);   // step: the correction its Undo takes back
  let marking = false;
  $effect(() => {
    const id = card(), node = id ? graph()?.node(id) : null, target = node && markTarget(graph()!, node);
    if (!id || !target) return;
    let gone = false;
    // A failed read shows no pressed button; pressing one says what is wrong.
    readMark(target, node).then((entry) => { if (!gone && !marking) own = { id, entry }; }, () => {});
    return () => { gone = true; };
  });
  // The menu may be on another item than the open card, so it reads its own mark.
  let menuOwn = $state.raw<MarkEntry | null>(null);
  $effect(() => {
    const id = menu(), node = id ? graph()?.node(id) : null, target = node && markTarget(graph()!, node);
    menuOwn = null;
    if (!target) return;
    let gone = false;
    readMark(target, node!).then((entry) => { if (!gone) menuOwn = entry; }, () => {});
    return () => { gone = true; };
  });
  async function setMark(id: string, entry: MarkEntry | null, undoing = false) {
    const node = graph()?.node(id), target = node && markTarget(graph()!, node);
    if (!target || marking) return;
    marking = true;
    try {
      const before = await readMark(target, node);
      await writeMark(target, entry);
      own = { id, entry };
      const text = undoing ? 'Undone.' : entry ? `${MARKS.find((m) => m.mark === entry.state)!.said}.` : 'Mark cleared.';
      note = { id, text, undo: undoing ? undefined : () => void setMark(id, before, true) };
      void map.refresh();
      if ('roadmap' in target && rm.openId === target.roadmap) void openRoadmap(target.roadmap);
    } catch (e) {
      note = { id, bad: true, text: `Nothing was changed. ${(e as Error)?.message ?? e}` };
    } finally { marking = false; }
  }
  const mark = (id: string, to: Mark | null) => void setMark(id, to && { state: to });
  let focusing = false;
  async function doFocus(id: string, act: FocusAct) {
    const node = graph()?.node(id), scope = node && focusScope(graph()!, node);
    if (!scope || focusing) return;
    focusing = true;
    openCard(id);
    try {
      tellFocus(id, await runFocus(act, scope, node));
    } finally { focusing = false; }
  }
  function tellFocus(id: string, done: FocusDone) {
    if (done.unsaved && !focus.saveError) { note = { id, bad: true, text: `Not saved: ${done.unsaved}.` }; return; }
    const { back, unsaved } = done;
    note = { id, bad: !!unsaved, text: unsaved ? `Not saved yet: ${unsaved}. The change is kept in this window.` : done.text,
      undo: () => void done.undo().then((why) => { note = { id, bad: !!why, text: why ? `Not undone: ${why}.` : 'Undone.' }; }),
      back: back && { label: back.label, run: () => void back.run().then((after) => tellFocus(id, after)) } };
  }
  async function copyPrompt(id: string, text: string, what: string) {
    openCard(id);
    const ok = await toClipboard(text);
    note = { id, bad: !ok, text: ok ? `${what} copied.` : 'Could not copy. Open "Preview prompt" and copy it by hand.' };
  }

  // ---------- guesses: confirming, moving and removing one, with the result and Undo in the open card

  function correct(id: string, change: () => ReturnType<typeof map.setMainParent>, text: () => string) {
    const before = map.corrections, done = change();
    if (card() !== id) return said(done);
    if (!done.ok) note = { id, bad: true, text: `Nothing was changed. ${done.why}` };
    else if (map.corrections > before) note = { id, step: map.corrections, text: text(), undo: () => {
      const undone = map.undoCorrection();
      note = { id, bad: !undone.ok, text: undone.ok ? 'Undone.' : undone.why };
    } };
  }
  const titleOf = (id?: string) => map.graph?.node(id ?? '')?.title ?? '';
  const parentOf = (id: string) => map.graph?.links(id).find((e) => e.from === id && e.main)?.to;
  const keepPlace = (id: string, parent: string) => correct(id, () => map.setMainParent(id, parent), () => 'Kept. It is your own link now.');
  const moveTo = (id: string, parent: string) => (parent === parentOf(id) ? keepPlace(id, parent)
    : correct(id, () => map.setMainParent(id, parent), () => `Moved to "${titleOf(parent)}".`));
  const removeGuess = (link: { from: string; to: string; kind: string }) => {
    const edge = graph()?.links(link.from).find((e) => e.from === link.from && e.to === link.to && e.kind === link.kind);
    if (edge) correct(link.from, () => map.removeGuess(edge.id), () => `Guess removed.${edge.main ? ` It is now under "${titleOf(parentOf(link.from))}".` : ''}`);
  };
  const cardNote = $derived(note && note.id === card() && (note.step === undefined || note.step === map.corrections) ? note : null);

  function openExercise(id: string) {
    const copies = graph()?.node(id)?.copies ?? [];
    const row = home.items.find((i) => copies.some((c) => c.path === i.path));
    if (row) { if (row.inWorkspace) onOpenExercise(row); else window.open(exerciseUrl(row), '_blank', 'noopener'); return; }
    const mine = copies.find((c) => !c.host && c.path);
    if (mine?.path) openFromHome(mine.path);
    else openElsewhere(copies);
  }
  // Only on other hosts: the same as a click on its row in the Exercises list.
  function openElsewhere(copies: { host: string | null; id: string | null }[]) {
    const rows = fleet.exercises.filter((e) => copies.some((c) => c.host === e.host && c.id === e.id));
    const live = rows.filter((e) => !e.localDeleted);
    const down = live.find((e) => offerFor(e)?.main);
    if (down) { void startHere(down); return; }
    const url = live.map(remoteUrl).find(Boolean);
    if (url) { window.open(url, '_blank', 'noopener'); return; }
    if (!live.length && rows.length) { problem = 'This exercise is archived: its folder was deleted. Read or restore it from the Exercises page.'; return; }
    const at = live[0];
    const where = `This exercise is only on ${at?.host ?? 'another host'}, and that host has no address to open.`;
    problem = where;
    if (at) void toClipboard(at.clientPath ?? at.path).then((ok) => { if (ok && problem === where) problem = `${where} Its path is copied.`; });
  }
  const said = (r: { ok: boolean; why?: string }) => { problem = r.ok ? '' : r.why ?? 'That did not work.'; };
  return {
    get own() { return own; }, get menuOwn() { return menuOwn; }, get cardNote() { return cardNote; },
    get problem() { return problem; }, set problem(text: string) { problem = text; },
    mark, doFocus, copyPrompt, keepPlace, moveTo, removeGuess, openExercise, said,
  };
}

/** Where one item can be opened from, outside the Map. `open` is null when nothing can open it. */
export type ItemWays = { open: string | null; newTab: string | null; path: string | null };
export function waysOf(node: GraphNode): ItemWays {
  const page = `${location.pathname}${location.search}`;
  if (node.kind !== 'exercise') {
    const at = node.kind === 'roadmap' ? { roadmap: node.id.replace(/^roadmap:/, '') } : { at: node.id };
    return { open: null, newTab: page + itemHash('map', at), path: null };
  }
  const { here, away } = copiesOf(node);
  const row = here ? home.items.find((i) => i.path === here) : undefined;
  // A row of another workspace opens in a new tab anyway, so it needs no second entry.
  if (here) return { open: 'Open exercise', newTab: row?.inWorkspace ? exerciseUrl(row) : null, path: here };
  const far = away && fleetRowOf(away);
  return { open: far && remoteUrl(far) ? `Open on ${away.host}` : null, newTab: null, path: far ? far.clientPath ?? far.path : null };
}

/** An item the Map does not have: what its menu can still do. */
export type Loose = { title: string; open: { label: string; run: () => void } | null; newTab: string | null; path: string | null;
  /** What the menu can expect of it before the Map is there; an exercise when left out. */
  kind?: 'exercise' | 'away' | 'roadmap' | 'other' };
export const looseItem = (i: HomeExercise, open: (i: HomeExercise) => void): Loose =>
  ({ title: titleOf(i.name), open: i.missing ? null : { label: 'Open exercise', run: () => open(i) }, newTab: i.inWorkspace ? exerciseUrl(i) : null, path: i.path });
export function looseRemote(e: FleetRow): Loose {
  const url = e.localDeleted ? null : remoteUrl(e);
  return { title: titleOf(e.name), open: url ? { label: `Open on ${e.host}`, run: () => void window.open(url, '_blank', 'noopener') } : null, newTab: null, path: e.clientPath ?? e.path, kind: 'away' };
}
export function looseHit(row: ActRow, open: (i: HomeExercise) => void): Loose {
  const o = row.open, item = o.type === 'exercise' ? itemOf(row) : null;
  const far = o.type === 'remote' ? fleet.exercises.find((e) => e.host === o.host && e.id === o.id) : undefined;
  return item ? looseItem(item, open) : far ? looseRemote(far) : { title: row.title, open: null, newTab: null, path: o.type === 'exercise' ? o.path : null,
    kind: o.type === 'exercise' ? 'exercise' : o.type === 'remote' ? 'away' : o.type === 'roadmap' ? 'roadmap' : 'other' };
}

// The Map item behind a search row, or null when the Map has none.
export type ActRow = Pick<SearchRow, 'open' | 'title'> & Partial<Pick<SearchRow, 'place'>>;
export function nodeOfRow(graph: LearningGraph | null, row: ActRow): string | null {
  const o = row.open;
  if (o.type === 'remote') return graph?.resolve(pickId({ topic: row.place ?? '', name: row.title })) ?? null;
  if (o.type === 'exercise') return nodeOfPath(graph, itemOf(row)?.path ?? o.path);
  return graph?.resolve(o.type === 'roadmap' ? roadmapNodeId(o.roadmap) : o.node) ?? null;
}
