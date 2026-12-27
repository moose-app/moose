-- Task handovers: drafted by code, confirmed by the owner, accepted or rejected by the receiver. The task's owner
-- changes only on accept.
CREATE TABLE task_handovers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- No foreign key: a task is never deleted.
  task_id uuid NOT NULL,
  -- The Slack workspace and users the messages go to; the owners as the task records them.
  team text NOT NULL,
  from_user text NOT NULL,
  from_owner text NOT NULL,
  to_user text NOT NULL,
  to_owner text NOT NULL,
  to_team text,
  -- The two people's DMs with the bot: Slack's history and permalinks take no user id.
  from_channel text NOT NULL,
  to_channel text NOT NULL,
  -- What the receiver is sent: nothing from a source narrower than the company.
  note jsonb NOT NULL,
  state text NOT NULL DEFAULT 'draft' CHECK (state IN ('draft', 'offered', 'accepted', 'rejected', 'withdrawn')),
  created_at timestamptz NOT NULL DEFAULT now(),
  offered_at timestamptz,
  reminded_at timestamptz,
  closed_at timestamptz
);
CREATE UNIQUE INDEX task_handovers_open ON task_handovers (task_id) WHERE state IN ('draft', 'offered');
CREATE INDEX task_handovers_unanswered ON task_handovers (offered_at) WHERE state = 'offered' AND reminded_at IS NULL;

ALTER TABLE task_events DROP CONSTRAINT task_events_action_check;
ALTER TABLE task_events ADD CONSTRAINT task_events_action_check
  CHECK (action IN ('create', 'note', 'next_step', 'suggest', 'cancel', 'retry', 'reopen', 'handover'));
