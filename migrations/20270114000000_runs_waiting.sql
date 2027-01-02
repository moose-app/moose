-- What a run waits for (docs/design/033-session-log.md §6): ids, no content. Set from its first wait on.
ALTER TABLE runs ADD COLUMN waiting_for jsonb;
CREATE INDEX runs_waiting ON runs (id) WHERE state = 'waiting';
