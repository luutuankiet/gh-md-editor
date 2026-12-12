// A link to a file in a workspace that is already open in another tab of this
// browser is handed to that tab instead of booting a second IDE. The new tab
// asks on a BroadcastChannel; every tab showing the same folder answers with
// when it last had focus; the most recently focused one opens the file and
// the new tab closes itself.
//
// BroadcastChannel only reaches tabs of the same origin in the same browser
// profile, so two machines with the same workspace open never see each other:
// a link on one machine can only land in a tab on that machine. The browser
// will not let the receiving tab bring itself to the front, so the receiver
// marks its title instead.

const CHANNEL = 'gmd-links';
const REPLY_WINDOW_MS = 150;
const DONE_TIMEOUT_MS = 400;

export interface HandoffTarget {
  file: string;
  line: string | null;
  // The link was ?dir=: reveal a folder in the explorer, open nothing.
  dir?: boolean;
}

type Msg =
  | { t: 'claim'; from: string; folder: string }
  | { t: 'here'; to: string; id: string; focusAt: number }
  | { t: 'open'; to: string; from: string; file: string; line: string | null; dir?: boolean }
  | { t: 'done'; to: string };

const norm = (f: string) => f.replace(/\/+$/, '');
const newId = () => Math.random().toString(36).slice(2) + Date.now().toString(36);

/** Hands the link to an open tab with the same folder; true when one took it. */
export async function tryHandoff(folder: string, target: HandoffTarget): Promise<boolean> {
  if (typeof BroadcastChannel === 'undefined') return false;
  const bc = new BroadcastChannel(CHANNEL);
  const id = newId();
  const replies: { id: string; focusAt: number }[] = [];
  let onDone: (() => void) | null = null;
  bc.onmessage = (e: MessageEvent<Msg>) => {
    const m = e.data;
    if (!m || !('to' in m) || m.to !== id) return;
    if (m.t === 'here') replies.push({ id: m.id, focusAt: m.focusAt });
    else if (m.t === 'done') onDone?.();
  };
  try {
    bc.postMessage({ t: 'claim', from: id, folder: norm(folder) } satisfies Msg);
    await new Promise((r) => setTimeout(r, REPLY_WINDOW_MS));
    if (!replies.length) return false;
    const winner = replies.reduce((a, b) => (b.focusAt > a.focusAt ? b : a));
    const done = new Promise<boolean>((resolve) => {
      onDone = () => resolve(true);
      setTimeout(() => resolve(false), DONE_TIMEOUT_MS);
    });
    bc.postMessage({ t: 'open', to: winner.id, from: id, file: target.file, line: target.line, dir: target.dir } satisfies Msg);
    return await done;
  } finally {
    bc.close();
  }
}

/** Answers claims for `folder` from this tab; returns the cleanup. */
export function startHandoffResponder(folder: string, onOpen: (t: HandoffTarget) => void): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => {};
  const bc = new BroadcastChannel(CHANNEL);
  const id = newId();
  const mine = norm(folder);
  // A tab that has never had focus still answers, ranked below any that has.
  let focusAt = document.hasFocus() ? Date.now() : 0;
  const mark = () => { if (document.visibilityState === 'visible') focusAt = Date.now(); };
  window.addEventListener('focus', mark);
  document.addEventListener('visibilitychange', mark);
  bc.onmessage = (e: MessageEvent<Msg>) => {
    const m = e.data;
    if (!m) return;
    if (m.t === 'claim' && m.folder === mine) {
      bc.postMessage({ t: 'here', to: m.from, id, focusAt } satisfies Msg);
    } else if (m.t === 'open' && m.to === id) {
      onOpen({ file: m.file, line: m.line, dir: m.dir });
      bc.postMessage({ t: 'done', to: m.from } satisfies Msg);
    }
  };
  return () => {
    window.removeEventListener('focus', mark);
    document.removeEventListener('visibilitychange', mark);
    bc.close();
  };
}
