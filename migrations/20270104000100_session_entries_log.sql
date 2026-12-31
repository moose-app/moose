-- The session log (docs/design/033-session-log.md §2). Nothing wrote to the table before, so the indexes are built at once.
ALTER TABLE session_entries
  ADD COLUMN run_id uuid,
  -- Made from the source's own id: what is delivered twice is written once.
  ADD COLUMN dedupe_key text,
  -- For the run's own code; never returned to a reader. json: jsonb refuses \u0000, which logs contain.
  ADD COLUMN data json,
  -- When what it belongs to was asked. A deletion removes what was asked before it.
  ADD COLUMN asked_at timestamptz;
CREATE UNIQUE INDEX session_entries_dedupe ON session_entries (dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX session_entries_run ON session_entries (run_id, seq) WHERE run_id IS NOT NULL;
