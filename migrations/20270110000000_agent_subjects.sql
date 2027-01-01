-- Several conclusions about one thing (docs/design/034-platform-boundaries.md §4): what an agent keeps of them.
CREATE TABLE agent_subjects (
  tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), '0')
    CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  agent text NOT NULL,
  -- A hash, for a triage of the alert's firing.
  subject text NOT NULL,
  -- {asked, concluded, event} of the conclusion asked for last and of the one that concluded last; `event`, a key, only
  -- if it matches the agent's filter.
  asked_last jsonb,
  concluded_last jsonb,
  -- The event of asked_last, if it has one: {event, team, keys}.
  given jsonb,
  -- The key of the delivery, also of its timer: it waits while either is open. And how many there were.
  delivery text,
  deliveries int NOT NULL DEFAULT 0,
  -- A run ended with a result.
  ended boolean NOT NULL DEFAULT false,
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (agent, subject)
);
CREATE INDEX agent_subjects_changed ON agent_subjects (changed_at);

-- Answers that a person rated as wrong, by the name their events give them.
CREATE TABLE wrong_answers (
  tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), '0')
    CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  answer text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
