#!/bin/sh
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

# Dhanya: merge upstream Zen (zen-browser/desktop, branch dev) into the current
# branch. Adds the `upstream` remote if it's missing, fetches, merges, and lists
# conflicts, flagging the ones in files Dhanya changes. Never pushes.
#
#   npm run update:upstream
#   DHANYA_UPSTREAM_BRANCH=dev DHANYA_UPSTREAM_URL=... sh scripts/dhanya-update-upstream.sh
#
# See src/zen/engines/backends/cef/UPDATING.md.

set -eu

URL="${DHANYA_UPSTREAM_URL:-https://github.com/zen-browser/desktop.git}"
BRANCH="${DHANYA_UPSTREAM_BRANCH:-dev}"

cd "$(git rev-parse --show-toplevel)"

if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "dhanya-update-upstream: commit your tracked changes first." >&2
  exit 1
fi

if ! git remote get-url upstream >/dev/null 2>&1; then
  echo "dhanya-update-upstream: adding remote upstream -> $URL"
  git remote add upstream "$URL"
fi

ff_version() {
  node -e 'const s=JSON.parse(require("fs").readFileSync("surfer.json","utf8"));console.log(s.version.version)'
}

before_ff="$(ff_version)"
before_head="$(git rev-parse HEAD)"

echo "dhanya-update-upstream: fetching upstream/$BRANCH"
git fetch upstream "$BRANCH"

if git merge-base --is-ancestor "upstream/$BRANCH" HEAD; then
  echo "dhanya-update-upstream: already up to date with upstream/$BRANCH"
  exit 0
fi

echo "dhanya-update-upstream: merging upstream/$BRANCH into $(git rev-parse --abbrev-ref HEAD)"
if git merge --no-edit "upstream/$BRANCH"; then
  merged=1
else
  merged=0
fi

conflicts="$(git diff --name-only --diff-filter=U)"
if [ "$merged" = 0 ] && [ -z "$conflicts" ]; then
  echo "dhanya-update-upstream: git merge failed without conflicts; see above." >&2
  exit 1
fi

if [ -n "$conflicts" ]; then
  echo
  echo "Conflicts (resolve, then: git add <files> && git commit):"
  for f in $conflicts; do
    # Our side of the conflict, i.e. the Dhanya branch.
    if git show ":2:$f" 2>/dev/null | grep -qi dhanya; then
      echo "  DHANYA  $f    (has Dhanya changes: keep the '# dhanya' blocks)"
    else
      echo "          $f"
    fi
  done
  echo
  echo "To give up on this merge: git merge --abort"
  exit 1
fi

after_ff="$(ff_version)"
echo
echo "Merged upstream/$BRANCH: $(git rev-list --count "$before_head..HEAD") new commits."
if [ "$before_ff" != "$after_ff" ]; then
  echo "Firefox base changed: $before_ff -> $after_ff. Next:"
  echo "  npm run download   # new Firefox source (and the pinned CEF, if needed)"
  echo "  npm run import"
  echo "  npm run build"
else
  echo "Firefox base unchanged ($after_ff). Next: npm run import && npm run build"
fi
echo "Nothing was pushed."
