// Tells the reader's other hosts to look at the sync service now, instead of at their next
// turn. The call is an empty POST to <Open URL>/api/pomodoro/look: it carries no name, token
// or timer. Nothing waits for it and nothing is tried again, since every host also asks by
// itself.
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

const LOOK_PATH = '/api/pomodoro/look';
const CALL_MS = 2000;
// One read of the fleet costs the service one read per host and one per exercise it stores, and
// its free tier has a daily limit. So a list that names another host is trusted for a day. It is
// read earlier only when it names none, or when the service's timer names a host it lacks.
const TRUST_MS = 24 * 60 * 60_000;
// Never more often than this, also after a restart or a failure.
const READ_GAP_MS = 10 * 60_000;
// While reads keep naming no other host: the wait after the first such read, the second, and all later.
const ALONE_GAPS_MS = [READ_GAP_MS, 60 * 60_000, TRUST_MS];
// A host that was removed stays named in old timer data, so its name causes only this many reads.
const NAME_TRIES = 3;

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
  // {account, at, triedAt, names, hosts: [{host, openUrl}], missing, aloneReads}. `at`: when any fleet answer
  // was saved; `triedAt`: when this module last asked for one; `names`: all hosts, also those
  // without an Open URL; `missing`: {name: reads that did not bring it};
  // `aloneReads`: reads in a row that named no other host.
  let list = null;
  let reading = null;
  const silent = new Set(); // hosts already reported as not answering

  const accountOf = (c) => `${c.endpoint}|${c.username}`;

  const emptyList = (account = null) => ({ account, at: 0, triedAt: 0, names: [], hosts: [], missing: {}, aloneReads: 0 });
  const isWithin = (at, ms) => Math.abs(now() - at) < ms; // a time ahead of the clock ends too

  // From the file each time: another server of this machine may have written it.
  async function load(account) {
    const saved = await fs.readFile(file(), 'utf8').then(JSON.parse).catch(() => null);
    const isOlder = list?.account === saved?.account && (list?.triedAt > (saved?.triedAt ?? 0) || list?.at > saved?.at);
    if (Array.isArray(saved?.hosts) && !isOlder) {
      list = { ...emptyList(), names: saved.hosts.map((h) => h.host), ...saved };
    }
    if (list?.account !== account) list = emptyList(account);
    return list;
  }

  async function save() {
    const text = JSON.stringify(list) + '\n';
    const target = file();
    const temporary = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await fs.writeFile(temporary, text, { mode: 0o600 });
    await fs.rename(temporary, target);
  }

  const isAlone = (c) => !list.names.some((name) => name !== c.host);

  // Takes any fleet answer the app gets.
  async function remember(c, fleet) {
    if (!Array.isArray(fleet?.hosts)) return;
    const { triedAt, missing, aloneReads } = await load(accountOf(c));
    const named = fleet.hosts.filter((h) => h?.host);
    const hosts = named.filter((h) => h.openUrl).map(({ host, openUrl }) => ({ host, openUrl }));
    list = { account: accountOf(c), at: now(), triedAt, names: named.map((h) => h.host), hosts, missing, aloneReads };
    if (!isAlone(c)) list.aloneReads = 0;
    await save();
  }

  // Resolves to whether the fleet was read, after `list` holds the answer.
  function readAgain(c, gap = READ_GAP_MS) {
    if (reading || isWithin(list.triedAt, gap)) return reading ?? Promise.resolve(false);
    list.triedAt = now();
    reading = (async () => {
      await save().catch(() => {});
      await remember(c, await service.call(c, 'GET', '/v1/fleet'));
      if (isAlone(c)) {
        list.aloneReads += 1;
        await save();
      }
      return true;
    })().catch(() => false).finally(() => { reading = null; });
    return reading;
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

    const { hosts, at, aloneReads } = await load(accountOf(c));
    const calls = callAll(hosts);
    const alone = isAlone(c);
    const gap = alone && aloneReads > 0 ? ALONE_GAPS_MS[Math.min(aloneReads, ALONE_GAPS_MS.length) - 1] : READ_GAP_MS;
    if ((alone || !isWithin(at, TRUST_MS)) && await readAgain(c, gap)) await callAll(list.hosts);
    await calls;
  }

  // The service's timer names these hosts. One that is not in the list has joined since.
  async function meet(names) {
    const c = await service.config();
    if (!c.enabled || c.problem) return;
    await load(accountOf(c));
    const isNew = (name) => name !== c.host && !list.names.includes(name) && !(list.missing[name] >= NAME_TRIES);
    const joined = [...names].filter(isNew);
    if (joined.length === 0 || !await readAgain(c)) return;
    const absent = joined.filter(isNew);
    if (absent.length === 0) return;
    for (const name of absent) list.missing[name] = (list.missing[name] ?? 0) + 1;
    await save();
  }

  const quiet = (work) => (...args) => work(...args).catch(() => {});
  return { remember: quiet(remember), nudge: quiet(nudge), meet: quiet(meet) };
}
