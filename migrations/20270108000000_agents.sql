-- Agents that events start (docs/design/034-platform-boundaries.md §3, §4). Their deliveries are rows of inbox_events.
CREATE TABLE agents (
  tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), '0')
    CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  name text PRIMARY KEY,
  -- When a Pod last had it in its configuration, also one where it is off.
  seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- The UTC day that the two counts are of: runs started, and deliveries dropped over maxRunsPerDay.
  day date,
  runs int NOT NULL DEFAULT 0,
  dropped int NOT NULL DEFAULT 0
);

-- The deliveries counted in agents.runs: one tried again counts once.
CREATE TABLE agent_runs (
  tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), '0')
    CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  delivery uuid PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
