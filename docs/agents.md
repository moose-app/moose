# Agents that events start

An agent in `agents` runs when an event happens, without anyone asking. What it does is in its skill packs; the definition
says when it runs, what it may use and where it answers. Design: [034](design/034-platform-boundaries.md) §3 and §4.

```yaml
database: { urlFromEnv: DATABASE_URL }
inbox: { triage: true }               # agents get their events from the inbox
agents:
  disk-notes:
    description: Notes what filled the disk
    on:
      - event: alert.posted           # or alert.resolved
        where: { alert.org: prod, alert.name: DiskFull }
        channels: [C0123456789]       # left out: every channel Moose is in
        delayMinutes: 10              # wait first, 5 to 20160 (14 days); left out: at once
    packs: [disk-notes]               # also in skillPacks.packs
    mcp: [metrics]                    # names in mcp.servers; default none
    workspace: none                   # command: the packs' commands may run (sandbox.backend)
    chain: agent
    budget: { maxSteps: 15, wallClockSec: 300 }
    maxRunsPerDay: 50                 # default 100, over all Pods, per UTC day
    reply: thread                     # default none: the answer is only recorded
```

- **`where`** of an alert compares exactly: `alert.identity` (`o2` or `text`), `alert.org`, `alert.name`, `alert.priority` (a number). All
  must match. An unknown field stops the start.
- **Which posts are alerts:** those with OpenObserve's `o2_alert` metadata, and texts as `triage.textAlerts` says, which
  applies with triage off too. The Slack app needs the `message_metadata_posted` and `message_metadata_updated` events.
  Posts in private channels count only with `slack.allowPrivateChannels`.
- **Only alerts of `triage.platforms` start an agent,** also with triage off: list each platform by the `base_url` its alerts
  carry, with the orgs (docs/design/006). Each org names a server of its own in `mcp.servers`, which cannot have `auth: requester`,
  also with triage off and for an agent that uses none: two orgs cannot share one. Another's alert starts nothing, and nothing that would follow it:
  `agent delivery dropped` with `outcome: unconfigured_platform` in the log names the agent. Both count Slack events, so one
  that Slack sends again, or a further update of a resolved alert, counts again.
- **One reply per alert:** the start is refused when two agents with `reply: thread` can get the same event, or one where
  triage replies.
- **`alert.resolved`** comes once per firing and channel, and a reply goes to the alert's thread. Of a text it comes once per post.
- **`delayMinutes`** counts from when the event is stored. A restart does not lose the wait. With `sessionLog`, the event of a thread
  whose stored content was deleted meanwhile does not run; without it, which is the default, `session delete` does not stop a
  waiting event. `maxRunsPerDay` counts when the wait is over. Two entries that the same event
  can match need the same delay.
- **A pack that only agents name** is hidden from every other run, also if they could read it before. Add it to
  `agent.entries` to share it.
- **During a rollout** an alert that a Pod with the old configuration receives does not reach a new agent.
- **Limits:** `agent.concurrency.subscribed` (default 2) runs at once per Pod, apart from `agent.concurrency.total`, and
  `agent.wallClockSec.event` (default 600) for each. Over `maxRunsPerDay` events are dropped; the first of a day is a warning
  in the log.
- **An alert is untrusted, its sender too:** any app that can post in the channel can send one. Give an agent only the servers and
  commands that it may use on anyone's word, none that writes.
