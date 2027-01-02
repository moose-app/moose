-- The run that was given this message while it worked (docs/design/033-session-log.md §6), until its answer is stored:
-- that is the message's too. Without an answer the message is queued again.
ALTER TABLE inbox_events ADD COLUMN added_to uuid;
