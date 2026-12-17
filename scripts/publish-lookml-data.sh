#!/usr/bin/env bash
# Puts a checked LookML dictionary on the data branch that installed editors download from.
# Usage: bash scripts/publish-lookml-data.sh <parameters.json> <remote url>
# The branch shares no history with main. Never forces a push: if someone else pushed first, this fails and the
# next run tries again. A token, if the remote needs one, comes from the environment variable DATA_TOKEN.
set -euo pipefail

file=$(realpath "$1")
remote=$2
branch=lookml-data

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
git init --quiet
git config user.name 'github-actions[bot]'
git config user.email '41898282+github-actions[bot]@users.noreply.github.com'
git remote add origin "$remote"
if [ -n "${DATA_TOKEN:-}" ]; then
  # Read from the environment when git asks, so the token is in no file and no command line.
  git config credential.helper '!f() { echo username=x-access-token; echo "password=$DATA_TOKEN"; }; f'
fi

found=0
git ls-remote --exit-code origin "refs/heads/$branch" >/dev/null || found=$?
case $found in
  0) git fetch --quiet --depth 1 origin "refs/heads/$branch"
     git checkout --quiet -B "$branch" FETCH_HEAD ;;
  2) git symbolic-ref HEAD "refs/heads/$branch" ;;
  *) echo "cannot read the remote (git exit code $found)" >&2; exit 1 ;;
esac

mkdir -p v1
cp "$file" v1/parameters.json
cat > README.md <<'README'
# LookML dictionary data

`v1/parameters.json` describes every LookML parameter. The LookML language server in
[gh-md-editor](https://github.com/luutuankiet/gh-md-editor) downloads it, so new parameters arrive without a new
release. A weekly workflow on the main branch writes this branch; do not edit it by hand. `v1` is the version of the
file's structure.

The text is adapted from the [Looker reference documentation](https://docs.cloud.google.com/looker/docs/reference/lookml-quick-reference)
by Google, used under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). It was shortened and reformatted, tables
were turned into lists, and some entries were rewritten by hand. Code samples are under the
[Apache 2.0 License](https://www.apache.org/licenses/LICENSE-2.0). Google does not endorse this project.
README

git add v1/parameters.json README.md
if git diff --cached --quiet; then
  echo 'nothing to publish'
  exit 0
fi
git commit --quiet -m 'data: refresh the LookML dictionary'
git push --quiet origin "HEAD:refs/heads/$branch"
echo "published $(git rev-parse --short HEAD) to $branch"
