---
title: Terminal ownership and workspace scope
summary: where a new terminal starts, and how the panel decides which shells belong to the open workspace
verified: 2026-12-26
---

# Terminal ownership and workspace scope

One server can serve several workspaces at once, and one registry of pty sessions
serves all of them. Deciding which shells a given workspace tab may adopt is a
single predicate, and it lives in `src/components/server/TerminalPanel.svelte`:

```js
within(cwd) === (cwd === folder || cwd.startsWith(folder + '/'))
owns(t) === within(t.cwd) || (t.workspace !== undefined && within(t.workspace))
```

`within` is an exact match when `folder` is the served root.

`workspace` is set only on a shell that started in an exercise: it names the
workspace that asked for it. An exercise can live outside that workspace, and
without this field a reload would not recognise the shell and would start another.

That one function decides **four** things: adoption, activation, the `drop()`
fallback, and the `mine` fold flag. Change it in one place only — the reason the
panel previously ran commands in the wrong checkout is that these four decisions had
been made separately.

## Where a new terminal starts

| asked for by | starts in |
|---|---|
| "Open new terminal here", or any `gmd:new-terminal` event with a `cwd` | that folder |
| anything else, with an exercise file in the active tab | the folder of that one exercise, not the set or a subfolder |
| anything else | the workspace |

The panel sends the exercise as `exercise=` beside the usual `cwd=` on
`POST /api/terminals`. The server uses it when it is a folder and falls back to
`cwd` when it is gone. With `exercises.enabled` off, no exercise is ever sent.

Only a **new** shell is affected. `workbench.action.terminal.focus` (`mod+5`) and
the panel button show a shell this workspace already owns, wherever it started,
and create one only when there is none.

On a page load with the panel already open, the first shell waits for
`exerciseKnown`: the saved tabs, the file named in the link and the first settings
read. Started earlier, it would land in the workspace.

## Two properties that are deliberate

**`GET /api/terminals` is unfiltered.** Scoping is the client's job. A workspace tab
sees every session and folds the ones it does not own; foreign groups stay rendered
and folded, never hidden. Filtering server-side would make a stray session
invisible rather than merely irrelevant.

**Boot fires on first panel *reveal*, not on mount.** The panel is CSS-hidden rather
than conditionally rendered, so a mount-time boot held an unasked-for login shell
open in every tab that had ever been opened.

Never activate a session `owns()` rejects.

## Related

Layout state persists in `localStorage` under `ghmd.layout`.

The server injects `GMD_PORT` into every pty it spawns, so a shell can identify the
server it is running inside — which is what makes a server able to upgrade itself
without reading `/proc`.
