-- Jira issues that Moose creates without a click, each once (docs/design/032-ticket-driven-fixes.md §4), for any caller.
CREATE TABLE tickets (
  -- In the issue's label moose-ref-<id>, which finds it after a lost answer.
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), '0')
    CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  -- Whose ticket it is, and what it is about there.
  source text NOT NULL,
  -- Redacted, to read: two keys may look the same. The hash, of the key as given, tells them apart.
  key text NOT NULL,
  key_hash text NOT NULL,
  state text NOT NULL CHECK (state IN ('pending', 'creating', 'unknown', 'created', 'failed')),
  project text NOT NULL,
  issue_type text NOT NULL,
  labels text[] NOT NULL,
  -- Redacted. Emptied once nothing is left to do: Jira has it, or the next request brings its own.
  summary text NOT NULL,
  description jsonb NOT NULL,
  -- When a worker takes it next; while one has it, when another may. Null when nothing is left to do.
  due_at timestamptz,
  lease uuid,
  tries int NOT NULL DEFAULT 0,
  -- When it was asked for, or a stop last held it: Jira gets a day from here.
  since timestamptz NOT NULL DEFAULT now(),
  -- When Jira was last asked to create it. The daily limit counts these.
  called_at timestamptz,
  -- Since when an issue may exist that Moose does not know. On a pending row: search before creating.
  lost_at timestamptz,
  settled_at timestamptz,
  issue_id text,
  issue_key text,
  -- Why it waits, failed or is unknown.
  error text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX tickets_key ON tickets (source, key_hash);
CREATE INDEX tickets_due ON tickets (due_at) WHERE due_at IS NOT NULL;
