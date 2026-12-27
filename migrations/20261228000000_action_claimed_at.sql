-- When the executor took the action: one with no result for long enough is unknown (docs/actions.md).
ALTER TABLE actions ADD COLUMN claimed_at timestamptz;
