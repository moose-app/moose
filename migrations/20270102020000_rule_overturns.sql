-- A `triage again` that does not call for a ticket, for a firing that had no row in
-- rule_firings then (docs/design/032-ticket-driven-fixes.md §11). It stays beside a row made later. An older conclusion that is saved later records nothing.
CREATE TABLE rule_overturns (
  -- As rule_firings.id.
  id text PRIMARY KEY,
  tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), '0')
    CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  -- As in rule_firings; the greatest of several.
  asked_at timestamptz NOT NULL,
  concluded_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX rule_overturns_created ON rule_overturns (created_at);
