// The three moves of the switch: show the current item on the Exercises page,
// on the Map, or as the exercise itself. The bar's buttons and the keys share
// them, so a key works where no bar is on screen.

import { exerciseUrl, goPage, home, openFromHome, remoteUrl, showHome, titleOf } from './exercises-home.svelte';
import { copiesOf, fleetRowOf, nodeOf, nodeOfSet, place, rowOf, sameFolder } from './learn-place.svelte';
import { itemHash, itemOfHash } from './learn-link';
import { map } from './map-store.svelte';
import { offerFor, startHere } from './stand-in.svelte';
import { goMap, goTree, revealItem } from './reveal-item.svelte';

/** The home leaves the page whenever another tab is shown. */
export const mapInFront = () => home.page === 'map' && !!document.querySelector('.home');

/** What the Map has selected while it is in front, else the item last looked at. */
export const currentId = (): string | null =>
  (mapInFront() ? map.selected : null) ?? nodeOf(map.graph, place.at);

const lookUp = (id: string | null) => {
  const node = id ? map.graph?.node(id) : null;
  const copies = copiesOf(node);
  return { node, here: copies.here, away: copies.here ? null : copies.away };
};

/** Only a folder reads as a name; an id such as skills.de.x waits for the Map. */
export const titleAt = (path: string) => titleOf(path.split('/').pop() ?? path);

/** The set the address names, while its topic is still the item shown. */
function setInAddress(id: string | null) {
  const set = itemOfHash(location.hash)?.set;
  return set && id && nodeOfSet(map.graph, set) === id ? set : null;
}

export function toMap(id: string | null) {
  const linked = setInAddress(id);
  if (linked) goMap({ set: linked });
  else if (id?.startsWith('roadmap:')) goMap({ roadmap: id.slice(8) });
  else if (id) goMap(id.startsWith('skills.') ? { skill: id.slice(7) } : { item: id });
  else if (place.at) goMap({ item: place.at });
  else goPage('map');
  showHome();
}

export function toList(id: string | null) {
  const { node, here, away } = lookUp(id);
  const set = node?.kind === 'topic' ? node.set : null;
  const linked = setInAddress(id);
  if (linked) location.hash = itemHash('tree', { set: linked });
  else if (id?.startsWith('roadmap:')) location.hash = itemHash('tree', { roadmap: id.slice(8) });
  // By map reads the Map's own id. The other lists know a row of another host as host~id.
  else if (away && home.group === 'tree' && id) goTree(id);
  else if (here || away) void revealItem('exercise', here ?? `${away!.host}~${away!.id}`);
  else if (set && home.group !== 'tree') void revealItem('topic', set);
  else if (id) goTree(id);
  else if (!node && place.at && rowOf(place.at)) void revealItem('exercise', place.at);
  else goPage('exercises');
  showHome();
}

export function openMove(id: string | null): { off?: boolean; title: string; run: () => void } {
  const { node, here, away } = lookUp(id);
  if (away) {
    const row = fleetRowOf(away);
    const url = row ? remoteUrl(row) : null;
    if (row && offerFor(row)?.main) return { title: `Do it here: ${away.host} is not answering`, run: () => void startHere(row) };
    return url
      ? { title: `Open exercise on ${away.host}`, run: () => window.open(url, '_blank') }
      : { off: true, title: `Only on ${away.host}`, run: () => {} };
  }
  const path = node?.kind === 'exercise' && here ? here : place.last;
  if (!path) return { off: true, title: 'Open an exercise first', run: () => {} };
  return { title: `Open exercise: ${titleAt(path)}`, run: () => {
    const row = rowOf(path);
    if (row && !row.inWorkspace && !(place.last && sameFolder(place.last, path))) window.open(exerciseUrl(row), '_blank');
    else openFromHome(path);
  } };
}
