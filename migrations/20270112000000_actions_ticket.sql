-- docs/design/034-platform-boundaries.md §5: an action that is recorded only (`shadow`), one that waits for its ticket,
-- and when the queue's worker takes an action next. One table per file (migrations/README.md).
ALTER TABLE actions
  DROP CONSTRAINT actions_state_check,
  ADD CONSTRAINT actions_state_check CHECK (state IN ('shadow', 'pending', 'approved', 'rejected', 'expired', 'void', 'executing', 'waiting', 'succeeded', 'failed', 'unknown')) NOT VALID,
  -- tickets.id
  ADD COLUMN ticket_id uuid,
  ADD COLUMN due_at timestamptz;
