-- docs/design/023-human-approvals.md §3: an action of any type. One table per file (migrations/README.md).
ALTER TABLE actions
  DROP CONSTRAINT actions_type_check,
  ALTER COLUMN namespace DROP NOT NULL,
  ALTER COLUMN name DROP NOT NULL,
  ADD COLUMN route text,
  ADD COLUMN params jsonb,
  ADD COLUMN targets text[],
  ADD COLUMN production boolean,
  ADD COLUMN choice text,
  -- A Pod of the version before claims by cluster alone: only a restart may name one, so it never takes another type.
  ADD CONSTRAINT actions_queue_check CHECK (
    CASE WHEN type = 'restart_deployment' THEN namespace IS NOT NULL AND name IS NOT NULL ELSE cluster = '' END
  );

-- Fills a restart's columns for a Pod of the version before, which writes rows during a rollout. Only triage's
-- proposals carry evidence.
CREATE FUNCTION actions_fill() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.type = 'restart_deployment' THEN
    NEW.route := coalesce(NEW.route, CASE WHEN NEW.evidence <> '[]'::jsonb THEN 'triage' ELSE 'action' END);
    NEW.params := coalesce(NEW.params, jsonb_build_object('cluster', NEW.cluster, 'namespace', NEW.namespace, 'name', NEW.name, 'service', NEW.service, 'environment', NEW.environment));
    NEW.targets := coalesce(NEW.targets, ARRAY['cluster:' || NEW.cluster || '/' || NEW.namespace || '/' || NEW.name]);
    NEW.production := coalesce(NEW.production, NEW.environment = 'production');
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER actions_fill BEFORE INSERT ON actions FOR EACH ROW EXECUTE FUNCTION actions_fill();

UPDATE actions SET
  route = CASE WHEN evidence <> '[]'::jsonb THEN 'triage' ELSE 'action' END,
  params = jsonb_build_object('cluster', cluster, 'namespace', namespace, 'name', name, 'service', service, 'environment', environment),
  targets = ARRAY['cluster:' || cluster || '/' || namespace || '/' || name],
  production = environment = 'production';

CREATE OR REPLACE FUNCTION actions_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.type, NEW.cluster, NEW.namespace, NEW.name, NEW.params_hash, NEW.service, NEW.environment, NEW.requester, NEW.reason, NEW.evidence, NEW.channel, NEW.thread_ts, NEW.created_at, NEW.expires_at, NEW.route, NEW.params, NEW.targets, NEW.production)
     IS DISTINCT FROM
     (OLD.id, OLD.type, OLD.cluster, OLD.namespace, OLD.name, OLD.params_hash, OLD.service, OLD.environment, OLD.requester, OLD.reason, OLD.evidence, OLD.channel, OLD.thread_ts, OLD.created_at, OLD.expires_at, OLD.route, OLD.params, OLD.targets, OLD.production)
     OR (OLD.target_version IS NOT NULL AND NEW.target_version IS DISTINCT FROM OLD.target_version)
     OR (OLD.choice IS NOT NULL AND NEW.choice IS DISTINCT FROM OLD.choice) THEN
    RAISE EXCEPTION 'the parameters of an action cannot change';
  END IF;
  RETURN NEW;
END $$;

CREATE INDEX actions_targets ON actions USING gin (targets) WHERE state IN ('pending', 'approved', 'executing', 'unknown');
-- A reaction on any message asks whether it is a card.
CREATE INDEX actions_card ON actions (channel, card_ts);
