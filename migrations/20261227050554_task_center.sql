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
  action text NOT NULL CHECK (action IN ('create', 'note', 'next_step', 'suggest', 'cancel', 'retry', 'reopen')),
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

-- When each record a task's state is derived from last changed state: it orders the tasks and feeds the stream.
CREATE FUNCTION set_changed_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.changed_at := clock_timestamp();
  RETURN NEW;
END $$;
ALTER TABLE workspace_jobs ADD COLUMN changed_at timestamptz NOT NULL DEFAULT now();
CREATE TRIGGER workspace_jobs_changed BEFORE UPDATE OF state ON workspace_jobs FOR EACH ROW WHEN (OLD.state IS DISTINCT FROM NEW.state) EXECUTE FUNCTION set_changed_at();
CREATE INDEX workspace_jobs_changed_at ON workspace_jobs (changed_at);
ALTER TABLE inbox_events ADD COLUMN changed_at timestamptz NOT NULL DEFAULT now();
CREATE TRIGGER inbox_events_changed BEFORE UPDATE OF state ON inbox_events FOR EACH ROW WHEN (OLD.state IS DISTINCT FROM NEW.state) EXECUTE FUNCTION set_changed_at();
CREATE INDEX inbox_events_changed_at ON inbox_events (changed_at);
ALTER TABLE reply_outbox ADD COLUMN changed_at timestamptz NOT NULL DEFAULT now();
CREATE TRIGGER reply_outbox_changed BEFORE UPDATE OF state ON reply_outbox FOR EACH ROW WHEN (OLD.state IS DISTINCT FROM NEW.state) EXECUTE FUNCTION set_changed_at();
CREATE INDEX reply_outbox_changed_at ON reply_outbox (changed_at);
ALTER TABLE timers ADD COLUMN changed_at timestamptz NOT NULL DEFAULT now();
CREATE TRIGGER timers_changed BEFORE UPDATE OF state ON timers FOR EACH ROW WHEN (OLD.state IS DISTINCT FROM NEW.state) EXECUTE FUNCTION set_changed_at();
CREATE INDEX timers_changed_at ON timers (changed_at);
ALTER TABLE session_leases ADD COLUMN changed_at timestamptz NOT NULL DEFAULT now();
CREATE TRIGGER session_leases_changed BEFORE UPDATE OF held, epoch ON session_leases FOR EACH ROW WHEN ((OLD.held, OLD.epoch) IS DISTINCT FROM (NEW.held, NEW.epoch)) EXECUTE FUNCTION set_changed_at();
CREATE INDEX session_leases_changed_at ON session_leases (changed_at);
CREATE INDEX tasks_updated_at ON tasks (updated_at);
CREATE INDEX session_leases_expiry ON session_leases (expires_at) WHERE held;
CREATE INDEX timers_session_all ON timers (session_id);
-- A task's state reads its session's finished events.
CREATE INDEX inbox_events_finished ON inbox_events (session_id, state, changed_at) WHERE state IN ('done', 'dead');
