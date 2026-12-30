---
title: Keyboard shortcuts (server mode)
covers: the gh-md-editor.keybindings setting and its entry shape, the cross-OS mod key and the mac field, how entries from several settings files add up, the when-clause subset, where the resolver lives and who reads it, live rebinding of editor keys, the Keyboard Shortcuts tab, and which keys stay fixed and why
verified: 2026-12-29
---

# Keyboard shortcuts (server mode)

Every workbench and editor shortcut in server mode comes from one table: built-in defaults, then the user's `gh-md-editor.keybindings` entries on top. The key handlers, the command palette's key column, tooltips and context-menu hints all read that table, so a rebinding shows up everywhere at once. Open **Keyboard Shortcuts** from the palette, from the link on the Settings tab, or with Ctrl+K Ctrl+S (Cmd on macOS).

## The setting

`gh-md-editor.keybindings` is an array in any settings file, in VS Code's `keybindings.json` shape:

```json
"gh-md-editor.keybindings": [
  { "key": "mod+k mod+s", "command": "workbench.action.openGlobalKeybindings" },
  { "key": "alt+f12", "command": "editor.action.revealDefinition", "when": "editorTextFocus" },
  { "key": "ctrl+alt+shift+f", "mac": "cmd+ctrl+shift+f", "command": "search.action.openNewEditor" },
  { "key": "f8", "command": "-editor.action.marker.next" }
]
```

| field | meaning |
|---|---|
| `key` | one chord, or two separated by a space (`mod+k mod+s`). Modifiers `ctrl`, `shift`, `alt`, `cmd` (aliases `meta`, `win`, `super`) and `mod` |
| `mac` | optional; on macOS it replaces `key` |
| `command` | a command id. A leading `-` removes the matching earlier rules for that command (matched by `key` and `when` when those are given) |
| `when` | optional condition, see below |
| `args` | passed to the command's runner |

**`mod` is the cross-OS key.** It means Cmd on macOS and Ctrl everywhere else, including ChromeOS, so one entry synced between a Mac and a Linux or ChromeOS machine lands on each machine's primary modifier. `ctrl` and `cmd` are literal. Use `mac` when the two platforms need different chords rather than different modifiers: the Search Editor default is `ctrl+alt+shift+f` with `mac: cmd+ctrl+shift+f`, because `mod+ctrl+shift+f` would collapse to Ctrl+Shift+F on Linux, which is Quick Open.

The recorder in the Keyboard Shortcuts tab writes the same way: on macOS a pressed Cmd is saved as `mod` and a physical Ctrl stays `ctrl`; elsewhere Ctrl is saved as `mod`.

Matching uses the physical key (`event.code`), so macOS Option combinations still match (Option+Z types `Ω` but matches `alt+z`).

## Layering across files

Most settings replace each other by file. This one adds up instead: the server concatenates the arrays in file order (VS Code's user `settings.json`, then `~/.config/gh-md-editor/settings.json`, then the workspace's `.vscode/settings.json`), in the settings loader in `server/index.mjs` (search `KEYBINDINGS_KEY`). The browser puts the defaults first and the merged entries after, and **the last matching rule wins**, as in VS Code. So a binding synced through VS Code and a host-local one both apply.

The Keyboard Shortcuts tab only writes `~/.config/gh-md-editor/settings.json`. Its Source column names the file each user rule came from. Remove drops a user entry from that file when it is one; for a default or another file's entry it appends a `-command` entry instead. Reset drops every entry for that command from that file.

## The `when` subset

Operators `!`, `&&`, `||`, `==`, `!=` and parentheses. An unknown key is false, and a clause that does not parse is false, so a typo disables one rule instead of breaking the table.

