-- Tickets for faulty alert rules (docs/design/032-ticket-driven-fixes.md §9). Shadow mode: nothing is filed.

-- What the full triage said of each firing in the channels of ruleTickets.channels.
CREATE TABLE rule_firings (
  -- The name of the firing's run record. The firing's own key can be too long for an index.
  id text PRIMARY KEY,
  tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), '0')
    CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  -- As in alert_incident_members.
  firing text NOT NULL,
  -- The run record the verdict is from: another one after `triage again`.
  record text NOT NULL,
  rule_key text NOT NULL,
  base_url text NOT NULL,
  org text NOT NULL,
  -- Empty for an alert known by its text only.
  alert_id text NOT NULL,
  alert_name text NOT NULL,
  onset timestamptz NOT NULL,
  group_labels jsonb NOT NULL,
  verdict text NOT NULL,
  rule_fault text,
  -- When `triage again` asked for the newest triage; the epoch for the alert's own one.
  asked_at timestamptz NOT NULL DEFAULT to_timestamp(0),
  -- When the newest conclusion came. An older one that is saved late does not replace it.
  concluded_at timestamptz NOT NULL DEFAULT now(),
  -- A person's rating against the verdict of `record`: down, real or wrong.
  rating text,
  -- The same for each run record this firing had, null while unrated.
  ratings jsonb NOT NULL DEFAULT '{}',
  -- {outcome, reasons, checks} of the live rule's replay.
  replay jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX rule_firings_created ON rule_firings (created_at);

CREATE TABLE rule_tickets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), '0')
    CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  -- One row per qualifying firing. Later states are tickets, one live one per rule.
  state text NOT NULL CHECK (state = 'shadow'),
  rule_key text NOT NULL,
  -- rule_firings.id
  firing text NOT NULL,
  channel text NOT NULL,
  thread_ts text NOT NULL,
  record text NOT NULL,
  -- The triage's text, redacted: summary, cause, rule, actions.
  answer jsonb NOT NULL,
  -- When it is replayed next; while a replica replays it, when another may.
  due_at timestamptz NOT NULL,
  lease uuid,
  -- When the last check became possible, if that was still to come: retries count from here.
  ready_at timestamptz,
  tries int NOT NULL DEFAULT 0,
  -- Null until the replay is done.
  outcome text CHECK (outcome IN ('fires', 'does_not_fire', 'not_possible')),
  reasons text[],
  settings jsonb,
  replay jsonb,
  replayed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX rule_tickets_shadow ON rule_tickets (firing) WHERE state = 'shadow';
CREATE INDEX rule_tickets_due ON rule_tickets (due_at) WHERE outcome IS NULL;
CREATE INDEX rule_tickets_created ON rule_tickets (created_at);
