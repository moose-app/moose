-- The checks after a restart (docs/actions.md): one row per action proposed while actions.verify is on.
CREATE TABLE action_follow_ups (
  action_id uuid PRIMARY KEY REFERENCES actions,
  -- The alert the restart is for, as its message named it; null: none to check.
  alert jsonb,
  -- Checks done: 2 ends them.
  checks int NOT NULL DEFAULT 0,
  -- What the last check saw: a change since is what gets a message.
  state jsonb,
  -- A claim, so one replica checks at a time and a failed one is tried again.
  next_try_at timestamptz,
  tries int NOT NULL DEFAULT 0
);
CREATE INDEX action_follow_ups_due ON action_follow_ups (next_try_at) WHERE checks < 2;
