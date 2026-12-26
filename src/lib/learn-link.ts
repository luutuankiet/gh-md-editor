// Every address of an item of the learning data, built and read here.
// Focus sessions come first, then items on the Map and in the By map list.
//
// The address of a focus session's own page: #focus=<id>. It holds the id, so a
// rename keeps the link working, and it is built without the query, so it never
// carries a sign-in token.
import { toClipboard } from './clipboard';
import { info } from './toasts.svelte';

export const focusHash = (id: string) => `#focus=${encodeURIComponent(id)}`;

/** The session an address names, or null. */
export function focusOfHash(hash: string): string | null {
  const raw = /^#focus=([^&]+)/.exec(hash)?.[1];
  if (!raw) return null;
  try { return decodeURIComponent(raw); } catch { return raw; }
}

// An item in place: #view=<map|tree>&at=<id>. Only `view` differs between the
// Map and the list. `roadmap` and `set` have keys of their own because a
// roadmap, a set and an item can share an id.
export type ItemPlace = { at?: string; roadmap?: string; set?: string };
export type ItemView = 'map' | 'tree';
const KEYS = ['roadmap', 'set', 'at'] as const;

export function itemHash(view: ItemView, place: ItemPlace): string {
  const parts = KEYS.filter((k) => place[k]).map((k) => `&${k}=${encodeURIComponent(place[k]!).replace(/%(3A|2F)/g, decodeURIComponent)}`);
  return `#view=${view}${parts.join('')}`;
}

/** The Map showing only one focus session. The session need not be the active one. */
export const mapFocusHash = (id: string) => `#view=map&focus=${encodeURIComponent(id)}`;
export function mapFocusOfHash(hash: string): string | null {
  const h = new URLSearchParams(hash.replace(/^#/, ''));
  return h.get('view') === 'map' ? h.get('focus') : null;
}

/** The item an address names, or null. Reads the older #item=, #skill= and #roadmap=&node= too. */
export function itemOfHash(hash: string): ({ view: ItemView } & ItemPlace) | null {
  const h = new URLSearchParams(hash.replace(/^#/, ''));
  const view = h.get('view') ?? 'map';
  if (view !== 'map' && view !== 'tree') return null;
  const skill = h.get('skill');
  const at = h.get('at') ?? h.get('node') ?? h.get('item') ?? (skill ? `skills.${skill.replace(/^skills\./, '')}` : null);
  const roadmap = h.get('roadmap'), set = h.get('set');
  if (!at && !roadmap && !set) return null;
  return { view, ...(at ? { at } : {}), ...(roadmap ? { roadmap } : {}), ...(set ? { set } : {}) };
}

export const focusLink = (id: string) => `${location.origin}${location.pathname}${focusHash(id)}`;

/** Copies the link and says so. When the browser refuses, returns the link for the page to show. */
export async function copyFocusLink(id: string, title: string): Promise<string | null> {
  const link = focusLink(id);
  if (!(await toClipboard(link))) return link;
  const local = /^(localhost|127\.|\[::1\])/.test(location.hostname);
  info(`Link copied: ${title}${local ? '. Works only on this computer.' : ''}`, { key: 'focus-link' });
  return null;
}
