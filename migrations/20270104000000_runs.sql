-- Agent runs that an inbox event started (docs/design/033-session-log.md). What a run was told and found is in its
-- session's log; this row says who holds it and how it ended, and has no content.
CREATE TABLE runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), '0')
    CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  -- The event and the run's name there, so that an event handled again finds the same run.
  origin text NOT NULL UNIQUE,
  event_id uuid,
  -- The session keys it was asked under. Its entries go through the first.
  keys text[] NOT NULL CHECK (keys <> '{}'),
  work text NOT NULL CHECK (work IN ('chat', 'triage')),
  route text NOT NULL,
  phase text,
  state text NOT NULL CHECK (state IN ('queued', 'running', 'waiting', 'done', 'budget_exhausted', 'failed', 'cancelled')),
  -- Rises each time a Pod takes the run: an earlier holder's writes are refused.
  epoch int NOT NULL DEFAULT 1,
  -- The person who asked; null for an alert.
  asked_by text,
  asked_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ended_at timestamptz
);
CREATE INDEX runs_open ON runs (created_at) WHERE state IN ('queued', 'running', 'waiting');
CREATE INDEX runs_event ON runs (event_id) WHERE event_id IS NOT NULL;
CREATE INDEX runs_created ON runs (created_at);
CREATE INDEX runs_ended ON runs (ended_at);
