-- docs/design/029-tenant-column.md. One table per file: holding no other table's lock, it cannot deadlock with the bot.
ALTER TABLE alert_incident_members
  ADD COLUMN tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), '0'),
  ADD CONSTRAINT alert_incident_members_tenant_id_check CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$') NOT VALID;
