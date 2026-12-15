// Opt-in teaching features: exercises, grading and chat. Everything here is
// inert until the user's settings file turns it on, so a plain editor session
// never opens the events socket's handlers to anything but settings changes.

export type TeachSettings = {
  'chat.enabled': boolean;
  'exercises.enabled': boolean;
  [key: string]: unknown;
};

export const teach = $state<{ settings: TeachSettings; loaded: boolean }>({
  settings: { 'chat.enabled': false, 'exercises.enabled': false },
  loaded: false,
});

export async function loadSettings() {
  try {
    const res = await fetch('/api/teach/settings');
    if (res.ok) teach.settings = await res.json();
  } catch {
    // Server too old or offline: features stay off.
  } finally {
    teach.loaded = true;
  }
}

// One socket per page. The server pushes {t:'effect'}, {t:'exercises'} and
// {t:'settings'}; each is re-dispatched as a window event so components stay
// decoupled from the transport. Reconnects with a capped backoff.
let started = false;
export function startEvents() {
  if (started || typeof window === 'undefined') return;
  started = true;
  let delay = 1000;
  const connect = () => {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/api/events`);
    ws.onopen = () => { delay = 1000; };
    ws.onmessage = (ev) => {
      let msg: { t?: string; kind?: string; deleted?: string[] };
      try { msg = JSON.parse(String(ev.data)); } catch { return; }
      if (msg.t === 'effect') window.dispatchEvent(new CustomEvent('gmd:effect', { detail: { kind: msg.kind } }));
      else if (msg.t === 'exercises') window.dispatchEvent(new CustomEvent('gmd:exercises', { detail: { deleted: msg.deleted ?? [] } }));
      else if (msg.t === 'settings') void loadSettings();
    };
    ws.onclose = () => {
      setTimeout(connect, delay);
      delay = Math.min(delay * 2, 30000);
    };
  };
  connect();
}

// Canvas confetti, no dependency: a burst of rectangles under gravity that
// removes its own canvas when the last piece falls off screen.
export function confetti() {
  // A hidden tab never runs animation frames, so the burst would freeze on
  // screen until the tab is shown; skip it there.
  if (typeof document === 'undefined' || document.hidden) return;
  const canvas = document.createElement('canvas');
  setTimeout(() => canvas.remove(), 6000);
  canvas.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;pointer-events:none;z-index:10000';
  const dpr = window.devicePixelRatio || 1;
  canvas.width = window.innerWidth * dpr;
  canvas.height = window.innerHeight * dpr;
  document.body.appendChild(canvas);
  const ctx = canvas.getContext('2d');
  if (!ctx) { canvas.remove(); return; }
  ctx.scale(dpr, dpr);
  const colors = ['#e58520', '#3fb950', '#58a6ff', '#d2a8ff', '#f778ba', '#ffd33d'];
  const w = window.innerWidth;
  const h = window.innerHeight;
  const pieces = Array.from({ length: 160 }, () => ({
    x: w / 2 + (Math.random() - 0.5) * w * 0.3,
    y: h * 0.35,
    vx: (Math.random() - 0.5) * 14,
    vy: -Math.random() * 14 - 4,
    size: 5 + Math.random() * 6,
    rot: Math.random() * Math.PI,
    spin: (Math.random() - 0.5) * 0.3,
    color: colors[Math.floor(Math.random() * colors.length)],
  }));
  const step = () => {
    ctx.clearRect(0, 0, w, h);
    let alive = 0;
    for (const p of pieces) {
      p.vy += 0.35;
      p.vx *= 0.99;
      p.x += p.vx;
      p.y += p.vy;
      p.rot += p.spin;
      if (p.y < h + 20) alive++;
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rot);
      ctx.fillStyle = p.color;
      ctx.fillRect(-p.size / 2, -p.size / 4, p.size, p.size / 2);
      ctx.restore();
    }
    if (alive > 0) requestAnimationFrame(step);
    else canvas.remove();
  };
  requestAnimationFrame(step);
}

// Saved chat sessions, newest first, so a closed chat can be resumed later.
export type SavedChat = { sessionId: string; exercise: string; ts: number };
const CHATS_KEY = 'ghmd.chatSessions';
export function savedChats(): SavedChat[] {
  try { return JSON.parse(localStorage.getItem(CHATS_KEY) ?? '[]'); } catch { return []; }
}
export function saveChat(c: SavedChat) {
  const list = [c, ...savedChats().filter((x) => x.sessionId !== c.sessionId)].slice(0, 50);
  try { localStorage.setItem(CHATS_KEY, JSON.stringify(list)); } catch { /* private mode */ }
  window.dispatchEvent(new CustomEvent('gmd:chats-changed'));
}

// What an exercise's folder listings show: the grader's private .grade/ folder
// is hidden, and README.md (the concept and reading links) comes first.
export function arrangeExercise<T extends { name: string }>(entries: T[]): T[] {
  return entries
    .filter((e) => e.name !== '.grade')
    .sort((a, b) => Number(b.name === 'README.md') - Number(a.name === 'README.md'));
}

// Where an exercise's breadcrumb starts: up to two folders above its topic are
// shown, never past the workspace. Returns the folder just above the first one.
export function exerciseCrumbBase(exDir: string, folder: string): string {
  const topic = exDir.split('/').slice(0, -1);
  const base = topic.slice(0, Math.max(0, topic.length - 3)).join('/');
  const inside = !folder || exDir.startsWith(`${folder}/`);
  return inside && base.length < folder.length ? folder : base;
}

export const exerciseDirOf = (p: string): string | null => {
  const m = /^(.*?(?:^|\/)teaching-exercises\/[^/]+\/[^/]+)(?:\/|$)/.exec(p);
  return m ? m[1] : null;
};
