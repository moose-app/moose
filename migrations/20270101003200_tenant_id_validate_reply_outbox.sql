-- A large table, on its own: a rerun does not read it again.
ALTER TABLE reply_outbox VALIDATE CONSTRAINT reply_outbox_tenant_id_check;
