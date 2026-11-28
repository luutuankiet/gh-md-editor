---
symptom: "The Outline panel shows one or two unrelated rows for a file that clearly has structure"
area: code outline
verified: 2026-11-29
---

# The outline shows one stray row for a whole file

## Symptom

You open a structured file (first seen on a dbt `schema.yml`) and the Outline
panel lists a single row such as `type: currency`, taken from some line deep in
the file, instead of the file's structure. Nothing errors. Turning a language
server on or off changes nothing, which makes it look like a language server
bug when it is not one.

## Mechanism

**The outline never asks the language server.** `outlineFromState` in
`src/lib/code-outline.ts` walks the CodeMirror parse tree and keeps only the
node types listed in `KIND_BY_NODE` (function, class, and so on). A grammar
with no such node types, like YAML, yields an empty list, and an empty list
falls through to `fallbackOutline`. That fallback is a line regex for keywords
such as `type`, `class`, `const`, `def`, so any data line that happens to start
with one of those words becomes the whole outline.

JSON and YAML now have their own key-structure builders (`jsonOutline`,
`yamlOutline`) that run before the declaration walk. Any other grammar without
declaration nodes (TOML, SQL, INI dialects) still takes the fallback.

## Fix

Give the grammar its own builder in `outlineFromState`, dispatched on the parse
tree's top node name, and return its result even when it is empty so the
keyword fallback never runs for it.

## How to verify

Bundle a probe with `node_modules/.bin/esbuild` that builds an `EditorState`
with the language extension and prints `outlineFromState(state)`. A file whose
outline is one row from the middle of the file is taking the fallback.
