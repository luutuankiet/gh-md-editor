// How `brief`, `search` and `focus` name an exercise: the card's title, the title
// of its set, its state and the address that opens it, as JSON fields and as one
// text row. Agents copy these rows into a chat, so the name has to be the one the
// learner sees on the card.
import path from 'node:path';
import { exerciseQuery, remoteHref, titleLink } from './exercise-address.mjs';
import { readTopicMeta } from './exercise-lesson.mjs';
import { exerciseTitle } from './exercise-prompt.mjs';

const NO_BASE = 'no server is running here and sync.openUrl is not set';
const cell = (text) => String(text).replace(/\s*\|\s*/g, ' / ').replace(/\s+/g, ' ').trim();

// `get` asks a server's routes, `root` is its folder, `address` the base of its
// links (undefined: no links). One reader per command: it keeps what it read.
export function exerciseRows({ get, root, address }) {
  const setTitles = new Map();
  let home = null;
  let fleet = null;

  const setTitleOf = (folder) => {
    if (!setTitles.has(folder)) setTitles.set(folder, readTopicMeta(folder).then((meta) => meta?.title, () => null));
    return setTitles.get(folder);
  };

  // This host's exercises by absolute folder, for the state and the project of each.
  const homeItems = () => {
    home ??= get('/api/exercises/home?workspace=.').then(
      ({ items = [] }) => new Map(items.filter((i) => !i.missing).map((i) => [path.resolve(root, i.path), i])),
      () => new Map(),
    );
    return home;
  };
  const otherHosts = () => {
    fleet ??= get('/api/sync/fleet').catch(() => ({}));
    return fleet;
  };

  async function here(dir, { lesson = null, host = null } = {}) {
    const item = (await homeItems()).get(dir);
    const set = path.basename(path.dirname(dir));
    const name = path.basename(dir);
    // Absolute, so the address means the same whichever folder the server serves.
    const place = item && { inHome: item.inHome, repo: item.repo, repoMissing: item.repoMissing, project: path.resolve(root, item.project ?? '') };
    return {
      title: exerciseTitle(name),
      setTitle: await setTitleOf(path.dirname(dir)) || exerciseTitle(set),
      ref: `${set}/${name}`,
      state: item?.state ?? null,
      difficulty: (lesson ?? item?.lesson)?.difficulty ?? null,
      host,
      path: dir,
      ...(address ? { url: `${address}${exerciseQuery(dir, { item: place })}` } : { url: null, urlMissing: NO_BASE }),
      exists: true,
    };
  }

  // `row` is an exercise of another host, as the sync service sends it.
  async function elsewhere(row) {
    const base = row.localDeleted ? null : (await otherHosts()).hosts?.find((h) => h?.host === row.host)?.openUrl;
    return {
      title: exerciseTitle(row.name),
      setTitle: exerciseTitle(row.topic),
      ref: `${row.topic}/${row.name}`,
      state: row.state ?? null,
      difficulty: row.lesson?.difficulty ?? null,
      host: row.host,
      path: row.path ?? null,
      ...(base && row.path ? { url: remoteHref(row, base) } : row.url ? { url: row.url } : { url: null, urlMissing: row.localDeleted ? 'its folder was deleted' : `host ${row.host} has not set sync.openUrl` }),
      exists: true,
    };
  }

  // The fields for a search result, or null when it is no exercise.
  async function forHit({ kind, title, place, state, open }) {
    if (kind !== 'exercise') return null;
    if (open.type !== 'remote') return here(path.resolve(root, open.path));
    const row = (await otherHosts()).exercises?.find((e) => e.host === open.host && e.id === open.id);
    return elsewhere(row ?? { name: title, topic: place, state, host: open.host, url: open.url });
  }

  return { here, elsewhere, forHit };
}

// `new` reads as "not made yet" to an agent, and the exercise is there.
export const stateText = (state) => (state === 'new' ? 'not started' : state ?? 'state not known');

// [One per class](<url>) | Read the types | not started | intro | read-the-types/03-one-per-class
export function exerciseRow(e) {
  return [
    titleLink(cell(e.title), e.url),
    ...(e.url ? [] : [`no link: ${e.urlMissing}`]),
    cell(e.setTitle), stateText(e.state), e.difficulty ?? 'no level', e.ref,
  ].join(' | ');
}
