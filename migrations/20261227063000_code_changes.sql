-- Changes asked for in Slack or a merge request comment (docs/code-changes.md): one branch and merge request each.
CREATE TABLE code_changes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL,
  repo text NOT NULL,
  project text NOT NULL,
  branch text NOT NULL UNIQUE,
  target_branch text NOT NULL,
  requester text NOT NULL,
  instruction text NOT NULL,
  state text NOT NULL DEFAULT 'working' CHECK (state IN ('working', 'open', 'failed', 'closed')),
  -- The current or last job, and where its outcome is answered.
  job_id uuid,
  reply_to jsonb NOT NULL,
  -- Where the request started: told as well when a person is needed.
  origin jsonb NOT NULL,
  mr_iid int,
  mr_url text,
  -- The last commit Moose published: nothing is added to a branch whose head is another.
  head_sha text,
  ci_fixes int NOT NULL DEFAULT 0,
  ci_pipeline bigint,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- A second request in a thread does not open a second merge request.
CREATE UNIQUE INDEX code_changes_live ON code_changes (session_id, repo) WHERE state <> 'closed';
CREATE UNIQUE INDEX code_changes_mr ON code_changes (project, mr_iid);
