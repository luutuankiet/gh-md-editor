// Tells the reader's other hosts to look at the sync service now, instead of at their next
// turn. The call is an empty POST to <Open URL>/api/pomodoro/look: it carries no name, token
// or timer. Nothing waits for it and nothing is tried again, since every host also asks by
// itself.
import { promises as fs } from 'node:fs';
import path from 'node:path';

const LOOK_PATH = '/api/pomodoro/look';
const CALL_MS = 2000;
const LIST_AGE_MS = 24 * 3_600_000; // reading the fleet costs the service many reads
const RETRY_LIST_MS = 3_600_000;

const isLoopback = (name) => /(^|\.)localhost$/.test(name) || /^127\./.test(name) || name === '[::1]';

// The origin only: an Open URL may hold a path, a query or a sign-in, which stay here.
// A localhost address would reach this machine and not the other one.
export function originOf(openUrl) {
  let url;
  try { url = new URL(openUrl); } catch { return null; }
  return ['http:', 'https:'].includes(url.protocol) && !isLoopback(url.hostname) ? url.origin : null;
}

// `service`: that of progress-sync.mjs. `file()`: where the last known hosts are kept.
export function createHostNudge({ file, service, now = Date.now, log = console.warn }) {
  let list = null; // {account, at, hosts: [{host, openUrl}]}
  let triedAt = null;
  const silent = new Set(); // hosts already reported as not answering

  const accountOf = (c) => `${c.endpoint}|${c.username}`;

  async function load() {
    list ??= await fs.readFile(file(), 'utf8').then(JSON.parse).catch(() => null);
    if (!Array.isArray(list?.hosts)) list = { account: null, at: 0, hosts: [] };
    return list;
  }

  // Takes any fleet answer the app gets.
  async function remember(c, fleet) {
    if (!Array.isArray(fleet?.hosts)) return;
    const hosts = fleet.hosts.filter((h) => h?.host && h.openUrl).map(({ host, openUrl }) => ({ host, openUrl }));
    list = { account: accountOf(c), at: now(), hosts };
    const target = file();
    const temporary = `${target}.${process.pid}.tmp`;
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await fs.writeFile(temporary, JSON.stringify(list) + '\n', { mode: 0o600 });
    await fs.rename(temporary, target);
  }

  async function callHost({ host, origin }) {
    try {
      const answer = await fetch(origin + LOOK_PATH, { method: 'POST', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(CALL_MS) });
      await answer.body?.cancel();
      silent.delete(host);
    } catch {
      if (!silent.has(host)) log(`timer: ${host} does not answer; it follows at its next turn`);
      silent.add(host);
    }
  }

  async function nudge() {
    const c = await service.config();
    if (!c.enabled || c.problem) return;
    const done = new Set([originOf(c.openUrl)]);
    const callAll = (hosts) => Promise.all(hosts.map(({ host, openUrl }) => {
      const origin = originOf(openUrl);
      if (host === c.host || origin === null || done.has(origin)) return null;
      done.add(origin);
      return callHost({ host, origin });
    }));

    const known = await load();
    const mine = known.account === accountOf(c);
    const calls = callAll(mine ? known.hosts : []);
    const isOld = !mine || now() - known.at > LIST_AGE_MS;
    if (isOld && (triedAt === null || now() - triedAt > RETRY_LIST_MS || !mine)) {
      triedAt = now();
      const fleet = await service.call(c, 'GET', '/v1/fleet');
      await remember(c, fleet);
      await callAll(list.hosts);
    }
    await calls;
  }

  return { remember: (c, fleet) => remember(c, fleet).catch(() => {}), nudge: () => nudge().catch(() => {}) };
}
