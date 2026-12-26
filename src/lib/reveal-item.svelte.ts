// The one way to go to an item of the learning data: `revealItem(kind, id)`
// opens the home page that holds it, selected and in view. Callers know only
// the kind and the id, so the pages behind them can change or merge.

import { tick } from 'svelte';
import { fleet, goPage, home, loadFleet, treeHash, type HomePage } from './exercises-home.svelte';
import { itemHash, itemOfHash, mapFocusHash } from './learn-link';
import { landing, setPlace } from './learn-place.svelte';
import { roadmapOf } from './leads-to.svelte';
import type { ItemKind } from './lineage';

export type RevealKind = ItemKind | 'roadmap';

// Each home page's scroll place, kept while the window lives: the home unmounts whenever another tab is shown.
export const places: Partial<Record<HomePage, number>> = {};

export const reveal = $state<{
  // A row or topic the list still has to scroll to; the home clears it when it has.
  waiting: { kind: 'exercise' | 'topic'; id: string } | null;
  // What the list marks as "you are here".
  at: { kind: 'exercise' | 'topic'; id: string } | null;
}>({ waiting: null, at: null });
export const isRevealed = (kind: 'exercise' | 'topic', id: string) => reveal.at?.kind === kind && reveal.at.id === id;

// The pressed button is gone with its page: the new page's heading takes the focus, unless something there did.
async function keepFocus() {
  await tick();
  if (document.activeElement === document.body) document.querySelector<HTMLElement>('.home main h1')?.focus({ preventScroll: true });
}

// The Map reads its item from the address. pushState is silent, and a Map already on screen listens for hashchange.
export function goMap(at: Record<string, string>) {
  const asked = `#${new URLSearchParams(at)}`;
  const item = itemOfHash(asked);
  openMap(item ? itemHash('map', item) : asked);
}
/** The Map with only this focus session lit. It reads the session and changes nothing in it. */
export const goMapFocus = (id: string) => openMap(mapFocusHash(id));

function openMap(hash: string) {
  if (hash !== location.hash || history.state?.gmdExercise) history.pushState({ gmdHome: 'map' }, '', `${location.pathname}${location.search}${hash}`);
  home.page = 'map';
  window.dispatchEvent(new HashChangeEvent('hashchange'));
}

// By map on one item, as a history entry of its own.
export function goTree(at: string) {
  setPlace(at);
  const hash = treeHash(at);
  if (hash !== location.hash || history.state?.gmdExercise) history.pushState({ gmdHome: 'exercises' }, '', `${location.pathname}${location.search}${hash}`);
  home.page = 'exercises';
  home.group = 'tree';
  landing.n++;
}

export async function revealItem(kind: RevealKind, id: string): Promise<void> {
  if (kind === 'skill') {
    goMap({ skill: id });
    void keepFocus();
    return;
  }
  if (kind === 'node' || kind === 'roadmap') {
    places.map = 0;
    goMap(kind === 'node' ? { roadmap: roadmapOf(id), node: id } : { roadmap: id });
    void keepFocus();
    return;
  }
  if (kind === 'exercise' && home.group === 'tree') { goTree(id); return; }
  // Another host's rows are only in the By host list, which needs the fleet.
  const away = isAway(id);
  if (away && !fleet.enabled) await loadFleet();
  reveal.at = null;
  reveal.waiting = { kind, id };
  goPage('exercises', away ? 'host' : 'topic');
}
export const isAway = (id: string) => id.startsWith('host:') || (id.includes('~') && !home.items.some((i) => i.path === id));
