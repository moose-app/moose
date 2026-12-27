-- Production action proposals, their approvals and the audit log (docs/actions.md).
CREATE TABLE actions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- The parameters and who asked: fixed at creation (the trigger below); an approval is of their hash.
  type text NOT NULL CHECK (type = 'restart_deployment'),
  cluster text NOT NULL,
  namespace text NOT NULL,
  name text NOT NULL,
  params_hash text NOT NULL,
  service text NOT NULL,
  environment text NOT NULL,
  requester text NOT NULL,
  reason text NOT NULL,
  evidence jsonb NOT NULL,
  channel text NOT NULL,
  thread_ts text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  -- What happens to it.
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'approved', 'rejected', 'expired', 'void', 'executing', 'succeeded', 'failed', 'unknown')),
  card_ts text,
  card_claimed_at timestamptz,
  approver text,
  decided_at timestamptz,
  executor text
);

-- The target lock: one action on a resource runs at a time, and an unknown result holds it until a person resolves it.
CREATE UNIQUE INDEX actions_target_lock ON actions (cluster, namespace, name) WHERE state IN ('executing', 'unknown');
CREATE INDEX actions_target ON actions (cluster, namespace, name) WHERE state IN ('pending', 'approved', 'executing', 'unknown');

CREATE FUNCTION actions_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.type, NEW.cluster, NEW.namespace, NEW.name, NEW.params_hash, NEW.service, NEW.environment, NEW.requester, NEW.reason, NEW.evidence, NEW.channel, NEW.thread_ts, NEW.created_at, NEW.expires_at)
     IS DISTINCT FROM
     (OLD.id, OLD.type, OLD.cluster, OLD.namespace, OLD.name, OLD.params_hash, OLD.service, OLD.environment, OLD.requester, OLD.reason, OLD.evidence, OLD.channel, OLD.thread_ts, OLD.created_at, OLD.expires_at) THEN
    RAISE EXCEPTION 'the parameters of an action cannot change';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER actions_fixed BEFORE UPDATE ON actions FOR EACH ROW EXECUTE FUNCTION actions_fixed();

-- Every step of every action. Append-only: written in the step's own transaction, so no step happens unrecorded.
CREATE TABLE action_audit (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  action_id uuid NOT NULL REFERENCES actions,
  event text NOT NULL,
  actor text NOT NULL,
  requester text NOT NULL,
  approver text,
  self_approved boolean,
  type text NOT NULL,
  cluster text NOT NULL,
  service text NOT NULL,
  namespace text NOT NULL,
  name text NOT NULL,
  params_hash text NOT NULL,
  evidence jsonb NOT NULL,
  detail text
);
CREATE INDEX action_audit_action ON action_audit (action_id, seq);

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'moose_app') THEN
    REVOKE UPDATE, DELETE ON action_audit FROM moose_app;
    REVOKE DELETE ON actions FROM moose_app;
  END IF;
END $$;
