// What this page shows, kept current by the server.
//
// `follow('file:src/a.ts', look)` runs `look` when the server says that topic
// changed. Nothing is asked while nothing changes. Only while the event socket
// is down does the page ask on a timer, and a hidden page does neither: it
// compares once when it is shown again.

type Look = (sig: string | null) => unknown; // resolves to false when it could not look: asked again

const DOWN_MS = 3000;        // how often to ask while the socket is down
const LONG_DOWN_MS = 10_000; // and once it has been down for a minute
const LONG_DOWN_AFTER = 60_000;
const RETRY_MS = 3000;
const QUIET_MS = 9_000;      // the server speaks every 4 s, so longer means a dead connection
const ANSWER_MS = 4000;
const TICK_MS = 2000;
const DOWN_READ_MS = 20_000; // a read this old while the socket is down is given up
const SLEPT_MS = 6000;       // a timer this late means the machine was asleep

// `seen`: the state the last finished look was for.
// `busy`: looks not finished yet.
type Topic = { looks: Set<Look>; sig: string | null; seen: string | null; busy: number };
const topics = new Map<string, Topic>();
let socket: WebSocket | null = null;
let downSince = Date.now();
let sendTimer: ReturnType<typeof setTimeout> | undefined;
let downTimer: ReturnType<typeof setTimeout> | undefined;
let quietTimer: ReturnType<typeof setTimeout> | undefined;
let reconnect: () => void = () => {};

const shown = () => document.visibilityState === 'visible';

// Reads still out. After a network drop they can hang for minutes without an
// error, and the browser opens only 6 connections to one host: 6 hung reads
// stop every later request of the page. So a new event socket after a lost one
// drops them all, and each is asked again on a fresh connection.
const reads = new Set<{ stop: AbortController; again: boolean }>();
let hadSocket = false;

function askReadsAgain() {
  for (const out of reads) { out.again = true; out.stop.abort(); }
}

// `fetch` for a GET whose whole answer is wanted at once.
export async function read(url: string, init: RequestInit = {}): Promise<Response> {
  for (;;) {
    const out = { stop: new AbortController(), again: false };
    reads.add(out);
    // No socket, no word that the network is back: give up, the timer asks again.
    const limit = setInterval(() => { if (!socket) out.stop.abort(); }, DOWN_READ_MS);
    try {
      const res = await fetch(url, { ...init, signal: out.stop.signal });
      const body = await res.arrayBuffer();
      return new Response(body.byteLength ? body : null, { status: res.status, statusText: res.statusText, headers: res.headers });
    } catch (e) {
      if (!out.again) throw e;
    } finally {
      clearInterval(limit);
      reads.delete(out);
    }
  }
}

async function run(key: string, sig: string | null, only?: Look) {
  const topic = topics.get(key);
  if (!topic) return;
  topic.busy++;
  const results = await Promise.all((only ? [only] : [...topic.looks]).map(async (look) => {
    try { return await look(sig); } catch { return false; }
  }));
  topic.busy--;
  if (!results.includes(false)) {
    // A slow look that ends after a newer one may have put older data back.
    const late = sig !== null && topic.sig !== sig && topic.sig !== null && topic.seen === topic.sig;
    if (late) void run(key, topic.sig);
    else if (sig !== null) topic.seen = sig;
    return;
  }
  setTimeout(() => {
    // Hidden: forget the state instead, so being shown again looks once more.
    if (!shown()) topic.sig = null;
    else if (topics.get(key) === topic && topic.sig === sig) void run(key, sig);
  }, RETRY_MS);
}

// A socket that says nothing for too long is replaced.
function expectWord(within: number) {
  clearTimeout(quietTimer);
  if (!socket || !shown() || !topics.size) return;
  quietTimer = setTimeout(() => { if (shown()) reconnect(); }, within);
}

function tell() {
  clearTimeout(sendTimer);
  sendTimer = setTimeout(() => {
    // Kept until now: a topic dropped and followed again at once is the same
    // topic to the server, which will not repeat what it said about it.
    for (const [key, topic] of topics) if (!topic.looks.size) topics.delete(key);
    if (socket?.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify({ t: 'show', topics: shown() ? [...topics.keys()] : [] }));
    expectWord(ANSWER_MS);
  }, 50);
}

function stopAsking() {
  clearTimeout(downTimer);
  downTimer = undefined;
}

function askWhileDown() {
  // Called again by every failed reconnect, which must not restart the wait.
  if (socket || !shown() || downTimer) return;
  downTimer = setTimeout(() => {
    downTimer = undefined;
    // One look at a time: more would only wait behind the one that hangs.
    for (const [key, topic] of topics) if (!topic.busy) void run(key, null);
    askWhileDown();
  }, Date.now() - downSince > LONG_DOWN_AFTER ? LONG_DOWN_MS : DOWN_MS);
}

export function follow(key: string, look: Look): () => void {
  let topic = topics.get(key);
  if (!topic) {
    topics.set(key, topic = { looks: new Set(), sig: null, seen: null, busy: 0 });
    tell();
  } else if (topic.sig !== null) {
    // The server will not repeat what it already said, so tell the newcomer.
    const sig = topic.sig;
    queueMicrotask(() => void run(key, sig, look));
  }
  topic.looks.add(look);
  return () => {
    topic.looks.delete(look);
    if (!topic.looks.size && topics.get(key) === topic) tell();
  };
}

export function liveMessage(changed: Record<string, string>) {
  expectWord(QUIET_MS);
  for (const [key, sig] of Object.entries(changed)) {
    const topic = topics.get(key);
    if (!topic || topic.sig === sig) continue;
    topic.sig = sig;
    void run(key, sig);
  }
}

export function liveSocket(ws: WebSocket | null) {
  if (ws) {
    // What was read while the socket was down is not known here: look once.
    for (const topic of topics.values()) topic.sig = null;
    socket = ws;
    if (hadSocket) askReadsAgain();
    hadSocket = true;
    stopAsking();
    tell();
    return;
  }
  if (socket) downSince = Date.now();
  socket = null;
  clearTimeout(quietTimer);
  askWhileDown();
}

// `again` drops the current socket, if any, and connects at once.
export function startLive(again: () => void) {
  reconnect = again;
  document.addEventListener('visibilitychange', () => {
    if (!shown()) { stopAsking(); clearTimeout(quietTimer); tell(); return; }
    if (socket) { tell(); return; }
    for (const key of topics.keys()) void run(key, null);
    askWhileDown();
    reconnect();
  });
  // After a sleep nothing here is known to be current, and the connection may
  // be dead without having closed: look at once and expect an answer.
  let last = Date.now();
  setInterval(() => {
    const slept = Date.now() - last > SLEPT_MS;
    last = Date.now();
    if (!slept || !shown()) return;
    for (const key of topics.keys()) void run(key, null);
    if (socket) tell(); else reconnect();
  }, TICK_MS);
  window.addEventListener('online', () => { if (socket) tell(); else reconnect(); });
}
