-- Alert incidents (docs/design/006-alert-triage.md §3): the alerts one triage answers for.
CREATE TABLE alert_incidents (
  -- The incident's session. No foreign key: sessions are another change's table.
  id uuid PRIMARY KEY,
  -- O2 platform and org: alerts group only within one.
  scope text NOT NULL,
  -- The member firings the shown conclusion covers; NULL until the primary's triage ends.
  concluded jsonb,
  updates integer NOT NULL DEFAULT 0,
  closed boolean NOT NULL DEFAULT false,
  -- The primary's triage while it runs, then one caller at a time that edits the finished reply. Renewed while held.
  claimed_by text,
  claimed_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX alert_incidents_scope ON alert_incidents (scope) WHERE NOT closed;
CREATE INDEX alert_incidents_created ON alert_incidents (created_at);

CREATE TABLE alert_incident_members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id uuid NOT NULL REFERENCES alert_incidents ON DELETE CASCADE,
  firing text NOT NULL UNIQUE,
  alert jsonb NOT NULL,
  link text,
  is_primary boolean NOT NULL,
  -- The incident a person split it from: its rule never groups into that one again.
  split_from uuid,
  joined_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX alert_incident_members_incident ON alert_incident_members (incident_id);
CREATE UNIQUE INDEX alert_incident_primary ON alert_incident_members (incident_id) WHERE is_primary;
CREATE INDEX alert_incident_split ON alert_incident_members (split_from) WHERE split_from IS NOT NULL;
