#!/bin/sh
# Fails if a migration the base has was changed, deleted or renamed (migrations/README.md): a database that applied it
# never reads it again. Compares commits, not the working tree.
# Usage: .github/check-migrations.sh [base]   (default origin/main)
set -eu
changed=$(git diff --no-renames --name-status --diff-filter=a "${1:-origin/main}...HEAD" -- 'migrations/*.sql')
[ -z "$changed" ] && exit 0
echo "Released migrations must not change. Restore these and add a new file instead:" >&2
echo "$changed" >&2
exit 1
