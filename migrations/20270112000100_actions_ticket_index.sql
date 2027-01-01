ALTER TABLE actions VALIDATE CONSTRAINT actions_state_check;
CREATE INDEX actions_due ON actions (due_at) WHERE due_at IS NOT NULL;
CREATE INDEX actions_ticket ON actions (ticket_id) WHERE ticket_id IS NOT NULL;
