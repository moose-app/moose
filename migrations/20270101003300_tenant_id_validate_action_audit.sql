-- A large table, on its own: a rerun does not read it again.
ALTER TABLE action_audit VALIDATE CONSTRAINT action_audit_tenant_id_check;
