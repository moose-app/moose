-- For `moose_flows_stuck`: a ticket whose outcome is unknown has no due time, and created ones are kept.
CREATE INDEX tickets_open ON tickets (state) WHERE state IN ('pending', 'creating', 'unknown');
