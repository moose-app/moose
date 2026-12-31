-- Questions to other teams' agents whose answer comes after the run (docs/design/031): one row per task still waited for.
CREATE TABLE a2a_tasks (
  tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), '0')
    CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  id uuid PRIMARY KEY,
  -- The agent's name in the configuration, and the task's id there.
  agent text NOT NULL,
  task_id text NOT NULL,
  -- The Slack thread, and the request in it to go on with: ids only (PeerThread, src/peers/contract.ts).
  thread jsonb NOT NULL,
  lang text NOT NULL CHECK (lang IN ('en', 'zh')),
  deadline_at timestamptz NOT NULL,
  next_check_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz
);
CREATE INDEX a2a_tasks_due ON a2a_tasks (next_check_at) WHERE ended_at IS NULL;
CREATE INDEX a2a_tasks_ended ON a2a_tasks (ended_at) WHERE ended_at IS NOT NULL;
