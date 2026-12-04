# ty is the only Python language server

Python files get one language server: ty (`ty server`, from Astral). The
basedpyright kind was removed from the server registry and from the browser's
fallback list. Nothing replaces it.

Verified: 2026-12-04, against `LSP_KINDS` in `server/index.mjs` and `FALLBACK`
in `src/lib/lsp-control.svelte.ts`.

## Why basedpyright went

basedpyright needed workarounds in the bridge that no other server needed, and
each one was a place for the two Python servers to behave differently.

- **It ignored its exclude list.** The bridge sent the gitignored folders as
  `analysis.exclude`; measured, basedpyright still indexed every file under
  them. Only the bridge's own location filter kept them out of results.
- **It lost files for good.** A file opened before basedpyright finished its
  startup scan of the folder, then closed (an ordinary tab switch), was dropped
  from the project. From then on Find References and Rename skipped it, so a
  cross-file rename left that file's imports and calls on the old name. Waiting
  did not bring it back, nor did a `changed` file event; only a `created` event
  did. Measured on basedpyright 1.40.2. The bridge had started sending that
  event after every close, for basedpyright only.

ty handled the same cases with none of this: in the same probe, a file opened
at startup and then closed still got all its references and rename edits.

## What an old setup does now

- A remembered autostart entry for `basedpyright` is skipped quietly when the
  workspace settings are read, and dropped the next time they are written. The
  file opens with no Python server until ty is started once.
- A stored `servers.basedpyright` block and `basedpyright.*` or `python.*` keys
  in settings.json are left where they are and never read.
- `POST /api/lsp` with `kind: "basedpyright"` answers `400 unknown kind`.
- The interpreter picker no longer warns about `venv` or `venvPath` in
  `pyrightconfig.json` or `[tool.pyright]`: ty does not read those files, and ty
  ranks the interpreter the editor sends above its own config files.

## What stayed

The browser keeps every open tab's file open on its server, not only the tab
with an editor, and syncs background buffers before each request. That change
came from the same investigation but fixes stale text for every server, so it
is not tied to basedpyright.

## Considered options

**Keeping both servers** was rejected. Two servers for one language means every
Python fix is tested twice, and the basedpyright-only code paths had already
started to grow.

**Keeping basedpyright as an explicit-only server** was rejected for the same
reason: the close-and-forget workaround would still have to live in the bridge.

## Cost

Users who preferred basedpyright's stricter type checking lose it in the
editor; they can still run `basedpyright` from the terminal. A project whose
interpreter is set only in `pyrightconfig.json` has to pick it once in the
interpreter picker.
