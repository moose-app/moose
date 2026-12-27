-- Stops, resumes and freeze exemptions (docs/write-controls.md). Append-only: this is also their audit record.
CREATE TABLE write_controls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('stop', 'resume_request', 'resume', 'exemption')),
  level text CHECK (level IN ('actions', 'writes')),
  cluster text,
  service text,
  action_type text,
  stop_id uuid REFERENCES write_controls (id),
  action_id text,
  requester text,
  actor text NOT NULL,
  reason text NOT NULL,
  -- The time of the insert, not of the transaction's start: a stop is later than every approval it waited for.
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((kind = 'stop') = (level IS NOT NULL)),
  CHECK ((kind IN ('resume_request', 'resume')) = (stop_id IS NOT NULL)),
  CHECK ((kind = 'exemption') = (action_id IS NOT NULL AND requester IS NOT NULL)),
  CHECK (kind <> 'exemption' OR actor <> requester)
);

CREATE UNIQUE INDEX write_controls_one_resume ON write_controls (stop_id) WHERE kind = 'resume';
CREATE INDEX write_controls_exemption ON write_controls (action_id) WHERE kind = 'exemption';

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'moose_app') THEN
    REVOKE UPDATE, DELETE ON write_controls FROM moose_app;
  END IF;
END $$;
