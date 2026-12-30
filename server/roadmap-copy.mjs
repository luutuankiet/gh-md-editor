// With sync on, the sync service holds the roadmaps and marks. This file also
// keeps a copy of what the service answers in <config>/roadmaps/, in the format
// of the local store (roadmaps.mjs), for tools that read those files.
//
// The copy goes one way: nothing here is ever sent to the service.
// <config>/roadmaps-copy/state.json remembers the hash of every file the copy
// wrote. A file with another hash is somebody's own work: before the copy takes
// its name or removes it, it goes to <config>/roadmaps-copy/kept/<time>/. Other
// names are left alone, except the marks of a roadmap that is removed.
// The local store writes under the same lock, so an edit cannot fall in between.
import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { locked } from './map-data.mjs';

const FILL_DELAY_MS = 2000; // a page that lists the roadmaps mostly opens them next, which copies them
const RID_RE = /^[a-z0-9-]{1,40}$/;
const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const hashOf = (text) => createHash('sha256').update(text).digest('hex');
const textOf = (value) => JSON.stringify(value, null, 2) + '\n';
const pick = (from, keys) => Object.fromEntries(keys.filter((k) => from[k] !== undefined).map((k) => [k, from[k]]));

// The service adds fields (nodeCount, a check-in's date); the local store has only these.
const plainRoadmap = (r) => pick(r, ['id', 'title', 'summary', 'source', 'nodes', 'version', 'updatedAt']);
const plainMark = (e) => pick(e, ['state', 'at', 'source']);
const plainLink = (l) => pick(l, ['node', 'host', 'exId', 'blueprint', 'result', 'tries', 'at']);
const plainCheckin = (c) => pick(c, ['energy', 'minutesPlanned', 'minutesDone', 'note', 'plan', 'summary']);
const marksOf = (name) => (name === 'skill-map.json' ? 'progress-skills.json' : /^roadmap-.*\.json$/.test(name) ? name.replace('roadmap-', 'progress-') : null);
const linkKey = (l) => `${l.node}~${l.host}~${l.exId}`;

class ChangedMeanwhile extends Error {}

// The lock of the roadmaps folder, for every writer of this package.
export const roadmapsLock = (dir) => path.join(dir, '.writing');

