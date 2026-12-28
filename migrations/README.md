# Database migrations

One file per change: `<yyyymmddhhmmss>_<name>.sql` (UTC). The schema lives here; `node dist/index.js migrate` runs
[node-pg-migrate](https://github.com/salsita/node-pg-migrate), which applies the files the database does not have, in
name order, each in its own transaction, and records them in `schema_migrations`. Up only: undo with a new file. See
[docs/database.md](../docs/database.md).

- A change adds its own files and never edits another's. Nothing checks an applied file again, so an edit to it
  never reaches the database.
- A branch merged later may carry an earlier timestamp and is still applied: do not rely on another change's files
  unless they were already merged when yours was written.
- The running version must work on the new schema (the old Pods serve during a rollout): add first, remove in a later
  release.
- A file runs inside a transaction, so no `CREATE INDEX CONCURRENTLY`.
- A statement that waits 5 s for a table lock fails the run, so that the bot's queries do not queue behind it; the Job
  retries.
- Every table keeps its rows' tenant ([design 025](../docs/design/025-tenancy.md)); `test/tenant.test.ts` fails
  without it. A new table, with its keys starting at `tenant_id`:

  ```sql
  CREATE TABLE notes (
    tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default')
      CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
    key text NOT NULL,
    PRIMARY KEY (tenant_id, key)
  );
  ALTER TABLE notes ENABLE ROW LEVEL SECURITY;
  CREATE POLICY tenant ON notes
    USING (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'))
    WITH CHECK (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'));
  ```
