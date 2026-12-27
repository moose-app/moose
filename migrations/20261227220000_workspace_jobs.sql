-- Coding and review jobs (docs/design/019 §2), behind the WorkspaceJobs contract.
CREATE TABLE workspace_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Age order: rows of one transaction share their timestamps.
  seq bigint GENERATED ALWAYS AS IDENTITY,
  idempotency_key text NOT NULL UNIQUE,
  session_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('code', 'review')),
  spec jsonb NOT NULL,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
  attempts int NOT NULL DEFAULT 0,
  epoch int NOT NULL DEFAULT 0,
  runner_id text,
  lease_expires_at timestamptz,
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX workspace_jobs_active ON workspace_jobs (session_id, kind) WHERE state IN ('queued', 'running');
CREATE INDEX workspace_jobs_claimable ON workspace_jobs (kind, seq) WHERE state IN ('queued', 'running');
CREATE INDEX workspace_jobs_session ON workspace_jobs (session_id, seq);
