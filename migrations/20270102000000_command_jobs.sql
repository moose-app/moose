-- docs/design/030-pr-commands.md: `ask` runs as a job of its own kind. Old Pods never write it.
ALTER TABLE workspace_jobs
  DROP CONSTRAINT workspace_jobs_kind_check,
  ADD CONSTRAINT workspace_jobs_kind_check CHECK (kind IN ('code', 'review', 'command'));
