-- The event inbox and the one-worker-per-session lease (docs/design/019 §1, src/store/inbox.ts).
CREATE TABLE inbox_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Arrival order: a session's events run oldest first.
  seq bigint GENERATED ALWAYS AS IDENTITY,
  source text NOT NULL,
  dedupe_key text NOT NULL,
  session_id text NOT NULL,
  kind text NOT NULL,
  -- json, not jsonb, which refuses \u0000 in a string.
  payload json NOT NULL,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'claimed', 'done', 'dead')),
  attempts integer NOT NULL DEFAULT 0,
  -- A retry waits until then.
  not_before timestamptz,
  -- The lease that claimed it.
  epoch bigint,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (source, dedupe_key)
);
CREATE INDEX inbox_events_open ON inbox_events (session_id, seq) WHERE state IN ('queued', 'claimed');
CREATE INDEX inbox_events_dead ON inbox_events (created_at) WHERE state = 'dead';

-- One row per session that had an event or a run; the epoch only rises, so rows stay.
CREATE TABLE session_leases (
  session_id text PRIMARY KEY,
  epoch bigint NOT NULL DEFAULT 0,
  held boolean NOT NULL DEFAULT false,
  holder text,
  expires_at timestamptz
);
