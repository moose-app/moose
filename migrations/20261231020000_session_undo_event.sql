-- The Slack event that undid a merge: the same event run again undoes nothing more.
ALTER TABLE session_merges ADD COLUMN undo_event text;
