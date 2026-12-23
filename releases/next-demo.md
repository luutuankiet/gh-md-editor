# Next: a practice space

Try the exercises without touching your own.

## New

- **`gh-md-editor demo` opens a practice space.** It has four one-minute exercises and its own small Map. A built-in checker marks the answers, so it works without an AI grader and with exercises turned off in your settings.
- **It is separate from your own work.** It runs as a second server with its own folder and settings. Nothing you do there reaches your records, your Map or your sync service.
- `gh-md-editor demo --reset` starts it over. `gh-md-editor demo --remove` stops it and deletes it.

## Good to know

- The practice server makes no request to the internet by itself. It stops after two hours with no page open, and your answers are kept.
- If the current folder has a folder named `demo`, the command still opens the practice space. Use `gh-md-editor ./demo` to serve that folder.
