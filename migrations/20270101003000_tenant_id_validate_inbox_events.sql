-- A large table, on its own: a rerun does not read it again.
ALTER TABLE inbox_events VALIDATE CONSTRAINT inbox_events_tenant_id_check;
