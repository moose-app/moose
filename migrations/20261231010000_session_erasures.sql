-- Who deleted a session's content on request (docs/database.md "Sessions"). Merges are recorded in session_merges.
CREATE TABLE session_erasures (
  id bigserial PRIMARY KEY,
  -- No foreign key: sessions are another change's table.
  session_id uuid NOT NULL,
  erased_by text NOT NULL,
  entries int NOT NULL,
  erased_at timestamptz NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'moose_app') THEN REVOKE UPDATE, DELETE ON session_erasures FROM moose_app; END IF;
END $$;
