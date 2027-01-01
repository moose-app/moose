-- One row per key of `create_ticket` (docs/design/034 §5): a ticket's key is `<key>#<generation>` in `tickets`.
CREATE TABLE ticket_keys (
  key_hash text PRIMARY KEY,
  tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), '0')
    CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  -- Redacted, to read.
  key text NOT NULL,
  generation int NOT NULL DEFAULT 0,
  commented_at timestamptz,
  -- Since when the issue is known to be closed in a way that holds the key.
  declined_at timestamptz
);
