#!/usr/bin/env bash
# Refuses a server file that uses a name nothing defines. server/ ships
# unbundled and svelte-check does not read it, so such a name only fails when
# a reader reaches that line. Other type errors are expected and ignored, and
# so are the two node globals tsc does not know without node's own types.
set -uo pipefail
cd "$(dirname "$0")/.."

out="$(node node_modules/typescript/bin/tsc --noEmit --allowJs --checkJs --skipLibCheck \
  --target esnext --module nodenext --moduleResolution nodenext $(git ls-files 'server/*.mjs') 2>&1)"

# Plain JavaScript always gives tsc something to say here, so silence or a
# crash means the check did not run, not that the files are clean.
grep -q '^server/.*error TS' <<< "$out" || { echo "the server name check did not run:"; printf '%s\n' "$out" | tail -5; exit 1; }

missing="$(printf '%s\n' "$out" | grep -E '^server/.*error TS(2304|2305|2552|2724|18004):' | grep -vE "'(set|clear)Immediate'" || true)"
[ -z "$missing" ] || { printf '%s\n' "$missing"; echo "server files use names that are not defined"; exit 1; }
echo "every name the server files use is defined"
