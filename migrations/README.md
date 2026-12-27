# Database migrations

One file per change: `<yyyymmddhhmmss>_<name>.sql` (UTC). `node dist/index.js migrate` applies the files that the
database does not have, in name order, each in its own transaction. See [docs/database.md](../docs/database.md).

- A change adds its own files and never edits another's. An applied file that changed fails the migration.
- A branch merged later may carry an earlier timestamp and is still applied: do not rely on another change's files
  unless they were already merged when yours was written.
- The running version must work on the new schema (the old Pods serve during a rollout): add first, remove in a later
  release.
- A file runs inside a transaction, so no `CREATE INDEX CONCURRENTLY`.
- A statement that waits 5 s for a table lock fails the run, so that the bot's queries do not queue behind it; the Job
  retries.
