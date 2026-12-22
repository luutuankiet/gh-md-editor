---
symptom: "The chat pane's scroll up, scroll down and jump-to-newest buttons do nothing, usually after a page reload on a long chat"
area: terminal / pty replay
verified: 2026-12-22
---

# A full-screen chat ignores the scroll buttons after a reload

## Symptom

In the CHAT panel the three round buttons at the bottom left do nothing. No error,
no input reaches Claude Code, the screen does not move. A brand-new chat works; a
long one opened in a reloaded (or newly opened) browser tab does not.

## Cause

`scrollChat()` in `src/components/server/TerminalView.svelte` picks its branch from
`term.buffer.active.type`. A full-screen program (Claude Code with `"tui": "fullscreen"`)
lives in the alternate buffer, so it gets PageUp, PageDown and Ctrl+End as keys.
Anything else scrolls xterm's own scrollback.

A reattaching page rebuilds its terminal from the server's per-session replay
buffer, which keeps only the last 200k characters. The `\e[?1049h` that switched
to the alternate screen was written once, at start, and scrolls out of that window
quickly, since every repaint adds to it. The new xterm then stays in the normal
buffer. The buttons take the scrollback branch and find no scrollback, so nothing
happens. Mouse reporting and bracketed paste are lost the same way.

## Fix

`server/index.mjs` folds the private-mode switches in each dropped slice into
`s.headModes` and adds them as a prefix to the replay (`modePrefix`). To check:
overflow the buffer, reload, and the replay should start with `\e[?1049h`.