- **`actions`** lets an agent propose a write that code checks and does: only `create_ticket`
  ([actions.md](actions.md#creating-a-ticket)). Each of its events needs `channels`. A second agent in a chain has no conclusion to check again, and runs in a DM
  send no `run.completed`.
- **Not built yet:** the other workspaces. They stop the start.

## After another agent's run

`run.completed` starts an agent when triage, a route or another agent has answered:

```yaml
agents:
  noisy-rule-notes:
    description: Notes why an alert rule fires without cause
    on:
      - event: run.completed
        where:
          agent: triage                  # or the name of a route or agent
          output.verdict: false_positive # a field of triage's structured answer
          alert.identity: o2             # not a pasted text, nor a thread that someone asked to triage (request)
          alert.primary: true            # not an alert that joined another's incident
          complete: true                 # no source, such as a cluster, went unread
        channels: [C0123456789]
        delayMinutes: 10                 # time for a person or a second triage to disagree
    packs: [noisy-rule-notes]
    reply: thread
```

- **The agent gets** which agent ran, its run id and `state` (`done` or `budget_exhausted`), and the alert. Of triage also `output`, `complete` and `alert.primary`. **Of a route or an agent it gets no answer text**, only the name of the event that started it (`slack.mention` for a route, `agent.answer` when it goes on with another team's agent's late answer) and, if it came through the inbox (`inbox.slack`, or an event that started an agent), its id. The answer is in the thread, unless an agent has `reply: none`.
- **Of a triage that read source code** (`investigate`) `output` has no text, only `verdict`, `confidence`, `urgency`, `revision` and `rule_fault`, and the event has `readCode: true`. With `investigate` configured, the start is refused when `where` names a field of triage's `output` that is text.
- **An agent that reads the thread needs `delayMinutes`:** its event is stored with the result, so without a wait it may start before Slack shows the answer.
- **Once per alert.** Triage may answer again: an update of its incident, `triage again`, a post of the same alert in another channel. The agent acts once, and only while the answers agree with `where`. One that disagrees ends the wait, also from a channel that is not in `channels`. So does a rating of triage's answer as wrong, for good, and a merge into another incident with `alert.primary: true`.
- **That holds for triage's answers only, not down a chain.** When triage changes its mind after your agent has answered, an agent that follows yours still runs.
- **No event** comes of triage's first look, of an answer to a follow-up question, or of a run that failed or had no answer to post. `complete` and `alert.primary` are in triage's event alone, so the start is refused when `where` names them with another `agent`.
- **Private runs send none:** an ephemeral answer, one with the asker's own data, any in a DM or group DM. A route, or an agent of `a2a.agents`, that can only answer so cannot be followed. One in a private channel sends only with `slack.allowPrivateChannels`, and the Slack app needs `groups:read`: nothing is sent from a place that Slack does not describe.
- **Chains** end at the third event: an alert or a mention, the run on it, and the run on that one. An agent never starts again in a chain that it was in.
- **If the database or Slack is away**, the event is tried for about two minutes, in the background after the first seconds: the thread's next question does not wait. With `sessionLog` the event is stored with the answer's result, in one transaction, so a database that is locked or slow does hold the thread. A Pod that stops waits for it within `agent.drainSec`. `event not stored: no agent gets it` or `event not stored before this Pod stopped` in the log means that it was lost; `event may not be stored: this Pod stopped` that it was, unless its transaction still committed. The same lines with `rating` mean that an agent may still act on an answer rated as wrong. Without `sessionLog` and `inbox.slack`, a Pod lost right after an answer loses the event of a route. So does one that is killed while an event is tried in the background, whatever the configuration. Triage's may be lost so in any case.

## When something is wrong

| You see | Then |
|---|---|
| `agent is off: these skill packs did not load` | The other agents run. Its events wait, for any time, and run once a Pod has the pack. Until then `moose_inbox_oldest_queued_seconds` grows |
| `agent is off: these skill packs have another digest` | A pack that `actions.create_ticket.requires` pins changed. Its events wait. Review the pack, then change `digest` |
| `moose_agent_deliveries_total{outcome="failed"}` | The run failed four times, within about 36 minutes. The log says why; nothing is said in the thread |
| `outcome="over_limit"` | `maxRunsPerDay` is used up |
| `outcome="unconfigured_platform"`, or `no alert starts these agents` at start | The alert's platform or org is not in `triage.platforms`. List it there |
| `outcome="expired"` | A delayed event was found more than 6 hours late, as after a long outage |
| `outcome="removed"` | Events, also delayed ones, of an agent that no Pod has had in its configuration for 24 hours |
| `outcome="private_channel"`, `"superseded"`, `"deleted"` | The channel is private, or for `run.completed` a DM or one that Slack does not describe; the same alert came with metadata; the thread's stored content was deleted (with `sessionLog`), or the message that the agent would reply to |
| `outcome="cancelled"` | A person sent `cancel` in the thread ([the session log](database.md#the-session-log)) |
| `outcome="overturned"` | Triage gave another answer, its alert was merged into another incident, or a person rated the answer as wrong |

To stop an agent, remove it: its waiting events end after 24 hours. Put back sooner, it runs them.
