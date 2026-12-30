-- A large table, on its own: a rerun does not read it again.
ALTER TABLE session_entries VALIDATE CONSTRAINT session_entries_tenant_id_check;
