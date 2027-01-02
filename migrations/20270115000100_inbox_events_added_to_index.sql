-- What a run was given and has not answered yet. Apart from the column, whose lock also stops reads.
CREATE INDEX inbox_events_added_to ON inbox_events (added_to) WHERE added_to IS NOT NULL;
