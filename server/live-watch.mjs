// Tells open pages what changed, so that they do not have to ask.
//
// A page names what it shows as topics ("file:src/a.ts", "folder:src",
// "git:.") over its event socket. Each topic is checked once however many
// pages show it, and a page hears only that the answer moved, never the answer.
// A topic no visible page shows is not checked at all.
//
// There are no file watchers on purpose. They miss changes on bind mounts and
// network folders, fail once the inotify limit is used up, and a recursive one
// would take in node_modules. Looking at the few files and folders on screen
// costs a handful of stat calls and behaves the same everywhere.

import { createHash } from 'node:crypto';

const MAX_TOPICS = 2000; // per page
const BEAT_MS = 4000;    // lets a page notice a connection that died silently

export const hashOf = (text) => createHash('sha1').update(text).digest('base64url').slice(0, 16);

// Runs a route handler and returns what it would have answered.
export async function answerOf(handler) {
  let status = 0;
  let body = '';
  const res = {
    headersSent: false,
    writeHead(code) { status = code; this.headersSent = true; return this; },
    setHeader() {},
    on() { return this; },
    once() { return this; },
    off() { return this; },
    end(text = '') { body = String(text); },
  };
  await handler(res);
  return { status, body };
}

// `kinds`: { [kind]: { every: ms | (topic) => ms, check: async (rest, topic) => string } }
// `check` returns a short text that differs whenever the page should look again.
export function createLiveWatch({ kinds }) {
  const topics = new Map(); // key -> { key, sig, pages, timer, running, again }
  const pages = new Map();  // socket -> Set of keys

  const send = (ws, changed) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ t: 'live', changed }));
  };

  function kindOf(key) {
    const at = key.indexOf(':');
    const name = at < 0 ? key : key.slice(0, at);
    return Object.hasOwn(kinds, name) ? { kind: kinds[name], rest: at < 0 ? '' : key.slice(at + 1) } : null;
  }

  async function look(topic) {
    if (topic.running) { topic.again = true; return; }
    clearTimeout(topic.timer);
    topic.running = true;
    const { kind, rest } = kindOf(topic.key);
    let sig;
    try { sig = await kind.check(rest, topic); } catch (e) { sig = `error:${e?.code ?? e?.message ?? e}`; }
    topic.running = false;
    if (topics.get(topic.key) !== topic) return; // nobody shows it any more
    if (sig !== topic.sig) {
      topic.sig = sig;
      for (const ws of topic.pages) send(ws, { [topic.key]: sig });
    }
    if (topic.again) { topic.again = false; return look(topic); }
    // The wait starts when the check ends, so a slow one never piles up.
    const every = typeof kind.every === 'function' ? kind.every(topic) : kind.every;
    topic.timer = setTimeout(() => void look(topic), every);
    topic.timer.unref();
  }

  function drop(ws, key) {
    const topic = topics.get(key);
    if (!topic) return;
    topic.pages.delete(ws);
    if (topic.pages.size) return;
    clearTimeout(topic.timer);
    topics.delete(key);
  }

  // The whole list each time; an empty one is what a hidden page sends.
  function show(ws, asked) {
    const next = new Set(asked.filter((k) => typeof k === 'string' && k.length < 4096 && kindOf(k)).slice(0, MAX_TOPICS));
    const before = pages.get(ws) ?? new Set();
    pages.set(ws, next);
    for (const key of before) if (!next.has(key)) drop(ws, key);
    // Always answered, so the page knows this connection is alive. The state
    // of a topic already checked for another page comes with the answer.
    const known = {};
    for (const key of next) {
      const topic = topics.get(key);
      if (!topic) {
        const made = { key, sig: null, pages: new Set([ws]), timer: null, running: false, again: false };
        topics.set(key, made);
        void look(made);
      } else {
        topic.pages.add(ws);
        if (before.has(key)) continue;
        if (topic.sig !== null) known[key] = topic.sig;
        void look(topic); // that state may be one interval old
      }
    }
    send(ws, known);
  }

  const beat = setInterval(() => {
    for (const [ws, keys] of pages) if (keys.size) send(ws, {});
  }, BEAT_MS);
  beat.unref();

  return {
    connect(ws) {
      pages.set(ws, new Set());
      ws.on('message', (raw) => {
        let msg;
        try { msg = JSON.parse(String(raw)); } catch { return; }
        if (msg?.t === 'show' && Array.isArray(msg.topics)) show(ws, msg.topics);
      });
      ws.on('close', () => {
        for (const key of pages.get(ws) ?? []) drop(ws, key);
        pages.delete(ws);
      });
    },
    // Something changed right now: check every topic of this kind at once.
    poke(kind) {
      for (const topic of topics.values()) if (topic.key === kind || topic.key.startsWith(`${kind}:`)) void look(topic);
    },
    size: () => topics.size,
  };
}
