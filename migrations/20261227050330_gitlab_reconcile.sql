-- How far each GitLab project has been reconciled for missed webhooks (src/entries/gitlab.ts).
CREATE TABLE gitlab_reconcile (
  project text PRIMARY KEY,
  reconciled_at timestamptz NOT NULL
);
