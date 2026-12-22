# The skill map is learner data, with a starter copy in the package

The skill map (domain, area, skill) is stored per learner, next to their
roadmaps: in the sync service when sync is on, in the local roadmap folder when
it is off. `server/skill-map.json` is only a starter, shown until the learner or
an agent first changes the map.

Verified: 2026-12-22, against `server/roadmaps.mjs` and
`cloud/progress-sync/roadmaps.mjs`.

## Why not keep it in the package

It was a JSON file compiled into the page and read by the server, so changing
one skill took a release, and every learner shared one person's map. Roadmaps,
marks and links were already per learner; the map was the only part that was not.

## Why a separate route in the service

The service has `GET`/`PUT /v1/skill-map` and still refuses the id `skills`
under `/v1/roadmaps`. IDE versions before 0.140.0 add their own `skills` entry
to whatever that list returns, so a stored one would appear twice on hosts that
have not updated. Inside the IDE server there is no such history, so there the
map is the roadmap `skills` and takes the same PUT and PATCH as any other.

## Consequences

- Skill ids stay permanent. Marks and lesson cards point at them, and a learner's
  saved copy does not follow later changes to the starter.
- Improving the starter reaches only learners who have not changed their map.
- A service older than 1.3.0 answers 404 for the route, which reads the same as
  "no map saved yet": the starter shows, and only a save reports the old service.
