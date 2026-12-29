-- docs/design/029-tenant-column.md. One table per file: holding no other table's lock, it cannot deadlock with the bot.
ALTER TABLE session_erasures
  ADD COLUMN tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), '0'),
  ADD CONSTRAINT session_erasures_tenant_id_check CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$') NOT VALID;
