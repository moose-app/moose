-- Who asked for the job, as runs.asked_by: they may cancel it. Null for one that nobody asked for, or of an older Pod:
-- only an admin may (docs/design/033-session-log.md §6).
ALTER TABLE workspace_jobs ADD COLUMN asked_by text;
