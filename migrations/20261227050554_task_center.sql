-- The task center (docs/api/tasks.openapi.yaml). A task's state is not stored: code derives it from the records.
CREATE TABLE tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- No foreign key: sessions are another change's table (as in the reply outbox).
  session_id uuid NOT NULL UNIQUE,
  -- Shown to everyone who may list tasks, as are owner, team and the next steps: no restricted content.
  title text NOT NULL,
  owner text,
  team text,
  source text NOT NULL,
  -- A person's or an agent's words; code's next step is derived, not stored.
  next_step text,
  next_step_by text CHECK (next_step_by IN ('person', 'agent')),
  -- An agent's proposal where a person wrote the next step.
  suggested_next_step text,
  cancelled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Every write to a task: who, when, before and after. Append-only.
CREATE TABLE task_events (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES tasks,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  actor text NOT NULL,
  action text NOT NULL CHECK (action IN ('create', 'note', 'next_step', 'suggest', 'cancel', 'retry')),
  before jsonb,
  after jsonb
);
CREATE INDEX task_events_task ON task_events (task_id, seq);
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'moose_app') THEN REVOKE UPDATE, DELETE ON task_events FROM moose_app; END IF;
END $$;

-- When each job runner last reached the queue.
CREATE TABLE runner_seen (
  name text PRIMARY KEY,
  seen_at timestamptz NOT NULL
);

-- A task's state reads its session's finished events.
CREATE INDEX inbox_events_finished ON inbox_events (session_id, state, created_at) WHERE state IN ('done', 'dead');
