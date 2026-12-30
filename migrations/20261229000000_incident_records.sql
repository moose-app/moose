-- Incident records: one per session, drafted by code and a model, published only when its requester confirms a revision.
CREATE TABLE incident_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- No foreign key: sessions are another change's table.
  session_id uuid NOT NULL UNIQUE,
  -- The Slack thread the draft was asked in.
  team text NOT NULL,
  channel text NOT NULL,
  thread_ts text NOT NULL,
  -- Every change raises it; publishing names it.
  revision integer NOT NULL DEFAULT 1,
  state text NOT NULL DEFAULT 'draft' CHECK (state IN ('draft', 'published', 'discarded')),
  -- Who asked for the draft: the only one who may change, publish or discard it.
  requester text NOT NULL,
  -- Content from public channels only.
  doc jsonb NOT NULL,
  -- The Confluence page: its title, and its id and URL once created.
  page jsonb,
  publishing_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  published_revision integer
);