// configHome: getter. stillOn(account): is sync still on for this account?
export function createRoadmapCopy({ configHome, stillOn, localDay, log = (line) => console.log(line) }) {
  const dir = () => path.join(configHome(), 'roadmaps');
  const home = () => path.join(configHome(), 'roadmaps-copy');
  const stateFile = () => path.join(home(), 'state.json');
  let queue = Promise.resolve();
  let failed = false;

  // Never awaited by a request: a failure is logged once, until a copy works again.
  // `work` answers true when it wrote something.
  function later(work) {
    queue = queue.then(work).then((wrote) => { if (wrote) failed = false; }, (e) => {
      if (!failed) log(`[roadmaps] could not update the copy of your roadmaps on this computer: ${e?.message ?? e}. The sync service has everything; the next change tries again`);
      failed = true;
    });
    return queue;
  }

  const readText = (file) => fs.readFile(file, 'utf8').catch((e) => { if (e?.code === 'ENOENT') return null; throw e; });
  async function readState() {
    try {
      const state = JSON.parse(await readText(stateFile()));
      if (isObject(state?.files)) return state;
    } catch (e) { if (!(e instanceof SyntaxError)) throw e; }
    return { version: 1, files: {} }; // every file then counts as somebody's own
  }

  async function keepAside(name, text, save) {
    const to = path.join(home(), 'kept', new Date().toISOString().replace(/[:.]/g, '-'));
    await fs.mkdir(to, { recursive: true, mode: 0o700 });
    await save(path.join(to, name), text);
    log(`[roadmaps] ${name} on this computer was not from the sync service; it was kept as ${path.join(to, name)}`);
  }

  async function takeAway(state, name, save) {
    const text = await readText(path.join(dir(), name));
    if (text !== null && !state.files[name]?.hashes.includes(hashOf(text))) await keepAside(name, text, save);
    await fs.rm(path.join(dir(), name), { force: true });
    delete state.files[name];
  }

  // One job on the files, under the lock, after the copy of any other account
  // is gone. `work(state, save)` answers true when the state must be saved.
  const change = (account, work) => later(async () => {
    const me = account.join('|');
    for (let tries = 0; ; tries++) {
      try {
        return await locked(roadmapsLock(dir()), async (save) => {
          if (!(await stillOn(account))) return false;
          await fs.mkdir(home(), { recursive: true, mode: 0o700 });
          const state = await readState();
          const others = Object.keys(state.files).filter((name) => state.files[name].account !== me);
          for (const name of others) {
            await takeAway(state, name, save);
            if (marksOf(name)) await takeAway(state, marksOf(name), save);
          }
          // Which parts of links.json and checkins.json were asked for in full.
          if (state.asked?.account !== me) state.asked = { account: me };
          const touched = await work(state, save);
          if (touched || others.length) await save(stateFile(), textOf(state));
          return touched || others.length > 0;
        });
      } catch (e) { if (!(e instanceof ChangedMeanwhile) || tries >= 5) throw e; }
    }
  });

  // edit(old, foreign) → the new content, or undefined for no change; `old` is
  // null unless the copy wrote the file. `at` is when the answer was asked for:
  // other servers on this computer write here too, and an older answer must not win.
  // `merge`: the answer is a part of the file, so only a saved change outranks it.
  const put = (account, name, at, edit, { merge = false, saved = false, part = null } = {}) => change(account, async (state, save) => {
    const known = state.files[name];
    const newest = Math.max(known?.saved ?? 0, merge ? 0 : known?.at ?? 0);
    if (at < newest && newest <= Date.now()) return false;
    const file = path.join(dir(), name);
    const before = await readText(file);
    const ours = before !== null && !!known?.hashes.includes(hashOf(before));
    if (!ours && (known || before !== null)) state.asked[name] = [];
    const newPart = part !== null && !state.asked[name]?.includes(part);
    if (newPart) state.asked[name] = [...(state.asked[name] ?? []), part];
    const value = edit(ours ? JSON.parse(before) : null, before !== null && !ours);
    if (value === undefined) return newPart;
    const text = textOf(value);
    if (text === before && ours && !saved) return newPart;
    if (before !== null && !ours && text !== before) await keepAside(name, before, save);
    // The state goes first and names both contents, so a crash between the two
    // writes cannot make the copy look like somebody's own file.
    state.files[name] = {
      account: account.join('|'), at: Math.max(at, known && newest <= Date.now() ? known.at : 0), saved: saved ? at : known?.saved ?? 0,
      hashes: [...new Set([hashOf(text), ...(ours ? [hashOf(before)] : [])])],
    };
    await save(stateFile(), textOf(state));
    if (text === before) return true;
    // Another program may write this file without the lock: look again right before the swap.
    const ready = `${file}.${randomBytes(6).toString('hex')}.copy`;
    try {
      await save(ready, text);
      if ((await readText(file)) !== before) throw new ChangedMeanwhile(`${name} changes all the time`);
      await fs.rename(ready, file);
    } finally { await fs.rm(ready, { force: true }); }
    return true;
  });

  // Takes away a file the copy wrote, and with a roadmap its marks.
  const remove = (account, name, at) => change(account, async (state, save) => {
    const known = state.files[name];
    if (!known || (known.at > at && known.at <= Date.now())) return false;
    await takeAway(state, name, save);
    if (name !== 'skill-map.json') await takeAway(state, marksOf(name), save); // marks on the starter map stay valid
    return true;
  });

  // An account was seen: nothing of another one stays in the folder.
  const leaveOthers = (account) => change(account, async () => false);

  // The cloud store of `account`, with every good answer also copied to disk.
  function over(cloud, account) {
    const putRoadmapFile = (name, r, at, saved = false) => {
      if (!isObject(r) || !Array.isArray(r.nodes)) return;
      put(account, name, at, () => plainRoadmap(r), { saved });
    };
    const putProgress = (rid, nodes, at, saved = false) => {
      if (!RID_RE.test(rid) || !isObject(nodes)) return;
      const marks = Object.fromEntries(Object.entries(nodes).filter(([, e]) => isObject(e)).map(([id, e]) => [id, plainMark(e)]));
      put(account, `progress-${rid}.json`, at, (old, foreign) => (Object.keys(marks).length || old || foreign ? marks : undefined), { saved });
    };
    // Links and check-ins arrive in parts: `gone(key)` says which old entries the answer would have named.
    const putPart = (name, entries, gone, at, { saved = false, part = null } = {}) => put(account, name, at, (old, foreign) => {
      const kept = Object.entries(old ?? {}).filter(([key]) => !gone(key));
      const all = Object.fromEntries([...kept, ...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
      return Object.keys(all).length || old || foreign ? all : undefined;
    }, { merge: true, saved, part });
    const linkEntries = (links) => links.filter(isObject).map((l) => [linkKey(l), plainLink(l)]);

    // After a list: fetch what changed, and take away what the service no longer has.
    let listed = null;
    let timer = null;
    async function fill() {
      const { roadmaps, at } = listed;
      timer = null;
      if (!(await stillOn(account))) return;
      const { files, asked } = await readState();
      // The text of a file the copy wrote; null when it is missing or was changed since.
      const copied = async (name) => {
        const text = await readText(path.join(dir(), name));
        return text !== null && files[name]?.account === account.join('|') && files[name].hashes.includes(hashOf(text)) ? text : null;
      };
      const whole = async (name, part) => asked?.account === account.join('|') && !!asked[name]?.includes(part)
        && (files[name] ? (await copied(name)) !== null : (await readText(path.join(dir(), name))) === null);
      // One bad roadmap must not stop the others, but a service that is away is left alone.
      let missed = 0;
      const fetching = async (work) => {
        if (missed >= 2) return;
        try { await work(); missed = 0; } catch { missed++; }
      };
      const ids = new Set(roadmaps.map((r) => r.id));
      for (const r of roadmaps) {
        const text = await copied(`roadmap-${r.id}.json`);
        const have = text && JSON.parse(text);
        const same = have && have.version === r.version && have.updatedAt === r.updatedAt;
        if (!same) await fetching(() => store.getRoadmap(r.id));
        if (!same) await fetching(() => store.getProgress(r.id));
        if (!same || !(await whole('links.json', r.id))) await fetching(() => store.listLinks({ roadmap: r.id }));
      }
      if (!(await whole('links.json', 'skills'))) await fetching(() => store.listLinks({ roadmap: 'skills' }));
      if (!(await whole('checkins.json', 'all'))) await fetching(() => store.listCheckins());
      for (const name of Object.keys(files)) {
        const id = /^roadmap-([a-z0-9-]{1,40})\.json$/.exec(name)?.[1];
        // Asked again by name: it may have been made after the list was read.
        if (id && !ids.has(id)) await fetching(async () => { if ((await cloud.getRoadmap(id)) === null) void remove(account, name, at); });
      }
    }

    const store = {
      ...cloud,
      async listRoadmaps() {
        const at = Date.now();
        const answer = await cloud.call('GET', '/v1/roadmaps');
        const roadmaps = answer?.roadmaps;
        void leaveOthers(account);
        // Only a whole, well-formed list may take files away.
        if (Array.isArray(roadmaps) && !answer.next && roadmaps.every((r) => RID_RE.test(String(r?.id)))) {
          listed = { roadmaps, at };
          timer ??= setTimeout(() => void fill().catch(() => {}), FILL_DELAY_MS).unref();
        }
        return roadmaps ?? [];
      },
      async getRoadmap(id) {
        const at = Date.now();
        const r = await cloud.getRoadmap(id);
        putRoadmapFile(`roadmap-${id}.json`, r, at);
        return r;
      },
      async putRoadmap(r, expected) {
        const next = await cloud.putRoadmap(r, expected);
        putRoadmapFile(`roadmap-${r.id}.json`, next, Date.now(), true);
        return next;
      },
      async getSkillMap() {
        const at = Date.now();
        const r = await cloud.getSkillMap();
        if (r) putRoadmapFile('skill-map.json', r, at);
        else void remove(account, 'skill-map.json', at);
        return r;
      },
      async putSkillMap(r, expected) {
        const next = await cloud.putSkillMap(r, expected);
        putRoadmapFile('skill-map.json', next, Date.now(), true);
        return next;
      },
      async getProgress(rid) {
        const at = Date.now();
        const nodes = await cloud.getProgress(rid);
        putProgress(rid, nodes, at);
        return nodes;
      },
      async setProgress(rid, ...mark) {
        const entry = await cloud.setProgress(rid, ...mark);
        // The answer is not the whole file, and the service may have kept a newer mark: read it back.
        const at = Date.now();
        void cloud.getProgress(rid).then((nodes) => putProgress(rid, nodes, at, true), () => {});
        return entry;
      },
      async listLinks(filter = {}) {
        const at = Date.now();
        const links = await cloud.listLinks(filter);
        const gone = (key) => {
          const [node, host, exId] = key.split('~');
          if (links.partial) return false;
          if (filter.exercise) return `${host}~${exId}` === filter.exercise;
          return filter.node ? node === filter.node : node.startsWith(`${filter.roadmap}.`);
        };
        putPart('links.json', linkEntries(links), gone, at, { part: filter.roadmap && !links.partial ? filter.roadmap : null });
        return links;
      },
      async upsertLinks(list) {
        const links = await cloud.upsertLinks(list);
        putPart('links.json', linkEntries(links), () => false, Date.now(), { saved: true });
        return links;
      },
      async listCheckins() {
        const at = Date.now();
        const days = await cloud.listCheckins();
        // The answer covers the last 400 days; older ones stay as they are.
        const [from, to] = [localDay(new Date(at - 399 * 86_400_000)), localDay(new Date(at))];
        putPart('checkins.json', Object.entries(days).filter(([, c]) => isObject(c)).map(([day, c]) => [day, plainCheckin(c)]), (day) => day >= from && day <= to, at, { part: 'all' });
        return days;
      },
      async getCheckin(date) {
        const at = Date.now();
        const day = await cloud.getCheckin(date);
        putPart('checkins.json', isObject(day) ? [[date, plainCheckin(day)]] : [], (key) => key === date, at);
        return day;
      },
      async putCheckin(date, c) {
        const day = await cloud.putCheckin(date, c);
        putPart('checkins.json', isObject(day) ? [[date, plainCheckin(day)]] : [], () => false, Date.now(), { saved: true });
        return day;
      },
    };
    return store;
  }

  return { over, leaveOthers };
}
