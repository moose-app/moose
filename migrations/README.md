# Database migrations

One file per change: `<yyyymmddhhmmss>_<name>.sql` (UTC). The schema lives here; `node dist/index.js migrate` runs
[node-pg-migrate](https://github.com/salsita/node-pg-migrate), which applies the files the database does not have, in
name order, each in its own transaction, and records them in `schema_migrations`. Up only: undo with a new file. See
[docs/database.md](../docs/database.md).

- A change adds its own files and never edits another's. Nothing checks an applied file again, so an edit to it
  never reaches the database. CI fails while a file of `main` is not as it was first added: edited, deleted or renamed. A repair or revert that has to change one adds the line the failed check prints, without its indent,
  `<path> <blob id, or removed>`, to `.github/migration-exceptions` in the same change. Run
  `.github/check-migrations.sh` (committed changes against `origin/main`) before you push.
- A branch merged later may carry an earlier timestamp and is still applied: do not rely on another change's files
  unless they were already merged when yours was written.
- The running version must work on the new schema (the old Pods serve during a rollout): add first, remove in a later
  release.
- A file runs inside a transaction, so no `CREATE INDEX CONCURRENTLY`.
- A statement that waits 5 s for a table lock fails the run, so that the bot's queries do not queue behind it; the Job
  retries.
- Every table has the tenant of each row ([design 029](../docs/design/029-tenant-column.md)); `test/tenant.test.ts` fails
  without it. A new table:

  ```sql
  CREATE TABLE notes (
    tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), '0')
      CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
    ...
  );
  ```
- A change to tables the bot already uses takes one table per file: a transaction that holds one table's lock while it
  waits for another's can deadlock with the bot. A file that only validates constraints may take several small tables:
  its lock stops no read or write.
