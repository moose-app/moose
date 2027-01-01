-- What a run needs to go on after its Pod was lost (docs/design/033-session-log.md §5).
ALTER TABLE runs
  -- Begun with `sessionLog.runs: resume`, and every message is in the log.
  ADD COLUMN resumable boolean NOT NULL DEFAULT false,
  ADD COLUMN private boolean NOT NULL DEFAULT false,
  -- Of Moose, pi, the model and the skill packs.
  ADD COLUMN versions jsonb NOT NULL DEFAULT '{}',
  -- run_prompts.hash
  ADD COLUMN prompt text,
  -- What its caller has to know of its input once it has ended (RunSpec.given): alerts by their keys, and counts.
  ADD COLUMN given jsonb,
  -- How often another Pod went on with it.
  ADD COLUMN resumes int NOT NULL DEFAULT 0,
  -- The time it has used, on all its Pods.
  ADD COLUMN active_ms bigint NOT NULL DEFAULT 0,
  -- It started again: only entries after this one count.
  ADD COLUMN from_seq bigint NOT NULL DEFAULT 0;
