---
title: dbt support (server mode)
covers: what the opt-in dbt features do and how to turn them on, which dbt versions work, the two engines (dbt-core python bridge and Fusion), where each feature lives in the code, its HTTP routes, and the measured speed
verified: 2026-12-09
---

# dbt support (server mode)

When the workspace root is a dbt project (it holds `dbt_project.yml`), server mode offers dbt features. Nothing runs until you opt in: a choice toast asks "dbt project detected: Start dbt?", or use the **dbt** tab in the bottom panel. That one tab holds four views, picked by the segmented control in its header: **Lineage**, **Preview**, **Macro chain** and **Info**. Cmd+Up / Cmd+Down (Ctrl on Linux and Windows) raise and lower the panel from any of them.

## Using it

| feature | where | what it does |
|---|---|---|
| Start, stop, restart, deps, logs | bottom panel, **dbt** tab, **Info** view | shows versions, adapter, profile, target and node count; runs `dbt deps` when packages are missing |
| Launch settings | **dbt** tab, **Info** view, Launch form | launch prefix (for example a credential wrapper), Python or dbt path, profiles dir, target, `.env` loading, preview row limit and byte cap. Stored per workspace under `~/.config/gh-md-editor/dbt/`, never in the project |
| Compiled SQL | editor title **Compile** | split pane that recompiles unsaved text as you type; toggles for incremental, defer, target and warehouse access (`cache` by default: metadata reads are cached per session, no data is read) |
| Preview | **Query** in the model's tab bar, **Preview** in the compiled pane, **Preview CTE** list; results in the **dbt** tab, **Preview** view | runs the model, the selection or one CTE with a row limit; results grid with CSV, JSON and copy; Cancel stops the warehouse job; BigQuery dry-run guard on bytes (dbt-core only) |
| Go to definition, hover | Cmd+click or F12 on `ref`, `source`, macro calls; hover | opens the model, source YAML or macro (dispatched macros land on the implementation dbt uses); hover shows descriptions; SQL function hover outside Jinja for BigQuery, Snowflake and PostgreSQL, picked by the project's adapter type |
| Diagnostics | squiggles and the **Problems** tab | unknown ref, source or macro while typing; compile errors on save |
| Lineage | **dbt** tab, **Lineage** view; **Lineage** in the editor title opens it | graph of the open model; floating toolbar bottom right with selector, resource-type filter (default: seeds, sources, models), materialization and tags on cards, zoom, fit, reset; filter and selector persist; drag nodes, double-click to open |
| Macro chain | **dbt** tab, **Macro chain** view | macros the open model calls, recursively, with dispatch candidates in search order |

## Engines and versions

Two engines sit behind one manager (`server/dbt/manager.mjs`); the browser does not care which one runs.

- **dbt-core** through a long-lived python bridge (`server/dbt/bridge.py`) in the project's own Python (`.venv` by default). The bridge feature-detects the dbt internals it uses and reports them as `caps` in its first `ready` line, so a missing API shows up as a capability, not a crash.
- **Fusion** (dbt 2.x) through a node-owned `dbt lsp` process (`server/dbt/fusion.mjs`): hover, definition, diagnostics after save, compiled SQL of the saved file, lineage, and Preview through dbt lsp's `show` command (`fusionShow()` in `server/dbt/manager.mjs`, the same request the official dbt extension sends). Fusion Preview has no byte estimate, so no scan-size prompt, and Cancel only drops the reply. Macro chain, hover cards for the project's own macros and live compile of unsaved text are dbt-core only. Fusion's node list carries singular tests only, so generic tests are missing from its lineage.

Version matrix, run against one BigQuery project with the bridge's own target path (a small node script spawns the bridge, waits for `ready`, then compiles one model 20 times):

| engine | version | handshake and caps | compile |
|---|---|---|---|
| dbt-core | 1.10.23 | all caps true | ok, p50 14 ms |
| dbt-core | 1.11.17 | all caps true | ok, p50 14 ms |
| dbt-core | 1.12.8 | all caps true | ok, p50 8 ms |
| dbt-core | 1.12.3 (large project, about 7500 nodes) | all caps true | ok, p50 13 ms |
| Fusion | 2.0.14 | `dbt parse` finishes in 1.3 s; a project not yet ported to v2 reports its incompatibilities as errors | through `dbt lsp`, saved files only |

Older than 1.10 is not supported. There is no fallback to `dbtRunner` when a cap is missing: the bridge reports the missing cap and the feature that needs it fails with that error.

## Speed (2026-12-09)

| measure | small project (128 nodes) | large project (about 7500 nodes) | target |
|---|---|---|---|
| bridge ready, warm partial parse | 3.4 to 4.2 s | 5.6 to 6.0 s | 8 s |
| bridge ready, first full parse | 7.6 to 11.6 s | 53 s | none |
| live compile, bridge p50 | 8 to 14 ms | 13 ms | 30 ms |
| preview grid scroll, 500 rows, production build | 46 fps, worst frame 50 ms | not measured | 50 fps, 20 ms |

Compile used to cost about 50 ms on BigQuery projects that authenticate with a service-account key file: `connection_named()` released the connection after every compile, and the BigQuery adapter's `close()` builds a client (parsing the key) only to close it. The bridge now keeps its compile connection acquired; the handle stays lazy, so no warehouse call is made. Comment at the site in `_compile_text`.

## Where it lives

| area | files |
|---|---|
| manager, routes `/api/dbt/*` | `server/dbt/manager.mjs` (`status`, `info`, `logs`, `settings`, `start`, `stop`, `restart`, `deps`, `clear-cache`, `reparse`, `compile`, `show`, `graph`, `symbols`, `diagnostics`, `macro-chain`, `functions`, `lsp`) |
| dbt-core bridge | `server/dbt/bridge.py` (one JSON request per stdin line, one reply per line) |
| Fusion | `server/dbt/fusion.mjs` |
| env and secrets redaction | `server/dbt/env.mjs` |
| SQL function catalogs | `server/dbt/functions/<dialect>.json` (`bigquery`, `snowflake`, `postgres`; only the active one is read), adapter map in `server/dbt/functions.mjs`, generators `scripts/gen-sql-functions.mjs` (BigQuery) and `scripts/gen-sql-functions-dialects.mjs` |
| browser panes | `src/components/server/dbt/` (`DbtPanel`, `CompiledPane`, `PreviewPanel`, `ResultsGrid`, `LineageCanvas`, `MacroChain`) |
| browser logic | `src/lib/dbt/` (`lang.ts` checks and hover, `selector.ts`, `lineage-worker.ts`, `cte.ts`, `sqlfn.ts`, `state.svelte.ts`: a running engine's state follows the topic `dbt:<workspace>`, checked on the server every 2 s) |

Why dbt runs in the project's own Python: [ADR 0009](../adr/0009-dbt-runs-in-the-projects-own-python.md).
