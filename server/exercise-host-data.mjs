// Which exercise folders this host leaves out, and taking this host's rows out
// of the sync service.
//
//   GET  /api/host-data                 → {root, ignored, suggestions, sync, removal}
//   POST /api/host-data/ignore/preview  {folder} → what ignoring it would take away
//   POST /api/host-data/ignore          {folder} → the same as GET, after adding it
//   POST /api/host-data/unignore        {folder} → the same as GET, after removing it
//   POST /api/host-data/remove          {host} → {ok, error, deleted}: sync off, then this host's cloud rows gone
//
// `<config home>/exercise-host-data.json` holds what must survive a restart:
//   cleanup   [{id, path}]  cloud rows to delete because their folder was ignored
//   removal   {host, endpoint, at, error} | null   a removal that has not finished
//   removed   {host, endpoint, id} | null   the last removal that finished
//   epoch     changes when rows may have left the service, so every server process
//             of this user forgets which copies it thought the service held
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { EX_ROOT } from './exercise-scan.mjs';
import { ignoredFolder, ignoredFolders, isIgnored } from './exercise-ignore.mjs';

const KEY = 'exercises.ignoredFolders';
const MIN_COPIES = 3;        // fewer copies than this in a folder is no pattern
const COPY_SHARE = 0.8;

const under = (abs, folder) => abs.startsWith(folder + path.sep);

// The part of an exercise's path that stays the same in a mirror of its folder:
// from the last tmp/<date>/, or the <date>/ of an exercise home, or else the
// exercise root, down to the exercise.
function tailOf(p) {
  const parts = String(p ?? '').split(/[\\/]/).filter(Boolean);
  const i = parts.lastIndexOf(EX_ROOT);
  if (i === -1) return null;
  if (i >= 2 && parts[i - 2] === 'tmp') return parts.slice(i - 2).join('/');
  return parts.slice(i >= 1 && /^\d{8}(-\d+)?$/.test(parts[i - 1]) ? i - 1 : i).join('/');
}
const depthOf = (p) => String(p).split(/[\\/]/).filter(Boolean).length;

// tail → the live rows of other hosts with it.
function otherHostsByTail(rows, host) {
  const map = new Map();
  for (const r of rows) {
    if (!r?.host || r.host === host || r.localDeleted === true) continue;
    const tail = tailOf(r.path);
    if (tail) map.set(tail, [...(map.get(tail) ?? []), r]);
  }
  return map;
}

// Folders worth offering: most exercises under them are copies of another
// host's. A mirror sits deeper than its original, which is what keeps the
// original host from being told to ignore its own work.
export function suggestFolders(paths, rows, host, root) {
  const others = otherHostsByTail(rows, host);
  const items = paths.map((p) => {
    const originals = (others.get(tailOf(p)) ?? []).filter((r) => depthOf(r.path) < depthOf(p));
    return { path: p, hosts: [...new Set(originals.map((r) => r.host))] };
  });
  const out = [];
  function visit(list, folder) {
    const copies = list.filter((i) => i.hosts.length > 0);
    if (copies.length < MIN_COPIES) return;
    const children = new Map();
    for (const i of list) {
      const name = path.relative(folder, i.path).split(path.sep)[0];
      children.set(name, [...(children.get(name) ?? []), i]);
    }
    // One way down: the deepest folder holding them all is the one to name.
    // The walk ends where the part shared with the original starts.
    const ends = (c) => c.some((i) => path.relative(folder, i.path) === tailOf(i.path));
    const only = children.size === 1 ? [...children.keys()][0] : null;
    if (only && !ends(list)) return visit(list, path.join(folder, only));
    const inside = folder !== path.parse(folder).root && folder !== root && !under(root, folder);
    const ownWork = [...children.values()].some((c) => c.every((i) => i.hosts.length === 0));
    if (inside && !ownWork && copies.length / list.length >= COPY_SHARE) {
      out.push({ folder, total: list.length, copies: copies.length, hosts: [...new Set(copies.flatMap((i) => i.hosts))].sort() });
      return;
    }
    for (const [name, c] of children) if (!ends(c)) visit(c, path.join(folder, name));
  }
  if (items.length > 0) visit(items, path.parse(items[0].path).root);
  return out;
}

