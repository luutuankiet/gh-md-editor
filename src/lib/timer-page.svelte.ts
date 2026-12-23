// What the timer needs from the page around it: the buttons every form shares, the colour of an
// exercise's domain, and whether something else is open on top.
import { HUES } from './map-marks';
import { map } from './map-store.svelte';
import { pomodoro as p } from './pomodoro.svelte';

const KEPT = 'gmd.timer.color';

/** Only from data that is already here: the Map is never loaded for a colour. */
export function domainColor(id: string): string | null {
  const graph = map.graph;
  if (graph) {
    const domains = graph.ofKind('domain');
    const at = graph.pathUp(id).steps.map((s) => domains.indexOf(s.id)).find((i) => i >= 0);
    return at === undefined ? null : HUES.dark[at % HUES.dark.length];
  }
  try {
    const kept = JSON.parse(localStorage.getItem(KEPT) ?? 'null');
    return kept?.id === id && HUES.dark.includes(kept.color) ? kept.color : null;
  } catch { return null; }
}

/** The colour of the timed exercise outlives a reload, which empties the Map. */
export function keepColor(id: string) {
  const color = map.graph && domainColor(id);
  if (!color) return;
  try { localStorage.setItem(KEPT, JSON.stringify({ id, color })); } catch { /* storage is off */ }
}

// The Map's card is part of its page, not something on top of it.
const ON_TOP = 'dialog[open], [aria-modal="true"], [role="dialog"]:not(.map-card), [role="alertdialog"], [role="menu"]';
export const somethingOnTop = () => [...document.querySelectorAll(ON_TOP)].some((e) => e.checkVisibility());

export const timerButtons = {
  onstart: p.onstart, onpause: p.onpause, oncontinue: p.oncontinue, onend: p.onend, onlength: p.onlength,
  onclear: p.onclear, oncopylink: p.oncopylink, onsync: p.onsync, onswitch: p.onswitch, onoffer: p.onoffer,
  /** An exercise of this host opens in this page; a link to another host is left to the browser. */
  onopenitem(e: MouseEvent) {
    const path = p.pathHere;
    if (!path) return;
    e.preventDefault();
    window.dispatchEvent(new CustomEvent('gmd:open-exercise', { detail: { path } }));
  },
};
