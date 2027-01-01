-- System prompts and tool definitions as runs sent them (docs/design/033-session-log.md §3): the deployment's own text,
-- the same for many runs. json keeps the order of the keys, on which the provider's prompt cache depends.
CREATE TABLE run_prompts (
  hash text PRIMARY KEY,
  tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), '0')
    CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  -- pi's leading system message.
  body json NOT NULL,
  -- To the day.
  used_at timestamptz NOT NULL DEFAULT now()
);
