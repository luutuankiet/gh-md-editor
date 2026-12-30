// Word wrap of the terminal and of the chat, each remembered in this browser.
//
// A terminal program wraps to the width it is told, so "no wrap" means telling
// it a wide one and scrolling sideways (VS Code's "Toggle Size to Content
// Width"). Not an editor tab's setting: terminals wrap unless told otherwise,
// and their ids do not outlive the server, so there is no tab to hang it on.

/** Columns a terminal gets while word wrap is off, if the panel has fewer. */
export const NO_WRAP_COLS = 200;

export type TermKind = 'terminal' | 'chat';

const keyOf = (kind: TermKind) => `ghmd.${kind}.wrap`;

function load(kind: TermKind): boolean {
  try { return localStorage.getItem(keyOf(kind)) !== 'off'; } catch { return true; }
}

const wraps = $state<Record<TermKind, boolean>>({ terminal: load('terminal'), chat: load('chat') });

export const termWraps = (kind: TermKind) => wraps[kind];

export function toggleTermWrap(kind: TermKind) {
  wraps[kind] = !wraps[kind];
  try { localStorage.setItem(keyOf(kind), wraps[kind] ? 'on' : 'off'); } catch { /* private mode */ }
}

// Fires only in the other tabs of this browser.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    for (const kind of ['terminal', 'chat'] as const) if (e.key === keyOf(kind)) wraps[kind] = e.newValue !== 'off';
  });
}