| key | true when |
|---|---|
| `editorTextFocus` / `editorFocus` | focus is in a code editor's text / anywhere in a code editor |
| `terminalFocus` | focus is in a terminal |
| `explorerFocus`, `filesExplorerFocus` | focus is in the file tree |
| `inputFocus` | focus is in an input, textarea or contenteditable |
| `searchViewletFocus` | focus is in the Search sidebar |
| `panelFocus` | focus is in the bottom panel, or the last pointer press landed there |
| `searchEditorActive` | the active tab is a Search Editor |
| `isMac`, `isLinux`, `isWindows` | the platform, after the override below |

For checking how a synced entry resolves on the other OS, set `localStorage['gmd:kb-platform']` to `mac` or `other` and reload; delete it to go back to detection.

## Where it lives

- `src/lib/keybindings.svelte.ts`: the defaults (`DEFAULTS`), parsing, labels (`label`, `labelSuffix`), the `when` evaluator, `resolve` for the window key handler, `matches` for components with their own key handlers, recording and conflict checks, and `rebindableKeymap` for CodeMirror.
- `src/components/App-server.svelte`: the window capture-phase key handler (`onKey`) and the runners for workbench commands (`registerCommands`).
- `src/components/server/KeybindingsTab.svelte`: the table, the recorder, conflict and reserved-chord warnings.
- Editor keys: `CodeTab.svelte` (definition, peek, references, format, next and previous change), `src/lib/lsp/features.ts` (quick fix, rename, problems, server format) and `src/lib/editor-core.ts` (expand and shrink selection, select all occurrences) build their keymaps with `rebindableKeymap(handlers, precedence)`. It sits in a CodeMirror compartment that rebuilds on `gmd:settings-changed`, so a rebinding reaches open editors without a reload. A command with no rule left binds no key.

## Grow and shrink selection

| platform | grow / shrink | left to CodeMirror |
|---|---|---|
| macOS | Ctrl+Cmd+Shift+Right / Left | Cmd+Shift+Right / Left to the line end / start, Option+Shift+Right / Left by word |
| Linux, ChromeOS, Windows | Ctrl+Alt+Shift+Right / Left, also Alt+Shift+Right / Left | Ctrl+Shift+Right / Left by word |

- **The second pair is the way out on GNOME.** Its default settings bind Ctrl+Alt+Shift+Left / Right to moving the window one workspace over (`move-to-workspace-left` and `-right` in `org.gnome.desktop.wm.keybindings`), so the browser may never see those keys. ChromeOS has no arrow key in its own shortcut table (Chromium's `ash/public/cpp/accelerators.h`).
- **The second pair covers CodeMirror's** select-by-syntax keys, so `shrinkSelection` always takes the key, even with nothing to shrink.
- **Every caret grows** (`growSelection` in `src/lib/expand-selection.ts`). A caret whose next step would swallow another one waits while any other can grow. Shrink restores whole selections, and does nothing once the selection was changed by hand.
- **Cmd/Ctrl+Shift+End** selects to the end of the document from the main caret only; one selection is CodeMirror's design there.
- The Markdown editor binds the same keys itself, in `src/components/Editor.svelte`; change both places together.

## What stays fixed, and why

- **CodeMirror's stock keymaps** (default, history, search, fold, completion), Escape handling and Tab indent. They are not in the table and cannot be rebound here.
- **Terminal keys.** While a terminal has focus the shell owns plain Ctrl and Alt chords (Ctrl+L clears, Ctrl+B is the tmux prefix, Alt+key is Meta), so `onKey` returns early for them before the table is consulted; only Cmd chords, Shift-augmented Ctrl chords and the panel keys stay with the workbench. xterm's own key handler in `TerminalView.svelte` (find, word jumps) runs inside the terminal and does not read the table, except for `editor.action.toggleWordWrap`: there it switches the wrap of the terminal or the chat (`src/lib/term-wrap.svelte.ts`), not the editor tab's.
- **Pane-local keys** in the inline peek, the diff and merge tabs, the Search Editor's own save and open keys, the Search sidebar's input keys, and Alt+X inline references in a code tab. Their hints stay literal.
- **Browser mode** (the frozen GitHub Pages app and its markdown editor) does not use the table.
