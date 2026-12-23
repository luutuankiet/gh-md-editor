# Next version

A focus session now has a link you can keep on a sticky note or in your bookmarks. Open it on Friday and you are back at that session, with its notes, progress and exercises.

## New

- **Every focus session has its own page and link.** The page shows the session's name, notes, progress and exercises. Renaming the session does not break the link.
- **Opening a link only shows the session.** The session you are working on stays active until you press `Start` or `Continue`.
- **`Copy link`** is on the session's page and in the `...` menu of the left panel. It also works over plain http, and the link never holds your access token.
- **The link works on your other hosts too**, when they share a sync service: replace the host's address and keep the part from `#focus=`. Exercises that are only on another host say so and link there.
- **Name a session when you start it.**
- **A sign-in page for servers started with `--auth`.** A browser that is not signed in gets a page asking for the token, then goes on to the address you opened.

## Changed

- **Sign-in with `--auth` lasts 90 days** and is renewed each time you open the app. Before, it could end when the browser closed. Anyone who uses that browser profile stays signed in too. Starting the server with another token ends every sign-in.
- The token leaves the address bar as soon as you are signed in.
- The left panel says `Marked done` instead of `Self-marked`.

## Good to know

- A host shares its list of exercises about 5 seconds after it starts. A session page opened on another host before that can say `Not found on any host`; press `Refresh`.
