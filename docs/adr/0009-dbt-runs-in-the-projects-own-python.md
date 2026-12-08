# dbt runs in the project's own Python, started only on request

dbt support in server mode drives dbt-core through a small Python bridge
(`server/dbt/bridge.py`) that the server starts with the project's own
interpreter (`.venv/bin/python`, `venv/bin/python`, or the Python set in the
launch settings). The editor ships no dbt, no adapter and no Fusion binary.
Nothing dbt-related runs until the user starts it.

Verified: 2026-12-09, against `server/dbt/manager.mjs` and `server/dbt/bridge.py`.

## Why the project's Python and not a bundled dbt

dbt-core, its adapter and the project's packages must match the versions the
project pins; a bundled copy would compile differently from `dbt` on the
command line. Importing dbt-core in a long-lived process keeps the parsed
manifest in memory, so a reparse after a save costs well under a second
instead of a full `dbt parse`. The price is that the bridge reads dbt-core
internals, which can move between 1.x releases; the bridge reports what it
found at startup so a mismatch shows in the dbt panel instead of failing
silently.

## Why Fusion is detected but not started

Fusion (`dbt` 2.x) is a separately licensed binary. The editor detects it and
says so, but never downloads, bundles or launches it on its own.

## Why launch settings live outside the project

The launch prefix, Python path and `.env` choice decide which command runs on
the host. They are stored under the editor's config home, keyed by the
workspace's real path, never read from the repository. A cloned repository's
`.vscode/settings.json` therefore cannot choose a command to run; the panel
lists any such keys as ignored. This follows the same rule as
[0006](0006-language-server-settings-live-outside-the-project.md).

## Consequences

- One engine per server process, since a server serves one root; there is no
  engine cap to manage.
- An engine no request has touched for 30 minutes is stopped
  (`GH_MD_EDITOR_DBT_IDLE_MIN`, 0 disables).
- Values from `.env` are redacted from every log line and API reply.
