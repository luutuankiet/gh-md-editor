// State marks made while the sync service could not take them.
//
// <config>/map/pending-marks.json = {version: 1, marks: {<key>: {entry: {state, at, source} | null, at}}}
// key = JSON of [endpoint, username, roadmap, node], so a mark never reaches another account.
// `entry: null` is a cleared mark. Per node only the latest is kept. A mark leaves the file
// when the service has taken it, or holds a newer one. A mark the service refuses for good
// stays in the file and is tried again after a restart, so it never holds up the others.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { locked, readChecked } from './map-data.mjs';

const REFUSED = [400, 404, 413]; // sending the same mark again gives the same answer

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isTime = (v) => typeof v === 'string' && !Number.isNaN(Date.parse(v));
const isMark = (m) => isObject(m) && isTime(m.at) && (m.entry === null || (isObject(m.entry) && typeof m.entry.state === 'string'));
const isKey = (key) => { try { const k = JSON.parse(key); return Array.isArray(k) && k.length === 4 && k.every((x) => typeof x === 'string'); } catch { return false; } };
const problemOf = (f) => (isObject(f) && f.version === 1 && isObject(f.marks) && Object.entries(f.marks).every(([key, m]) => isKey(key) && isMark(m)) ? null : 'is not a list of waiting marks');

// `file` is a function: the config folder is not known yet when the server is set up.
export function createPendingMarks(file) {
  const refused = new Map(); // key → the `at` of the mark that was refused
  async function read() {
    const { value, problem } = await readChecked(file(), problemOf);
    if (problem) throw new Error(problem);
    return value?.marks ?? {};
  }

  // A broken file is set aside, never overwritten: its marks can still be read by hand.
  const change = (edit) => locked(file(), async (save) => {
    const { value, problem } = await readChecked(file(), problemOf);
    if (problem) {
      await fs.rename(file(), path.join(path.dirname(file()), `pending-marks.broken-${Date.now()}.json`));
      console.log(`[roadmaps] ${problem}; it was set aside`);
    }
    const marks = { ...value?.marks };
    if (edit(marks)) await save(file(), JSON.stringify({ version: 1, marks }, null, 2) + '\n');
  });

  const keyOf = (account, roadmap, node) => JSON.stringify([...account, roadmap, node]);

  const keep = (account, roadmap, node, entry, at) => change((marks) => { marks[keyOf(account, roadmap, node)] = { entry, at }; return true; });

  // Drops the marks of a node up to `at`: a later one still has to be sent.
  async function drop(account, roadmap, node, at) {
    const key = keyOf(account, roadmap, node);
    const old = (m) => m && Date.parse(m.at) <= Date.parse(at);
    if (!old((await read().catch(() => ({})))[key])) return;
    await change((marks) => old(marks[key]) && delete marks[key]);
  }

  const newer = (entry, at) => !!entry && Date.parse(entry.at) > Date.parse(at);

  // What the service said about a roadmap, with the waiting marks over it.
  async function over(account, roadmap, nodes) {
    const out = { ...nodes };
    for (const [key, { entry, at }] of Object.entries(await read().catch(() => ({})))) {
      const [endpoint, username, rid, node] = JSON.parse(key);
      if (endpoint !== account[0] || username !== account[1] || rid !== roadmap || newer(out[node], at)) continue;
      if (entry) out[node] = entry;
      else delete out[node];
    }
    return out;
  }

  // Sends what waits for this account. `store` is the plain one, without `over`.
  // → [{roadmap, node, message}], the marks refused this time. Any other error stops the round.
  async function send(account, store) {
    const out = [];
    for (const [key, { entry, at }] of Object.entries(await read())) {
      const [endpoint, username, roadmap, node] = JSON.parse(key);
      if (endpoint !== account[0] || username !== account[1] || refused.get(key) === at) continue;
      try {
        const stored = (await store.getProgress(roadmap))[node];
        // A service from 1.5.0 on compares the times itself, cleared marks included.
        if (!newer(stored, at)) await store.setProgress(roadmap, node, entry, { at, keepNewer: true });
      } catch (e) {
        if (!REFUSED.includes(e?.code)) throw e;
        refused.set(key, at);
        out.push({ roadmap, node, message: String(e.message ?? e) });
        continue;
      }
      await drop(account, roadmap, node, at);
    }
    return out;
  }

  const waiting = async (account) => Object.entries(await read()).some(([key, { at }]) => { const k = JSON.parse(key); return refused.get(key) !== at && k[0] === account[0] && k[1] === account[1]; });

  return { keep, drop, over, send, waiting };
}
