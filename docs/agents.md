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

- **`where`** compares exactly: `alert.identity` (`o2` or `text`), `alert.org`, `alert.name`, `alert.priority` (a number). All
  must match. An unknown field stops the start.
- **Which posts are alerts:** those with OpenObserve's `o2_alert` metadata, and texts as `triage.textAlerts` says, which
  applies with triage off too. The Slack app needs the `message_metadata_posted` and `message_metadata_updated` events.
  Posts in private channels count only with `slack.allowPrivateChannels`.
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
- **Not built yet:** `run.completed`, `actions`, the other workspaces. They stop the start.

## When something is wrong

| You see | Then |
|---|---|
| `agent is off: these skill packs did not load` | The other agents run. Its events wait, for any time, and run once a Pod has the pack. Until then `moose_inbox_oldest_queued_seconds` grows |
| `moose_agent_deliveries_total{outcome="failed"}` | The run failed four times, within about 36 minutes. The log says why; nothing is said in the thread |
| `outcome="over_limit"` | `maxRunsPerDay` is used up |
| `outcome="expired"` | A delayed event was found more than 6 hours late, as after a long outage |
| `outcome="removed"` | Events, also delayed ones, of an agent that no Pod has had in its configuration for 24 hours |
| `outcome="private_channel"`, `"superseded"`, `"deleted"` | The channel is private; the same alert came with metadata; the thread's stored content was deleted (with `sessionLog`), or the message that the agent would reply to |

To stop an agent, remove it: its waiting events end after 24 hours. Put back sooner, it runs them.
