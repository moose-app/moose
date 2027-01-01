-- docs/design/023-human-approvals.md §3: only a restart has a namespace and name.
ALTER TABLE action_audit
  ALTER COLUMN namespace DROP NOT NULL,
  ALTER COLUMN name DROP NOT NULL;
