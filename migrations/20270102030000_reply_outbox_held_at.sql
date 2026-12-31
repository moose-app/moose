-- When a stop last held the reply back: its age as a rate limited reply counts from here.
ALTER TABLE reply_outbox ADD COLUMN held_at timestamptz;