export function createHostData(deps) {
  const { root, configHome, settings, saveSettings, exercises, sync, offReason, sendJson, jsonBody, HttpError, broadcastEvent } = deps;
  const file = () => path.join(configHome(), 'exercise-host-data.json');
  let removing = null;

  async function readState() {
    const text = await fs.readFile(file(), 'utf8').catch((e) => { if (e.code === 'ENOENT') return '{}'; throw e; });
    let v = null;
    try { v = JSON.parse(text); } catch { /* a damaged file is an empty one */ }
    return { cleanup: Array.isArray(v?.cleanup) ? v.cleanup : [], removal: v?.removal ?? null, removed: v?.removed ?? null, epoch: v?.epoch ?? '' };
  }
  async function patchState(change) {
    const next = { ...await readState(), ...change };
    await fs.mkdir(configHome(), { recursive: true });
    const tmp = `${file()}.${randomUUID().slice(0, 8)}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
    await fs.rename(tmp, file());
  }

  // Every exercise of this host with its real path, ignored ones included.
  async function allHere() {
    const { items, ids } = await exercises.listAll('.', false, { withIgnored: true });
    const out = await Promise.all(items.filter((i) => !i.missing).map(async (i) => {
      const real = await fs.realpath(path.resolve(root, i.path)).catch(() => null);
      return real && { real, id: ids.get(i.dir), name: i.name, topic: i.topic };
    }));
    return out.filter(Boolean);
  }

  // The cloud's rows, also while sync is off: the login is still saved.
  async function cloudRows(c) {
    const problem = sync.problem(c);
    if (problem) return { rows: [], hosts: [], error: problem, configured: false };
    try {
      const f = await sync.fleet(c);
      return { rows: Array.isArray(f?.exercises) ? f.exercises : [], hosts: Array.isArray(f?.hosts) ? f.hosts : [], error: null, configured: true };
    } catch (e) {
      return { rows: [], hosts: [], error: String(e?.message ?? e), configured: true };
    }
  }

  const realFolder = (abs) => fs.realpath(abs).catch(() => abs);

  async function info() {
    const conf = await settings();
    const c = sync.config(conf);
    const [here, cloud, state] = await Promise.all([allHere(), cloudRows(c), readState()]);
    const folders = ignoredFolders(conf[KEY]);
    const reals = await Promise.all(folders.map(realFolder));
    const ignored = await Promise.all(folders.map(async (folder, i) => ({
      folder,
      count: here.filter((e) => isIgnored(e.real, [folder, reals[i]])).length,
      exists: !!(await fs.stat(folder).catch(() => null))?.isDirectory(),
    })));
    const listed = here.filter((e) => !isIgnored(e.real, [...folders, ...reals])).map((e) => e.real);
    const mine = cloud.rows.filter((r) => r?.host === c.host);
    const others = otherHostsByTail(cloud.rows, c.host);
    const removal = !c.enabled && state.removal?.endpoint === c.endpoint ? state.removal : null;
    return {
      root,
      ignored,
      suggestions: suggestFolders(listed, cloud.rows, c.host, await realFolder(root)),
      sync: {
        enabled: c.enabled, host: c.host, openUrl: c.openUrl, configured: cloud.configured, error: cloud.error,
        // What the service holds under this host's name.
        rows: mine.length,
        archived: mine.filter((r) => r.localDeleted === true).length,
        // Archived rows no other host has: their cloud copy is the last one.
        lastCopies: mine.filter((r) => r.localDeleted === true && !others.has(tailOf(r.path))).length,
        otherHosts: [...new Set(cloud.rows.map((r) => r?.host).filter((h) => h && h !== c.host))].sort(),
        // Another address under this name means two machines share the name.
        cloudOpenUrl: cloud.hosts.find((h) => h?.host === c.host)?.openUrl ?? '',
        known: cloud.hosts.some((h) => h?.host === c.host) || mine.length > 0,
      },
      removal: removal && { host: removal.host, at: removal.at, error: removal.error, running: !!removing },
    };
  }

  function folderFrom(body) {
    const folder = ignoredFolder(body.folder);
    if (!folder) throw new HttpError(400, 'the folder must be a full path or start with ~/, and cannot be /');
    return folder;
  }

  // What ignoring `folder` takes away. Archived rows count only when another
  // host has the same exercise: the last copy of one is never cleaned up here.
  async function effectOf(folder) {
    const conf = await settings();
    const c = sync.config(conf);
    const [here, cloud, real] = await Promise.all([allHere(), cloudRows(c), realFolder(folder)]);
    const already = ignoredFolders(conf[KEY]);
    const skip = [...already, ...await Promise.all(already.map(realFolder))];
    const others = otherHostsByTail(cloud.rows, c.host);
    const copyOf = (p) => [...new Set((others.get(tailOf(p)) ?? []).map((r) => r.host))].sort();
    const hits = (p) => isIgnored(p, [folder, real]);
    const live = here.filter((e) => hits(e.real) && !isIgnored(e.real, skip))
      .map((e) => ({ id: e.id, path: e.real, name: e.name, topic: e.topic, archived: false, copyOf: copyOf(e.real) }));
    const liveIds = new Set(here.map((e) => e.id));
    const mine = cloud.rows.filter((r) => r?.host === c.host && hits(String(r.path ?? '')));
    const archivedRows = mine.filter((r) => !liveIds.has(r.id));
    const archived = archivedRows.map((r) => ({ id: r.id, path: r.path, name: r.name, topic: r.topic, archived: true, copyOf: copyOf(r.path) }))
      .filter((e) => e.copyOf.length > 0);
    const goes = new Set([...live, ...archived].map((e) => e.id));
    return {
      folder,
      exists: !!(await fs.stat(folder).catch(() => null))?.isDirectory(),
      alreadyIgnored: already.includes(folder),
      holdsRoot: isIgnored(await realFolder(root), [folder, real]),
      items: [...live, ...archived],
      total: live.length,
      copies: live.filter((e) => e.copyOf.length > 0).length,
      archived: archived.length,
      archivedKept: archivedRows.length - archived.length,
      sync: { enabled: c.enabled, host: c.host, configured: cloud.configured, error: cloud.error, rows: mine.filter((r) => goes.has(r.id)).length },
    };
  }

  function listChanged() {
    broadcastEvent?.({ t: 'exercises' });
    sync.changed();
  }

  async function apiIgnore(body) {
    const folder = folderFrom(body);
    const effect = await effectOf(folder);
    const { cleanup } = await readState();
    const ids = new Map([...cleanup, ...effect.items.map(({ id, path: p }) => ({ id, path: p }))].map((e) => [e.id, e]));
    // Written first: with the folder ignored but no list, the rows would stay as Archived.
    await patchState({ cleanup: [...ids.values()] });
    const now = ignoredFolders((await settings())[KEY]);
    await saveSettings({ [KEY]: [...new Set([...now, folder])] });
    listChanged();
    return info();
  }

  async function apiUnignore(body) {
    const folder = folderFrom(body);
    const left = ignoredFolders((await settings())[KEY]).filter((f) => f !== folder);
    await saveSettings({ [KEY]: left });
    const reals = await Promise.all(left.map(realFolder));
    const { cleanup } = await readState();
    // New epoch: another process may still think the service holds the copies that were removed.
    await patchState({ cleanup: cleanup.filter((e) => isIgnored(e.path, [...left, ...reals])), epoch: randomUUID() });
    listChanged();
    return info();
  }

  // After a snapshot has marked the ignored exercises as gone from this host,
  // their rows can go. Only rows still marked so are touched, and only this host's.
  async function cleanUp(c) {
    const { cleanup } = await readState();
    if (cleanup.length === 0) return { removed: 0, waiting: 0 };
    const ids = new Set(cleanup.map((e) => e.id));
    const f = await sync.fleet(c, true);
    const rows = (f?.exercises ?? []).filter((r) => r?.host === c.host && ids.has(r.id));
    // Still live there: an older server uploads them too, or the service answered from its cache.
    let waiting = 0;
    for (const r of rows) if (r.localDeleted !== true || !await sync.forgetRow(c, r.id)) waiting += 1;
    return { removed: rows.length - waiting, waiting };
  }

  const cleanupIds = async () => new Set((await readState()).cleanup.map((e) => e.id));

  // waitForPush is false when the push itself asks: it would wait for itself.
  async function removeHost(c, waitForPush = true) {
    // Off before anything is deleted: whatever fails next, nothing is uploaded again.
    await patchState({ removal: { host: c.host, endpoint: c.endpoint, at: new Date().toISOString(), error: 'the removal did not finish' } });
    await saveSettings({ 'sync.enabled': false });
    if (waitForPush) await sync.stop();
    try {
      const deleted = await sync.deleteHost(c);
      await patchState({ removal: null, removed: { host: c.host, endpoint: c.endpoint, id: randomUUID() }, epoch: randomUUID() });
      return { ok: true, error: null, deleted };
    } catch (e) {
      const error = String(e?.message ?? e);
      const { removal } = await readState();
      await patchState({ removal: { ...removal, error }, epoch: randomUUID() });
      return { ok: false, error, deleted: null };
    } finally {
      broadcastEvent?.({ t: 'exercises' });
    }
  }

  const lastRemoval = async () => (await readState()).removed?.id ?? '';

  // Called after a snapshot was sent. When another process removed this host's
  // data while it was on its way, it may have arrived after the last check there
  // and put every row back; then this process removes them again.
  async function takeBack(c, removedBefore) {
    if (removing) return;
    const now = sync.config(await settings());
    if (now.enabled) return;
    const { removal, removed } = await readState();
    const sameHost = (r) => r?.host === c.host && r?.endpoint === c.endpoint;
    if (!sameHost(removal) && !(sameHost(removed) && removed.id !== removedBefore)) return;
    removing ??= removeHost(c, false).finally(() => { removing = null; });
    await removing;
  }

  async function apiRemove(body) {
    const c = sync.config(await settings());
    // The page names the host the user confirmed; a rename since then stops here.
    if (body.host !== c.host) throw new HttpError(409, `this host is now called ${c.host}; look again before removing`);
    const problem = sync.problem(c);
    if (problem) throw new HttpError(409, problem);
    removing ??= removeHost(c).finally(() => { removing = null; });
    return removing;
  }

  const routes = {
    'GET /api/host-data': info,
    'POST /api/host-data/ignore/preview': async (body) => effectOf(folderFrom(body)),
    'POST /api/host-data/ignore': apiIgnore,
    'POST /api/host-data/unignore': apiUnignore,
    'POST /api/host-data/remove': apiRemove,
  };

  async function route(req, res, url) {
    const handler = routes[`${req.method} ${url.pathname}`];
    if (!handler) return false;
    try {
      const conf = await settings();
      if (!conf['exercises.enabled']) throw new HttpError(403, offReason(conf, 'exercises.enabled'));
      sendJson(res, 200, await handler(req.method === 'GET' ? null : await jsonBody(req)));
    } catch (e) {
      sendJson(res, e instanceof HttpError ? e.code : 500, { error: String(e?.message ?? e) });
    }
    return true;
  }

  return {
    route, cleanUp, cleanupIds, lastRemoval, takeBack,
    epoch: async () => (await readState()).epoch,
    isRemoving: () => !!removing,
    // Sync turned on again by the user: an unfinished removal no longer applies.
    dropRemoval: async () => { if ((await readState()).removal) await patchState({ removal: null, epoch: randomUUID() }); },
  };
}
