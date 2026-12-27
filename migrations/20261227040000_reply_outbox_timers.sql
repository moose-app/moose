-- The reply outbox and timers (docs/design/019 §1). session_id has no foreign key: sessions are another change's table.
CREATE TABLE reply_outbox (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  idempotency_key text NOT NULL UNIQUE,
  session_id text NOT NULL,
  target jsonb NOT NULL,
  body jsonb NOT NULL,
  skip text,
  state text NOT NULL CHECK (state IN ('pending', 'sending', 'sent', 'skipped', 'unknown', 'failed')),
  attempts int NOT NULL DEFAULT 0,
  -- The lease: epoch rises with each claim.
  epoch int NOT NULL DEFAULT 0,
  holder text,
  expires_at timestamptz,
  retry_at timestamptz,
  -- Sticky once a claim ends with no outcome.
  maybe_sent boolean NOT NULL DEFAULT false,
  receipt jsonb,
  error text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX reply_outbox_due ON reply_outbox (seq) WHERE state IN ('pending', 'sending');
CREATE INDEX reply_outbox_session ON reply_outbox (session_id, seq);

CREATE TABLE timers (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  key text NOT NULL UNIQUE,
  session_id text NOT NULL,
  due_at timestamptz NOT NULL,
  purpose text NOT NULL,
  data jsonb NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'fired', 'expired', 'cancelled'))
);
CREATE INDEX timers_due ON timers (due_at) WHERE state = 'pending';
CREATE INDEX timers_session ON timers (session_id) WHERE state = 'pending';
