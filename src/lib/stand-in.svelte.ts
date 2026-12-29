// Doing an exercise here while the computer that holds it is down, as the
// original's work. Every view asks this module, so the button and the words are
// the same everywhere. Without sync, or with an older server or service,
// `standIn.supported` stays false and nothing of this shows.
import { clock, fleet, loadFleet, openFromHome, type FleetRow } from './exercises-home.svelte';
import { copiesOf, fleetRowOf } from './learn-place.svelte';
import type { GraphNode } from './learning-graph';
import { error, info } from './toasts.svelte';

type Origin = { host: string; id: string };
/** Files that were never uploaded; `files` holds at most 20 of them. */
export type LeftOut = { total: number; atLeast?: boolean; files: string[]; folder: string };
export type StandInRow = { sid: string; origin: Origin; by: string; finished: boolean; here: boolean; acknowledged: boolean; uploaded?: boolean; updatedAt?: string; ack?: { conflicts?: string[] } | null; leftOut?: LeftOut };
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
export function offerFor(row: FleetRow | null | undefined): { main: boolean; down: boolean; line: string } | null {
  if (!standIn.supported || !row?.host || row.host === fleet.host || row.localDeleted || row.standIn?.here || !row.blueprintFiles) return null;
  const down = isDown(row.host);
  const saved = row.blueprintSavedAt ? ` Copy saved ${clock(row.blueprintSavedAt)}.` : ' A copy of it is saved.';
  // Another computer is at it or has finished it: a second copy is possible, but not the thing to suggest.
  const taken = standIn.rows.some((r) => !r.here && !r.acknowledged && r.by !== fleet.host && r.origin.host === row.host && r.origin.id === row.id);
  return { main: down && !taken, down, line: down ? `${row.host} is not answering.${saved}` : '' };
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

const DAY = 86_400_000;
/** An exercise whose work was done on another computer than its own and is not a folder here: where that work is. */
export function elsewhereLine(host: string | null | undefined, id: string | undefined): { text: string; icon: string } | null {
  if (!standIn.supported || !host || !id) return null;
  const s = standIn.rows.filter((r) => !r.here && r.origin.host === host && r.origin.id === id)
    .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))[0];
  if (!s) return null;
  const by = s.by === fleet.host ? 'here' : `on ${s.by}`, mine = host === fleet.host;
  if (!s.finished) return { text: `Being done ${by}`, icon: 'remote' };
  if (!s.acknowledged) return { text: `Done ${by}, ${mine ? 'not merged here yet' : `waiting for ${host}`}`, icon: 'watch' };
  // News for a day, then the row is an ordinary one again.
  if (!s.updatedAt || Date.now() - Date.parse(s.updatedAt) > DAY) return null;
  return { text: mine ? `Back from ${s.by}` : `Back on ${host}, done ${by}`, icon: 'pass' };
}

/** Files of this exercise that exist only on this computer, also after the work went home and its folder moved away. */
export const leftOutOf = (host: string | null | undefined, id: string | undefined): LeftOut[] =>
  !host || !id ? [] : standIn.rows.flatMap((r) => (r.leftOut && r.origin.host === host && r.origin.id === id ? [r.leftOut] : []));
const NAMED = 3;
export function leftOutLine({ total, atLeast, files }: LeftOut): string {
  const named = files.slice(0, NAMED), more = total - named.length;
  const rest = atLeast ? ' and more' : more > 0 ? ` and ${more} more` : '';
  return `${atLeast ? 'At least ' : ''}${total} ${total === 1 ? 'file stays' : 'files stay'} on this computer: ${named.join(', ')}${rest}`;
}

/** Where the work done here stands, in words. */
export function progressLine(o: Origin, sid: string): { text: string; icon: string; finished: boolean; back: boolean } {
  const s = standIn.rows.find((r) => r.sid === sid);
  const finished = !!s?.finished, back = finished && !!s?.acknowledged;
  if (back) return { text: `Back on ${o.host}`, icon: 'pass', finished, back };
  const twice = s?.ack?.conflicts?.length ?? 0;
  if (finished && s?.uploaded && twice) return { text: `Back on ${o.host}, where ${twice === 1 ? '1 file has' : `${twice} files have`} two versions to choose from`, icon: 'warning', finished, back };
  if (!s?.uploaded) return { text: finished ? 'Finished, not uploaded yet' : 'Not uploaded yet', icon: 'cloud', finished, back };
  return { text: finished ? `Finished, waiting for ${o.host}` : 'Uploaded', icon: finished ? 'watch' : 'cloud-upload', finished, back };
}

// Files with unsaved text, for the server that brings work home. It forgets a
// report after 90 seconds, so a report is repeated while it lasts.
const page = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
let reported = '[]', told = 0, refused = false;
const REPEAT_MS = 30_000;
export function reportUnsaved(paths: string[]) {
  const now = JSON.stringify([...paths].sort());
  if (!fleet.enabled || refused || (now === reported && (now === '[]' || Date.now() - told < REPEAT_MS))) return;
  reported = now;
  told = Date.now();
  void fetch('/api/sync/unsaved', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ page, paths }) })
    .then((r) => { if (r.status === 404) refused = true; else if (!r.ok) told = 0; }, () => { told = 0; });
}
