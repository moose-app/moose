-- A tenant on every row, and row level security that shows a transaction only its own tenant's rows
-- (docs/design/025-tenancy.md). Only the tenant 'default' exists.
--
-- The version before this one never sets app.tenant_id: it reads and writes the default tenant through the same
-- expression. After a transaction that set it, the setting is '' on that connection, not NULL.
--
-- No table is rewritten or read: the default is not volatile, so PostgreSQL evaluates it once, here, and keeps the
-- value in the catalog; the checks are NOT VALID, which still holds for every row written from now on.

-- What the rows already there get, whatever the migration account's own settings say.
SET LOCAL app.tenant_id = 'default';

-- All locks first: a wait then holds the bot up before the work, not in the middle of it.
LOCK TABLE
  inbox_events, session_leases, reply_outbox, timers, workspace_jobs, identities, identity_accounts,
  identity_link_codes, sessions, session_keys, session_merges, session_entries, write_controls,
  gitlab_reconcile, tasks, task_events, runner_seen, actions, action_audit, alert_incidents,
  alert_incident_members, task_handovers, code_changes, incident_records, action_follow_ups, merge_reviews,
  review_findings, session_erasures
  IN ACCESS EXCLUSIVE MODE;

ALTER TABLE inbox_events
  ADD COLUMN tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'),
  ADD CONSTRAINT inbox_events_tenant_id_check CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$') NOT VALID,
  ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON inbox_events
  USING (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'))
  WITH CHECK (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'));

ALTER TABLE session_leases
  ADD COLUMN tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'),
  ADD CONSTRAINT session_leases_tenant_id_check CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$') NOT VALID,
  ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON session_leases
  USING (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'))
  WITH CHECK (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'));

ALTER TABLE reply_outbox
  ADD COLUMN tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'),
  ADD CONSTRAINT reply_outbox_tenant_id_check CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$') NOT VALID,
  ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON reply_outbox
  USING (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'))
  WITH CHECK (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'));

ALTER TABLE timers
  ADD COLUMN tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'),
  ADD CONSTRAINT timers_tenant_id_check CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$') NOT VALID,
  ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON timers
  USING (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'))
  WITH CHECK (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'));

ALTER TABLE workspace_jobs
  ADD COLUMN tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'),
  ADD CONSTRAINT workspace_jobs_tenant_id_check CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$') NOT VALID,
  ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON workspace_jobs
  USING (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'))
  WITH CHECK (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'));

ALTER TABLE identities
  ADD COLUMN tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'),
  ADD CONSTRAINT identities_tenant_id_check CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$') NOT VALID,
  ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON identities
  USING (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'))
  WITH CHECK (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'));

ALTER TABLE identity_accounts
  ADD COLUMN tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'),
  ADD CONSTRAINT identity_accounts_tenant_id_check CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$') NOT VALID,
  ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON identity_accounts
  USING (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'))
  WITH CHECK (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'));

ALTER TABLE identity_link_codes
  ADD COLUMN tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'),
  ADD CONSTRAINT identity_link_codes_tenant_id_check CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$') NOT VALID,
  ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON identity_link_codes
  USING (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'))
  WITH CHECK (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'));

ALTER TABLE sessions
  ADD COLUMN tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'),
  ADD CONSTRAINT sessions_tenant_id_check CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$') NOT VALID,
  ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON sessions
  USING (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'))
  WITH CHECK (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'));

ALTER TABLE session_keys
  ADD COLUMN tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'),
  ADD CONSTRAINT session_keys_tenant_id_check CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$') NOT VALID,
  ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON session_keys
  USING (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'))
  WITH CHECK (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'));

ALTER TABLE session_merges
  ADD COLUMN tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'),
  ADD CONSTRAINT session_merges_tenant_id_check CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$') NOT VALID,
  ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON session_merges
  USING (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'))
  WITH CHECK (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'));

ALTER TABLE session_entries
  ADD COLUMN tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'),
  ADD CONSTRAINT session_entries_tenant_id_check CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$') NOT VALID,
  ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON session_entries
  USING (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'))
  WITH CHECK (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'));

ALTER TABLE write_controls
  ADD COLUMN tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'),
  ADD CONSTRAINT write_controls_tenant_id_check CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$') NOT VALID,
  ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON write_controls
  USING (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'))
  WITH CHECK (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'));

ALTER TABLE gitlab_reconcile
  ADD COLUMN tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'),
  ADD CONSTRAINT gitlab_reconcile_tenant_id_check CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$') NOT VALID,
  ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON gitlab_reconcile
  USING (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'))
  WITH CHECK (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'));

ALTER TABLE tasks
  ADD COLUMN tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'),
  ADD CONSTRAINT tasks_tenant_id_check CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$') NOT VALID,
  ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON tasks
  USING (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'))
  WITH CHECK (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'));

ALTER TABLE task_events
  ADD COLUMN tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'),
  ADD CONSTRAINT task_events_tenant_id_check CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$') NOT VALID,
  ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON task_events
  USING (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'))
  WITH CHECK (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'));

ALTER TABLE runner_seen
  ADD COLUMN tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'),
  ADD CONSTRAINT runner_seen_tenant_id_check CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$') NOT VALID,
  ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON runner_seen
  USING (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'))
  WITH CHECK (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'));

ALTER TABLE actions
  ADD COLUMN tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'),
  ADD CONSTRAINT actions_tenant_id_check CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$') NOT VALID,
  ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON actions
  USING (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'))
  WITH CHECK (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'));

ALTER TABLE action_audit
  ADD COLUMN tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'),
  ADD CONSTRAINT action_audit_tenant_id_check CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$') NOT VALID,
  ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON action_audit
  USING (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'))
  WITH CHECK (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'));

ALTER TABLE alert_incidents
  ADD COLUMN tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'),
  ADD CONSTRAINT alert_incidents_tenant_id_check CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$') NOT VALID,
  ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON alert_incidents
  USING (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'))
  WITH CHECK (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'));

ALTER TABLE alert_incident_members
  ADD COLUMN tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'),
  ADD CONSTRAINT alert_incident_members_tenant_id_check CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$') NOT VALID,
  ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON alert_incident_members
  USING (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'))
  WITH CHECK (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'));

ALTER TABLE task_handovers
  ADD COLUMN tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'),
  ADD CONSTRAINT task_handovers_tenant_id_check CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$') NOT VALID,
  ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON task_handovers
  USING (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'))
  WITH CHECK (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'));

ALTER TABLE code_changes
  ADD COLUMN tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'),
  ADD CONSTRAINT code_changes_tenant_id_check CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$') NOT VALID,
  ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON code_changes
  USING (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'))
  WITH CHECK (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'));

ALTER TABLE incident_records
  ADD COLUMN tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'),
  ADD CONSTRAINT incident_records_tenant_id_check CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$') NOT VALID,
  ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON incident_records
  USING (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'))
  WITH CHECK (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'));

ALTER TABLE action_follow_ups
  ADD COLUMN tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'),
  ADD CONSTRAINT action_follow_ups_tenant_id_check CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$') NOT VALID,
  ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON action_follow_ups
  USING (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'))
  WITH CHECK (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'));

ALTER TABLE merge_reviews
  ADD COLUMN tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'),
  ADD CONSTRAINT merge_reviews_tenant_id_check CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$') NOT VALID,
  ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON merge_reviews
  USING (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'))
  WITH CHECK (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'));

ALTER TABLE review_findings
  ADD COLUMN tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'),
  ADD CONSTRAINT review_findings_tenant_id_check CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$') NOT VALID,
  ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON review_findings
  USING (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'))
  WITH CHECK (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'));

ALTER TABLE session_erasures
  ADD COLUMN tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'),
  ADD CONSTRAINT session_erasures_tenant_id_check CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$') NOT VALID,
  ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON session_erasures
  USING (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'))
  WITH CHECK (tenant_id = coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default'));

-- An action's tenant is fixed like its parameters. Otherwise as in 20261231000000_action_target_version.sql.
CREATE OR REPLACE FUNCTION actions_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.type, NEW.cluster, NEW.namespace, NEW.name, NEW.params_hash, NEW.service, NEW.environment, NEW.requester, NEW.reason, NEW.evidence, NEW.channel, NEW.thread_ts, NEW.created_at, NEW.expires_at)
     IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.type, OLD.cluster, OLD.namespace, OLD.name, OLD.params_hash, OLD.service, OLD.environment, OLD.requester, OLD.reason, OLD.evidence, OLD.channel, OLD.thread_ts, OLD.created_at, OLD.expires_at)
     OR (OLD.target_version IS NOT NULL AND NEW.target_version IS DISTINCT FROM OLD.target_version) THEN
    RAISE EXCEPTION 'the parameters of an action cannot change';
  END IF;
  RETURN NEW;
END $$;
