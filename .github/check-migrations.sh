#!/bin/sh
# Fails if a migration the base has was changed, deleted or renamed (migrations/README.md): a database that applied it
# never reads it again. Compares commits, not the working tree.
# Usage: .github/check-migrations.sh [base]   (default: where HEAD left origin/main)
set -eu
cd "$(git rev-parse --show-toplevel)"
# What HEAD has of the base: what the base gained since is not missing here.
base=$(git merge-base HEAD "${1-origin/main}")
# Each migration with the commit that brought it in, and so its first content: nothing of an earlier run is needed, so a
# change that got through once keeps failing, and restoring the file passes.
log=$(git log --no-show-signature --first-parent --reverse --no-renames --diff-filter=A --name-only --format='@%H' "$base" -- 'migrations/*.sql')
# A reviewed repair or revert is a line `<path> <blob id, or removed>` in .github/migration-exceptions.
allowed=$(git show HEAD:.github/migration-exceptions 2>/dev/null || true)
changed=$(printf '%s\n' "$log" | awk '/^@/ { at = substr($0, 2); next } NF && !seen[$0]++ { print at, $0 }' |
  while read -r at file; do
    now=$(git rev-parse -q --verify "HEAD:$file" || echo removed)
    [ "$(git rev-parse "$at:$file")" = "$now" ] || printf '%s\n' "$allowed" | grep -qxF "$file $now" || echo "  $file $now"
  done)
[ -z "$changed" ] && exit 0
echo "Released migrations must not change. Restore these and add a new file instead:" >&2
echo "$changed" >&2
exit 1
