-- One row for each key of the deleted session, so that it still counts after a merge or its undo: what was asked under
-- the key before asked_at stays deleted (docs/design/033-session-log.md §8).
ALTER TABLE session_erasures
  ADD COLUMN key text,
  -- The command's event: handled again, it deletes nothing more.
  ADD COLUMN event text,
  ADD COLUMN asked_at timestamptz;
CREATE INDEX session_erasures_key ON session_erasures (key, asked_at) WHERE key IS NOT NULL;
