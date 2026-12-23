Links to focus sessions now work in the terminal too.

## New

- **`gh-md-editor focus list` shows every focus session**: whether it is active or finished, the day it was made, its progress and its link.
- **`gh-md-editor focus '<id or link>'` shows one session**, active or not. Paste the link you got from `Copy link`. Put it in quotes, because a terminal drops what follows a `#`.
- **`gh-md-editor focus` prints the link of the active session**, ready to paste in a note. With `--json` it is in `link`.

## Good to know

- These commands only read. They do not start, change or delete a session.
- Only the session's id is read from a link. The address in it is never contacted, and a sign-in token in it is never printed. Printed links never hold a token.
- With no server running, the link is only the part from `#`. Put your host's address in front of it.
