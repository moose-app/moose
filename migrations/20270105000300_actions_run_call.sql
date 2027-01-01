-- The call of a run that proposed it (docs/design/033-session-log.md §5): the same call made again after a lost Pod
-- returns this action instead of making a second.
ALTER TABLE actions ADD COLUMN run_call text;
CREATE UNIQUE INDEX actions_run_call ON actions (run_call) WHERE run_call IS NOT NULL;
