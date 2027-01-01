-- The state of alert triage (docs/design/033-session-log.md, step 4): one row per firing, one per thread of it.
-- Written with sessionLog.triage; Redis is written too, for the version before and for turning back.
CREATE TABLE triage_firings (
  tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), '0')
    CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  -- `triage again` has its own. Its group key is hashed if it is a title or holds a secret.
  firing text PRIMARY KEY,
  record text,                      -- run.json's key, and what a reply's metadata names
  -- The firing as its burst knows it: channel, group, labels, the alert; redacted. json, not jsonb, here and in
  -- snapshot: a label or an answer may hold \u0000, which jsonb refuses.
  alert json,
  claimed_by text,                  -- as the Redis claim: the inbox event, or an id of the claim
  claimed_at timestamptz,           -- the claim, and what follows, hold 24 hours from here
  seen_key text,                    -- a text alert: platform, org, hash of the title
  snapshot json,
  burst_key text, burst_until timestamptz, burst_leader text, burst_joined timestamptz, burst_link text,
  burst_gathered boolean NOT NULL DEFAULT false,
  entries bigint[] NOT NULL DEFAULT '{}',   -- seqs of the latest conclusion and the follow-ups after it
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX triage_firings_created ON triage_firings (created_at);
CREATE INDEX triage_firings_seen ON triage_firings (seen_key, created_at) WHERE seen_key IS NOT NULL;
CREATE INDEX triage_firings_burst ON triage_firings (burst_key, burst_until) WHERE burst_key IS NOT NULL;
CREATE INDEX triage_firings_leader ON triage_firings (burst_leader) WHERE burst_leader IS NOT NULL;

CREATE TABLE triage_threads (
  tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), '0')
    CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  firing text NOT NULL, channel text NOT NULL, ts text NOT NULL,
  reply text,                       -- a ts, or one of the two posting marks
  images boolean NOT NULL DEFAULT false,
  PRIMARY KEY (firing, channel, ts)
);
CREATE INDEX triage_threads_message ON triage_threads (channel, ts);
