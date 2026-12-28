-- What the Deployment ran at the proposal (docs/actions.md): a hash of its Pod template, set once by the executor.
-- Null: proposed before this, or never recorded.
ALTER TABLE actions ADD COLUMN target_version text;

CREATE OR REPLACE FUNCTION actions_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.type, NEW.cluster, NEW.namespace, NEW.name, NEW.params_hash, NEW.service, NEW.environment, NEW.requester, NEW.reason, NEW.evidence, NEW.channel, NEW.thread_ts, NEW.created_at, NEW.expires_at)
     IS DISTINCT FROM
     (OLD.id, OLD.type, OLD.cluster, OLD.namespace, OLD.name, OLD.params_hash, OLD.service, OLD.environment, OLD.requester, OLD.reason, OLD.evidence, OLD.channel, OLD.thread_ts, OLD.created_at, OLD.expires_at)
     OR (OLD.target_version IS NOT NULL AND NEW.target_version IS DISTINCT FROM OLD.target_version) THEN
    RAISE EXCEPTION 'the parameters of an action cannot change';
  END IF;
  RETURN NEW;
END $$;
