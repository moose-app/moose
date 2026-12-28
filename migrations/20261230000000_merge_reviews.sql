-- Merge request reviews (docs/code-review.md): one row per merge request, one per finding.
CREATE TABLE merge_reviews (
  project text NOT NULL,
  mr_iid int NOT NULL,
  session_id uuid NOT NULL,
  -- The head the last review was asked for, and its job.
  head_sha text NOT NULL,
  job_id uuid NOT NULL,
  -- False for a shadow run: nothing of it is posted.
  post boolean NOT NULL,
  -- Who asked with `@bot review` and is not answered yet: [{discussionId, lang}].
  askers jsonb NOT NULL,
  lang text NOT NULL,
  -- What Moose lists in the summary: affected services, related incidents and tickets.
  refs jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project, mr_iid)
);
CREATE INDEX merge_reviews_job ON merge_reviews (job_id);

CREATE TABLE review_findings (
  id uuid PRIMARY KEY,
  project text NOT NULL,
  mr_iid int NOT NULL,
  head_sha text NOT NULL,
  path text NOT NULL,
  line int NOT NULL,
  header text NOT NULL,
  content text NOT NULL,
  -- The lines commented on: how a later review knows the same opinion, and that they are gone.
  code text NOT NULL,
  confidence real NOT NULL,
  state text NOT NULL CHECK (state IN ('shadow', 'posted', 'resolved', 'fixed', 'undelivered')),
  verdict text CHECK (verdict IN ('useful', 'false_positive')),
  verdict_by bigint,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX review_findings_mr ON review_findings (project, mr_iid);
