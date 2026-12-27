-- One person across platforms, keyed by company email.
CREATE TABLE identities (
  email text PRIMARY KEY CHECK (email = lower(email)),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE identity_accounts (
  platform text NOT NULL CHECK (platform IN ('slack', 'gitlab', 'jira', 'o2')),
  account text NOT NULL,
  email text NOT NULL REFERENCES identities,
  source text NOT NULL CHECK (source IN ('platform', 'self', 'admin')),
  linked_by text NOT NULL,
  linked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (platform, account)
);
CREATE INDEX identity_accounts_email ON identity_accounts (email);

-- One-time codes for self-service binding; only the hash is kept.
CREATE TABLE identity_link_codes (
  code_hash text PRIMARY KEY,
  platform text NOT NULL,
  account text NOT NULL,
  expires_at timestamptz NOT NULL,
  UNIQUE (platform, account)
);

CREATE TABLE sessions (
  id uuid PRIMARY KEY,
  merged_into uuid REFERENCES sessions,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_merged_into ON sessions (merged_into) WHERE merged_into IS NOT NULL;

CREATE TABLE session_keys (
  key text PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES sessions
);
CREATE INDEX session_keys_session ON session_keys (session_id);

CREATE TABLE session_merges (
  id uuid PRIMARY KEY,
  from_id uuid NOT NULL REFERENCES sessions,
  into_id uuid NOT NULL REFERENCES sessions,
  keys text[] NOT NULL,
  -- The last entry before the merge: an undo moves back only later ones.
  after_seq bigint NOT NULL,
  confirmed_by text NOT NULL,
  merged_at timestamptz NOT NULL DEFAULT now(),
  undone_by text,
  undone_at timestamptz
);

-- The session body. `visibility` is the audience of the place the entry came from; nothing updates it.
CREATE TABLE session_entries (
  seq bigserial PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES sessions,
  key text,
  kind text NOT NULL,
  body jsonb NOT NULL,
  visibility jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX session_entries_session ON session_entries (session_id);
CREATE INDEX session_entries_created ON session_entries (created_at);
