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
const QUIET_MS = 35_000;     // the server speaks every 15 s, so longer means a dead connection
const ANSWER_MS = 4000;

const topics = new Map<string, { looks: Set<Look>; sig: string | null }>();
let socket: WebSocket | null = null;
let downSince = Date.now();
let sendTimer: ReturnType<typeof setTimeout> | undefined;
let downTimer: ReturnType<typeof setTimeout> | undefined;
let quietTimer: ReturnType<typeof setTimeout> | undefined;
let reconnect: () => void = () => {};

const shown = () => document.visibilityState === 'visible';

async function run(key: string, sig: string | null) {
  const topic = topics.get(key);
  if (!topic) return;
  const results = await Promise.all([...topic.looks].map(async (look) => {
    try { return await look(sig); } catch { return false; }
  }));
  if (!results.includes(false)) return;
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
    for (const key of topics.keys()) void run(key, null);
    askWhileDown();
  }, Date.now() - downSince > LONG_DOWN_AFTER ? LONG_DOWN_MS : DOWN_MS);
}

export function follow(key: string, look: Look): () => void {
  let topic = topics.get(key);
  if (!topic) {
    topics.set(key, topic = { looks: new Set(), sig: null });
    tell();
  } else if (topic.sig !== null) {
    // The server will not repeat what it already said, so tell the newcomer.
    const sig = topic.sig;
    queueMicrotask(() => void Promise.resolve(look(sig)).catch(() => {}));
  }
  topic.looks.add(look);
  return () => {
    topic.looks.delete(look);
    if (topic.looks.size || topics.get(key) !== topic) return;
    topics.delete(key);
    tell();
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
  window.addEventListener('online', () => { if (socket) tell(); else reconnect(); });
}
