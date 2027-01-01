---
title: Releasing
summary: the screenshots a release of the web IDE needs, where they go and how they are checked
verified: 2027-01-01
---

# Releasing

`bash scripts/ship.sh release web X.Y.Z --yes` bumps the version, builds, commits, tags, pushes and creates the GitHub release from `releases/vX.Y.Z.md`. Pushing the tag publishes to npm, which never takes the same version twice. So have the notes and pictures ready first.

## Screenshots

Every release shows its highlights in pictures, small releases too. They are the evidence that the change works.

1. **Pick the highlights.** Choose the one to three changes a user will notice most.
2. **Take a screenshot of each one** in a real browser, from the build you are about to release. Run a throwaway server on a free port, with invented data and its own config folder. Never photograph someone's real workspace.
3. **Save it** as `releases/img/vX.Y.Z/name.png`.
4. **Put it in the release notes**, beside the text about that change:

   ```markdown
   ![What the picture shows](img/vX.Y.Z/name.png)
   ```

   Keep the link relative. The release script turns it into a full link to the tagged file for the GitHub release page.
5. **Open every picture and look at it.** It must be sharp and show the change. It must not show private names, host names, paths, accounts or tokens; a shell prompt or the address bar often does.

If a release has nothing new to see, such as a server fix, show the part of the product it fixes. An existing picture is fine if it is still accurate: link it from its own version's folder.

## What the script checks

The release stops, before it changes anything, if the notes show no picture from `releases/img/` or link to one that does not exist. It cannot tell whether a picture is current or shows something private. Check that yourself.

After the release, open its GitHub page and confirm that the pictures load.
