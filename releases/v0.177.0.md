Restore a deleted exercise unsolved, or the way you left it.

## Added

- **Two ways to restore an archived exercise.** `Restore…` now offers `Start fresh`, which puts the starting files back in place of your answer, and `As I left it`, which keeps your answer. Notes and other files you added stay in both.
- **Exercises without starting files say so.** They offer only `As I left it`, with "Your old answer is still in it". That is every exercise made before this release. `Start fresh` needs a copy of the starting files in `.grade/starter/`, saved there by whoever builds the exercise.

A restore still writes into today's folder and never overwrites anything. If the folder is already there, it stops and says so.

## Fixed

- **More files that look like secrets stay on your machine.** Names such as `gcp-credentials.json`, `my-service-account.json`, `app.env.bak`, `prod.tfvars` and password stores are no longer uploaded with an exercise. The check looks at file names only, so a password typed into `ex.py` is still uploaded.
- **"Partial" now means something is missing.** A copy was called partial when only its list of attempts was left out, which is always the case.
- **A refused restore shows the reason** on the exercise's own row too. It used to be announced to screen readers only.

## Good to know

A copy uploaded by an older version may still hold such a file. For an exercise that still exists, the next upload replaces the copy without it. For a deleted one, use `Remove from cloud…`, and change any real secret that was in it.

Copies need sync to be on. The sync service itself does not change. Update and restart the server to get this.
