---
title: Learner search (server side)
covers: which module owns collecting, ranking and embeddings for the search over exercises, roadmaps and skills; keyword search versus meaning search; the vector cache and what makes an item be sent again; retries and states; the saved copies of roadmaps and of other hosts' exercises; exactly what text leaves the host and what is stripped first; the learnerSearch settings; known limits
verified: 2027-01-01
---

# Learner search (server side)

One search over exercises, roadmap topics and skills, answered by two GET routes.
With sync on, keyword search also covers the exercises of the other synced hosts.
Meaning search covers them only with [its own setting](#meaning-search-on-the-other-hosts), off by default.
Both take `q` (cut at 300 characters) and an optional `kind`, and answer 403 while
`exercises.enabled` is off.

| | `/api/learner-search` | `/api/learner-search/meaning` |
|---|---|---|
| finds | typed words, prefixes, typos, aliases, linked items | items whose text means something close |
| needs | nothing; never waits on a network | an embeddings endpoint in the settings |
| returns | at most 30 results | at most 10, plus a `state` |
| sends out | nothing to the embeddings service | item text and the typed query |

They are separate so that a slow or broken service cannot delay keyword results.

Two more routes serve the Settings section, under the same 403 rule:

- `GET /api/learner-search/status` only looks. It answers `off`, `waiting` (set up,
  some items not prepared yet), `building`, `unavailable` with a reason, or `ready`,
  and never sends anything or starts a build. `ready` means every vector is saved,
  not that the key still works.
- `POST /api/learner-search/test` sends the fixed word `hello` with the saved
  settings and answers `{ ok, reason }`. A refused key, an unknown model and an
  unreachable address have different reasons. It skips the query cache and the
  pause after a failure.

## Files

| file | owns |
|---|---|
| `server/learner-search.mjs` | both routes, collecting items, links and prerequisites between them, the saved copies, cleaning text before it is sent, the meaning cut-off |
| `server/learner-search-rank.mjs` | keyword ranking and `ALIAS_GROUPS`; pure functions, no files, no network |
| `server/learner-search-embed.mjs` | the embeddings client, retries, the vector cache, the per-model table `MODELS` |
| `server/learner-search-fleet.mjs` | meaning search on the other hosts: sending this host's vectors, deleting them, reading and matching the others' |
| `cloud/progress-sync/vectors.mjs` | the sync service's side of it (1.8.0 or newer) |
| `server/learner-search-key.mjs` | which address the saved API key may be sent to |
| `src/components/server/SearchSettings.svelte` | the "Search by meaning" section of the Settings tab |
| `server/learner-search-text.mjs` | the short text form for agents: joining both answers, the size budget |
| `runSearch()` in `server/learner-cli.mjs` | `gh-md-editor search` |
| `roadmapSource()` in `server/roadmaps.mjs` | loads roadmaps with each node's state, and says whether that load calls the sync service |
| `fleetSource()` in `server/progress-sync.mjs` | loads the other hosts' exercises, each with its address there |
| `server/index.mjs` | mounts the routes, holds the setting defaults |

Collected items are reused for 2 s, so a change on disk shows up in a search
about 2 s later. An exercise brings its lesson card, readme and entry file (the
first 100,000 characters of each file). Without a readme, the instructions in the entry
file's top comment ([when it has any](exercises.md#the-entry-file)) are searched as the
readme, and the code below them is not searched. One on another host brings only what its
sync row holds: name, topic, summary, principle, pattern and tags, not readme or code.
Its `open` is `{ type: 'remote', host, id, url }`, and it is never `next`.

## Keyword search

BM25 over weighted fields: the title counts most, readme and code least. An item
also gets 0.3 of the score of its best linked neighbour, so a topic can appear
because an exercise built on it matched; its `why` then holds `via`.
`exactMatch: false` means no single item holds every meaningful typed word. A word
found only through a similar spelling does not count as held, so a search with a
typo is a weak match even when its first row is the right one.

An item is **focused** when its short fields (title, aliases, tags, principle,
pattern, summary, blurb, topic, topic title) together hold every meaningful typed word, or 30
neighbouring words of one long field (about, task, readme, code, roadmap) do.
Words scattered through a long text do not count.

Order: focused rows, then other rows that are not `weaker`, then `weaker` rows,
by score inside each. `byRank()` decides it for rows and for `groupOrder`.

A similar spelling (`similarSpelling()`) is tried only when nothing in the index holds
the typed word, starts with it, or is an alias of it. It allows one edit, or two from
seven letters up; a different first letter costs one more, unless the first two
letters are swapped. It affects the order, never `exactMatch`.
Singular and plural always find each other, reported as `how: prefix`.

| field | meaning |
|---|---|
| `weaker` | some item is focused; this one is not, is not linked to a focused one, and scores under half (`CLOSE_SCORE`) of the best focused score. Never true when no item is focused |
| `groupOrder` | `exercises`, `topics`, `skills` by best row; exercises first on a tie |
| `total` | matches before the cap of 30 |
| `next` | when the best match is done or is not an exercise: one exercise that links directly to it, in progress first, never one still waiting on another prerequisite |
| `displayTitle`, `summary` | on exercises, what the exercise home shows; `title` stays the folder name |
| `why.snippet` | one line without markdown; a match in code says only "Found in the starter code" |

`exerciseTitle()` in `server/exercise-prompt.mjs` is the only rule for the readable
title. `src/lib/exercises-home.svelte.ts` re-exports it as `titleOf`, so the home
and the search always agree.

**An exercise's name comes first.** `typedName` and `nameMatchOf` in
`server/learner-search-rank.mjs` decide whether the query is a name: the title, the
folder name, `set/NN-name`, a path, a pasted exercise link, or the `ex:` id that
`brief` and `focus` print. Case, hyphens and a missing number do not matter.

| field | what it says |
|---|---|
| `nameMatch` (answer and row) | the query names an item; those rows come first and are never `weaker` |
| `nameBy` (row) | `title` or `folder`; the page shows the folder name only for `folder` |
| `outsideFilter` (row) | the `kind` filter leaves this row out, and it is shown because its name matches |
| `noSuchName` (answer) | the query looks like a folder name and nothing has it. Null while this host's exercises are missing or something is still loading |

How the page shows these fields is in
[the search page](exercises.md#the-search-page).

## Meaning search

The endpoint must speak the OpenAI embeddings format: the server POSTs to
`<endpoint>/embeddings`. It must be `https://`, or `http://` on this machine, with
no login or query in the URL. Redirects are refused.

| `state` | when |
|---|---|
| `off` | no endpoint, or `learnerSearch.enabled` is false |
| `building` | some items have no vector yet; a background build is running |
| `ready` | every item has a vector; `results` can still be empty |
| `unavailable` | the endpoint is not allowed, the last build failed, or this query failed |

An empty `q` starts the build without searching.

**Cut-off.** `learnerSearch.minScore` wins, then the model's own value in
`MODELS`. A model with neither uses 0.25 or, from 20 items up, the mean score
plus 1.5 standard deviations if that is higher. The Gemini value (0.68) was chosen
on six queries, so treat it as a starting point.

**Retries.** They apply to the build only; a query is tried once, for up to 4 s.

| build failure | tried again |
|---|---|
| 429 | 5 times |
| no answer in 10 s, network failure, 5xx | 2 times |
| any other status, such as a refused key or unknown model | never |

Waits start at 1 s and double, or follow `Retry-After`, up to 60 s. Finished
batches are kept. After a failed build, no new one starts for 30 s unless the
key changes.

The service's own error text is never shown or logged, because it can repeat the
key. `reason` is always one of our own sentences.

## Meaning search on the other hosts

`learnerSearch.otherHosts`, off by default. It needs sync, meaning search and a sync
service of 1.8.0 or newer. Each host makes the vectors of its own exercises and sends
them to the sync service. The searching host reads them and compares them with the query
on its own machine. Every host that should be found needs the setting, and the same model.

- **Sending** follows a good sync upload, and only when something changed. An exercise
  made here for another host is left out. With an older service nothing is sent.
- **Reading:** the list first, then only the hosts that changed. The saved copy is
  `other-hosts-vectors-<hash>.json`, refreshed like [the others](#the-saved-copies).
- **Deleted exercises** are not found: a vector counts only while the sync service still
  lists its exercise.
- **Cut-off:** for a model without a `minScore`, the mean is taken over the local and the
  other hosts' scores together.
- **`notCovering`** names each host left out and why: it sent nothing, uses another model
  or vector size, or could not be read. The text form says `not covering beta`, and the
  search page says it below the results. The learning map's own search does not say it.
- **Switched off:** the next sync deletes this host's vectors from the service.
  `vectors-sent-*.json` in the cache folder records that there is something to delete; without
  that file nothing is asked.

**Switch this setting off before you switch sync off.** With sync off nothing can be
deleted, so the vectors stay on the service. They also stay when the cache folder is
cleared first. Removing the host from the sync service always deletes them.

## Search for agents

`gh-md-editor search <words> [--kind a,b] [--host name] [--limit N] [--budget N] [--json]` prints
one line per hit. An exercise gets the row described in
[exercise rows](exercises.md#the-row-and-the-link-agents-get). Any other hit gets its
kind, state, title, place and an id for `brief --node`, then open prerequisites. Kinds are `exercise`, `topic`,
`milestone`, `roadmap` and `skill`. A folder called `search` is served with
`gh-md-editor ./search`.

- **Which server:** the one whose folder holds the working folder, nearest first.
  If none does, any running server answers and the first line names its folder.
  `serversToAsk()` decides, for `brief` too.
- **Same ranking:** it asks that server's two routes. With none, it runs the
  same modules over the working folder; meaning search then uses saved vectors
  only and never sends the items.
- **Extra lines:** `weaker matches:` stands before the first weaker hit, and the
  best hit can end in `| next <path> <state>`.
- **Size:** `--budget` (default 600) counts tokens as chars / 3.6, `--limit`
  defaults to 10, and the text says how many hits were left out. Anything but a
  whole number from 1 up is bad usage (400 on the route).
- **Other hosts:** their exercises are found with or without a running server, from
  the saved copy. Such a line ends in `on host alpha` and the address there. The text
  says so when they may be missing, or out of date: the last refresh failed or the
  copy is over 5 minutes old.
- **The `hosts:` line** (`server/fleet-hosts.mjs`) names every synced host with its last
  report, and says when the sync service did not answer. `--json` has it as `fleet`.
  With sync off there is no line and no key. A running server too old to send the list
  is named as the reason.
- **`--host name`** shows only exercises on that host, because nothing else belongs to
  one. An exercise made here for another host is on both.
- **Waiting:** meaning hits get 1.5 s. The command waits up to 3 s for the sync service,
  also when there is a saved copy to refresh. The two routes do not wait for a refresh.
- **Saved copy:** `other-hosts-<hash>.json`. Until it exists, the `exercises-<hash>.json`
  of an older version is read; it has no report times.
- **Exit codes:** 0 with or without hits, 2 bad usage or an unknown host, 3 `exercises.enabled` off.

`GET /api/learner-search?q=&format=text[&kind=&host=&limit=&budget=]` answers the same text;
an unknown `host` gets 400.

## The vector cache

`~/.cache/gh-md-editor/learner-search/vectors-<id>.jsonl` (`GH_MD_EDITOR_HOME`
moves the folder), mode 600. Each line is a hash of the sent text and its
vector, never the text. The last 100 query vectors are kept in memory only.

| change | sent again |
|---|---|
| the cleaned text of one item | that item |
| endpoint, model, vector size or text format | everything, into another file |
| the service starts returning another vector size | everything |
| progress, prerequisites, tags, readme or code | nothing: they are not part of the sent text |
| the API key | nothing |

Changing the cleaning rules or a model's `document` format changes the sent text,
so it also sends the affected items again. Unused vectors stay in the file until
it holds at least 2,000.

## The saved copies

With sync on, roadmaps and the other hosts' exercises come from the sync service, and
a search must not wait for it. The server keeps the last loaded roadmaps and states in
`roadmaps-<hash>.json` and the exercises in `other-hosts-<hash>.json`, in the same
folder, mode 600; the hash is of the sync account. A search uses the copies at once
and starts a refresh when the last one began over 60 s ago.

The first three fields list names: `roadmaps`, `other computers`, and in `missing`
also `exercises`, when this host's own could not be read.

| field | meaning |
|---|---|
| `missing` | not searched: no copy yet, normal for the first search on a new host |
| `stale` | searched from the copy, and the last refresh failed |
| `old` | searched from a copy over 5 minutes old whose refresh has not failed; for the command, which asks only once. The page ignores it |
| `loading` | `true` while a load runs for something that has no copy yet |
| `refreshing` | `true` while a load runs for something that was searched from its copy |

The page asks the same words again until `loading` and `refreshing` are both false, so
nobody has to type twice. It shows a loading notice only for `loading`.

With sync off, roadmaps are read from the local folder, other hosts are not searched
and nothing is copied.

## What leaves the host

Meaning search sends nothing until `learnerSearch.endpoint` is set. After that, these go to that
endpoint and nowhere else:

- **For every item of this host, and every roadmap item:** its title (for an exercise, the folder name), and those it
  has of topic, summary, principle, pattern, blurb, about and aliases
  (`SENT_FIELDS`).
- **For every search:** the typed query, cleaned by the same rules.
- **With each request:** the model name, the vector size and the API key.

Readme text, code, tags, item ids and progress are not sent. Nor is any text of an
exercise on another host, because `scrubber()` does not know that host's project
names. Opening the search
box may be enough to send the items, because an empty `q` starts the build. With
`learnerSearch.otherHosts` on, a sync upload starts it too.

**With `learnerSearch.otherHosts` on, the sync service also gets** the model name, the
vector size, the text format and, for each exercise of this host, its id, its vector and a hash of the cleaned
text. It never gets the text or the query. The hash is keyed with the sync login, so it
confirms no guess. A vector can: someone who reads the service and has the same model
can check whether a text they guess matches.

`scrubber()` first removes or replaces URLs, email addresses, IPv4 addresses,
file paths, names of common file types, and project names. A project name is the
served folder's name, the folder that holds an exercise's `tmp` or
`teaching-exercises`, or a lesson's `origin.project`.

**This is not anonymisation.** A client or person named in free text is removed
only when that name is one of those project names and longer than two
characters. If "Acme" appears in a summary and no project is called Acme, "Acme"
is sent. Do not set an endpoint you would not trust with the summaries.

## Settings

Read only from the user's `settings.json`, never from a workspace.

| key | default | meaning |
|---|---|---|
| `learnerSearch.enabled` | `true` | `false` turns meaning search off; keyword search stays |
| `learnerSearch.endpoint` | empty | base URL of the service; empty means off |
| `learnerSearch.model` | `gemini-embedding-2` | sent as `model`; also picks the row in `MODELS` |
| `learnerSearch.apiKey` | empty | sent as a bearer token; the page only gets `learnerSearch.apiKeySet` |
| `learnerSearch.otherHosts` | `false` | `true` shares exercise vectors through the sync service, see [above](#meaning-search-on-the-other-hosts) |
| `learnerSearch.minScore` | `null` | overrides the cut-off |
| `learnerSearch.dimensions` | `null` | overrides the vector size |

**The key stays with the address it was entered for.** `learner-search-key.json`, next
to `settings.json`, keeps a hash of the key and the origin of its endpoint. When
the endpoint moves to another origin, through a route or by hand, the key is not
sent: the state is `unavailable` with `needsKey` until the key is entered again in
Settings. Moving back to the old origin works at once. A key that has no record
yet is tied to the endpoint of its first use, or to the old endpoint when a route
changes it. One gap follows: a key written into the file by hand and never used
has no old address to compare with.

The key is plain text in `settings.json`, so opening that file in the editor shows
it. See [settings secrets](server-http-surface.md#secrets-in-settingsjson).
