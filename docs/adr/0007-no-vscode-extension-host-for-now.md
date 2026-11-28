# No VS Code extension host, for now

The IDE does not run VS Code extensions. A host that runs them, with the dbt
extension (`dbtLabsInc.dbt` on Open VSX) as the first target, was researched
and shelved because of its size. This page keeps what the research found so it
does not have to be redone.

Verified: 2026-11-29, against `dbtLabsInc.dbt` 0.129.1 on open-vsx.org and the
VS Code extension host protocol sources (`extHost.protocol.ts`).

## What a host would take

A VS Code extension calls an API object that lives in a separate node process,
the extension host. That process forwards each call to the editor side (the
"main thread"). Its protocol has 90 `MainThread*Shape` interfaces and 566
methods; an extension of dbt's size uses about 170 of them.

| option | estimated effort to dbt parity | why not |
|---|---|---|
| Our own `vscode` API shim | 16-22 weeks | The public API is about 21,500 lines of typings and keeps growing. |
| **VS Code's MIT extension host plus our own main thread** | **10-14 weeks** | The best fit, but too large today. The protocol changes between VS Code releases, so a pinned version costs about a week per quarter to keep up. |
| Theia `plugin-ext` | 20+ weeks | EPL-2.0 or GPL-2.0 licence, and about 30 `@theia/*` packages plus Monaco. |
| openvscode-server or code-server in a tab | 1-2 weeks | Full parity, but it is a second IDE in an iframe, not this one. |
| CodinGame `monaco-vscode-api` | 8-12 weeks | Needs Monaco beside CodeMirror, and its services cannot be unloaded, which defeats an on/off toggle. |

The biggest known shortcut, if this is picked up again: extension language
features (hover, completion, definition, diagnostics) can be served to the
browser as a virtual language server over the existing `/api/lsp` websocket, so
the current CodeMirror LSP client, Problems and Outline show them with no new
UI. Start with a one-week spike that boots the host, loads dbt and logs every
main-thread call it makes.

## What the dbt extension needs

- A node host and VS Code `^1.100.0`; stable API only, no proposed API, no
  `authentication` provider, no custom editors.
- Activates on `onLanguage:sql` or a `dbt_project.yml` in the workspace.
- 50 commands, 18 settings, 4 tree views, 3 webview views, 4 TextMate grammars
  (3 injected into `source.sql`), a `dbt` task type and problem matcher.
- Five React webviews (query results, lineage, docs, compare, an AI wizard)
  exchanging 78 message types. These are the most expensive part.
- The language server is not bundled: the extension downloads the dbt engine
  from `public.cdn.getdbt.com` and runs `dbt lsp` over a TCP port. There is no
  musl (Alpine) build.

## Registry and licence constraints

- **Open VSX only.** The Microsoft Marketplace terms limit its extensions to
  Microsoft products. Open VSX has a search API (`/api/-/search`) and per-version
  download links, rate limited to under 3 requests per second on the free tier.
- **dbt's licence allows other hosts but forbids circumventing** its connections
  to dbt's services (section 3.2): telemetry, feature flags and `dbt login` must
  keep working, and the extension must not be bundled or patched. The user
  installs it from Open VSX themselves.

## Revisit when

A need appears that only a VS Code extension can fill and the language server
path (`/api/lsp`) cannot. Running `dbt lsp` directly as a language server is the
cheaper route to dbt editing features and should be tried first.
