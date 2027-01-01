---
title: What the teach-ide extension shares with this repo
summary: which files and data formats the VS Code extension teach-ide copied from here, and what to update there when one of them changes
verified: 2027-01-01
---

# What the teach-ide extension shares with this repo

[teach-ide](https://github.com/luutuankiet/teach-ide) is a VS Code and VSCodium
extension plus a Claude Code plugin. It grew out of this repo's server mode and
brings the exercises, grading and chat pane to a desktop editor. It is a separate
repo with its own releases, and not the extension in `vscode/` here.

**Nothing keeps the two in step.** There is no shared package and no check in CI.
Both programs also read and write the same files on one machine, so a format
changed only here can break the extension without an error.

## When you change something here

1. Look for it in the tables below.
2. In the tables, a **copy** or a **format** has to change in both repos. A
   **counterpart** is separate code for the same feature: decide whether the
   change makes sense in a desktop editor.
3. Make the change in teach-ide too, or open an issue there that links the commit.
4. Changed a format? Keep reading the old form. People update the two programs at
   different times.

## Copies: keep them identical

| here | in teach-ide |
|---|---|
| `server/exercise-scan.mjs` | `extension/src/lib/exercise-scan.mjs` |
| `server/exercise-attempts.mjs` | `extension/src/lib/exercise-attempts.mjs` |
| `server/skill-map.json` | `plugin/skills/teach-ide/scripts/skill-map.json` |

With both repos cloned side by side, no output means they match:

```sh
for f in exercise-scan exercise-attempts; do
  diff server/$f.mjs ../teach-ide/extension/src/lib/$f.mjs
done
diff server/skill-map.json ../teach-ide/plugin/skills/teach-ide/scripts/skill-map.json
```

## Formats: both programs use these

| what | owned here by | used in teach-ide by |
|---|---|---|
| exercise folder layout | `server/exercise-scan.mjs` | `extension/src/exercises.ts`, `plugin/skills/teach-ide/` |
| `.grade/attempts.jsonl` | `server/exercise-attempts.mjs`, `server/exercises.mjs` | `extension/src/exercises.ts`, `plugin/skills/teach-ide/scripts/learner-core.mjs` |
| `.grade/prompt.md`, and the grader's last JSON line with `verdict` and `message` | `server/index.mjs` | `extension/src/grade.ts`, `extension/src/claude-args.ts` |
| `.grade/root.json` and `exercise-moves/moved.json` | `server/exercise-place.mjs` | `plugin/hooks/exercise-root.mjs`, `plugin/skills/teach-ide/scripts/exercise-place.mjs`, `plugin/skills/teach-ide/scripts/learner-core.mjs` |
| `exercises/<hash>.json` in the config folder | `server/exercise-records.mjs` | `plugin/skills/teach-ide/scripts/learner-core.mjs` |
| `roadmaps/skill-map.json` in the config folder | `server/roadmaps.mjs` | `plugin/skills/teach-ide/scripts/learner-core.mjs` |
| the settings `exercises.home` and `exercises.ignoredFolders` | `server/exercise-place.mjs`, `server/exercise-ignore.mjs` | `plugin/skills/teach-ide/scripts/exercise-place.mjs` |
| `roadmap-<id>.json` and `progress-<id>.json` in the config folder | `server/roadmaps.mjs` | `extension/src/exercises.ts`, `plugin/skills/teach-ide/scripts/teach.mjs`, `plugin/skills/teach-ide/scripts/learner-core.mjs` |
| `links.json` and `checkins.json` in `roadmaps/` in the config folder | `server/roadmaps.mjs`, `server/roadmap-copy.mjs` | not used yet |
| `GMD_GRADING` and `GMD_EXERCISE_CONTEXT`, which keep a hook from acting twice | `server/index.mjs` | `extension/src/grade.ts`, `extension/src/claude-args.ts` |

**With sync on, the files in `roadmaps/` are a copy.** `server/roadmap-copy.mjs`
writes them from the sync service's answers, so the extension can read cloud roadmaps
from disk. A change the extension writes there is not sent: it is set aside under
`roadmaps-copy/kept/` in the config folder and the cloud version returns
([how the copy works](../architecture/roadmaps.md)). Ignore names that start with a dot
in `roadmaps/`: they are locks and half-written files.

## Counterparts: same feature, separate code

| feature | here | in teach-ide |
|---|---|---|
| chat pane and its buttons | `src/components/server/ChatPanel.svelte`, `TerminalPanel.svelte`, `TerminalView.svelte` | `extension/src/pane.ts`, `extension/webview/` |
| chats that outlive the window | `server/tmux-chats.mjs` | `extension/src/tmux.ts`, `extension/src/chats.ts` |
| grading and its result | `server/index.mjs`, `src/components/server/GradeDialog.svelte` | `extension/src/grade.ts`, `extension/src/result.ts` |
| which file an exercise opens on, and its instructions | `server/exercise-entry.mjs`, `server/exercise-lesson.mjs` | `extension/src/lib/web/server/exercise-entry.mjs`, `exercise-lesson.mjs` beside it |
| exercise list | `src/components/server/ExercisesPanel.svelte` | `extension/src/tree.ts`, `extension/src/shared-exercises.ts` |
| learner brief for the agent that writes an exercise | `server/learner-cli.mjs` | `plugin/skills/teach-ide/scripts/teach.mjs`, `learner-core.mjs` |
| which folder a new exercise goes to | `server/exercise-place.mjs` | `plugin/skills/teach-ide/scripts/exercise-place.mjs` |

Not in the extension: the progress map view, sync between computers, and search
by meaning. Coaching that counts the exercises and passes of every synced computer is
left out on purpose: it is only on the roadmap there, until someone asks for it
([teach-ide issue 1](https://github.com/luutuankiet/teach-ide/issues/1)).

How each part works on this side is in
[exercises](../architecture/exercises.md) and [roadmaps](../architecture/roadmaps.md).
