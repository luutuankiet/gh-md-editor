// Doing an exercise here while the computer that holds it is down, as the
// original's work. Every view asks this module, so the button and the words are
// the same everywhere. Without sync, or with an older server or service,
// `standIn.supported` stays false and nothing of this shows.
import { clock, fleet, loadFleet, openFromHome, type FleetRow } from './exercises-home.svelte';
import { copiesOf, fleetRowOf } from './learn-place.svelte';
import type { GraphNode } from './learning-graph';
import { error, info } from './toasts.svelte';

type Origin = { host: string; id: string };
export type StandInRow = { sid: string; origin: Origin; by: string; finished: boolean; here: boolean; acknowledged: boolean; uploaded?: boolean };
type HostState = { host: string; up: boolean; probed: boolean; lastSeenAt?: string };
type NotBrought = { repo?: boolean; grader?: boolean; attempts?: boolean; paths?: string[]; files?: unknown[] };
export type Conflict = {
  sid: string; by: string; path: string; file: string | null; exercise: { id: string; path: string; topic: string; name: string } | null;
  own: { hash: string | null; text: string | null; problem: string | null }; theirs: { hash: string; text: string | null };
};

export const standIn = $state<{ supported: boolean; rows: StandInRow[]; hosts: HostState[]; conflicts: Conflict[]; busy: string }>(
  { supported: false, rows: [], hosts: [], conflicts: [], busy: '' });

async function call<T>(url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, body === undefined ? undefined : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
  return data as T;
}

let turn = 0;
export async function loadStandIns() {
  const mine = ++turn;
  if (!fleet.enabled) { Object.assign(standIn, { supported: false, rows: [], hosts: [], conflicts: [] }); return; }
  const [list, back] = await Promise.all([
    call<{ supported: boolean; standIns: StandInRow[]; hosts: HostState[] }>('/api/sync/stand-ins').catch(() => null),
    call<{ conflicts: Conflict[] }>('/api/sync/stand-in-conflicts').catch(() => null),
  ]);
  if (mine !== turn) return;
  Object.assign(standIn, { supported: !!list?.supported, rows: list?.standIns ?? [], hosts: list?.hosts ?? [], conflicts: back?.conflicts ?? [] });
}
// The hosts list was read again: the same moment to look at these.
window.addEventListener('gmd:fleet', () => void loadStandIns());
if (fleet.loaded) void loadStandIns();

const keyOf = (o: Origin) => `${o.host}~${o.id}`;
export const isBusy = (o: Origin) => standIn.busy === keyOf(o);
const isDown = (host: string) => standIn.hosts.find((h) => h.host === host)?.up === false;

/** What "Do it here" can offer for a row of another host; null when there is nothing to offer. */
export function offerFor(row: FleetRow | null | undefined): { main: boolean; line: string } | null {
  if (!standIn.supported || !row?.host || row.host === fleet.host || row.localDeleted || row.standIn?.here || !row.blueprintFiles) return null;
  const down = isDown(row.host);
  const saved = row.blueprintSavedAt ? ` Copy saved ${clock(row.blueprintSavedAt)}.` : ' A copy of it is saved.';
  return { main: down, line: down ? `${row.host} is not answering.${saved}` : '' };
}
/** The same for an item of the Map: only when no copy is on this host. */
export function offerForNode(node: GraphNode | null | undefined) {
  const { here, away } = copiesOf(node);
  const row = !here && away ? fleetRowOf(away) : undefined, offer = offerFor(row);
  return row && offer ? { ...offer, run: () => void startHere(row) } : null;
}

function missingWords(n: NotBrought | undefined, host: string): string {
  const list = [
    n?.repo && 'the project around it', n?.grader && 'its grader, so checks cannot run here', n?.attempts && 'the earlier attempts',
    ...(n?.paths ?? []), ...(n?.files ?? []).map((f) => (typeof f === 'string' ? f : (f as { path?: string })?.path)),
  ].filter(Boolean);
  return list.length ? `Not in the copy from ${host}: ${list.join('; ')}.` : '';
}
async function change(o: Origin, what: string, run: () => Promise<void>) {
  if (standIn.busy) return;
  standIn.busy = keyOf(o);
  try { await run(); } catch (e) { error(`${what} ${(e as Error)?.message ?? e}`); } finally { standIn.busy = ''; }
}
export const startHere = (row: FleetRow) => change({ host: row.host!, id: row.id }, 'It could not start here.', async () => {
  const got = await call<{ path: string; notBrought?: NotBrought }>('/api/sync/stand-in', { host: row.host, id: row.id });
  openFromHome(got.path);
  const missing = got.notBrought && missingWords(got.notBrought, row.host!);
  if (missing) info(missing, { key: 'stand-in', timeout: 15_000 });
  await loadFleet();
});
export const finishHere = (o: Origin, sid: string, finished = true) => change(o, 'Nothing was changed.', async () => {
  await call('/api/sync/stand-in/finish', { sid, finished });
  await loadFleet();
});
export const keepHere = (o: Origin, sid: string) => change(o, 'Nothing was changed.', async () => {
  await call('/api/sync/stand-in/keep', { sid });
  await loadFleet();
});

/** Where the work done here stands, in words. */
export function progressLine(o: Origin, sid: string): { text: string; icon: string; finished: boolean; back: boolean } {
  const s = standIn.rows.find((r) => r.sid === sid);
  const finished = !!s?.finished, back = finished && !!s?.acknowledged;
  if (back) return { text: `Back on ${o.host}`, icon: 'pass', finished, back };
  if (!s?.uploaded) return { text: finished ? 'Finished, not uploaded yet' : 'Not uploaded yet', icon: 'cloud', finished, back };
  return { text: finished ? `Finished, waiting for ${o.host}` : 'Uploaded', icon: finished ? 'watch' : 'cloud-upload', finished, back };
}

// Files with unsaved text, for the server that brings work home. It forgets a
// report after 90 seconds, so a report is repeated while it lasts.
const page = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
let reported = '[]';
export function reportUnsaved(paths: string[]) {
  const now = JSON.stringify([...paths].sort());
  if (now === '[]' && reported === '[]') return;
  reported = now;
  void call('/api/sync/unsaved', { page, paths }).catch(() => {});
}
