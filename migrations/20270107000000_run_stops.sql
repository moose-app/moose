-- What a person stopped (docs/design/033-session-log.md §6). Nothing more starts for what its flow was asked before
-- asked_at; what somebody asks later in the same flow, such as a comment on its merge request, is handled as usual.
CREATE TABLE run_stops (
  tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), '0')
    CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  flow_id uuid NOT NULL,
  -- The command's event.
  event text NOT NULL,
  -- No foreign key, as in session_erasures.
  session_id uuid NOT NULL,
  stopped_by text NOT NULL,
  asked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (flow_id, event)
);

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'moose_app') THEN REVOKE UPDATE, DELETE ON run_stops FROM moose_app; END IF;
END $$;
