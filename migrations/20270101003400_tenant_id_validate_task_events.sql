-- A large table, on its own: a rerun does not read it again.
ALTER TABLE task_events VALIDATE CONSTRAINT task_events_tenant_id_check;
