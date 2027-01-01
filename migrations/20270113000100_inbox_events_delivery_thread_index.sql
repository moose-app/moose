-- For `flow` in a thread: an agent's finished delivery has a session of its own. By its text, since `->` fails on \u0000.
CREATE INDEX inbox_events_delivery_thread ON inbox_events (substring(payload::text from '"threadTs":"([^"]*)"')) WHERE source = 'agent';
