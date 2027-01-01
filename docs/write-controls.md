# Write controls: stop switch and change freezes

With `config.database`, SREs can stop Moose's writes, and every write below asks first. Without it nothing is gated and
there is no `stop` command.

## Levels and scope

| Level | Stops |
|---|---|
| `actions` (default) | production actions, those the bot runs included |
| `writes` | production actions and every other write |

Queries, triage, Slack replies (routines' Slack reports included) and replies to GitLab comments go on at both levels.
Comments on Jira issues do not: they wait for the end of a `writes` stop, and so does an issue that Moose creates
without a click. Nothing writes either yet ([design 032](design/032-ticket-driven-fixes.md)).

A stop covers everything, or a `cluster`, a `service` and an `action` type. **It also covers whatever does not name a
field it sets:** a knowledge base write names no cluster, so `stop writes cluster=c1` refuses it.

Values are compared as written, except that the action `create_ticket` is the same as `ticket`. A stop with an unknown value is recorded anyway, and the reply, the announcement and
the API's `warning` name it and up to 20 known ones. They also say when a `stop actions` names `kb`, `ticket`,
`create_ticket`, `page` or `code`, which only `stop writes` covers, and when it may cover a type the bot runs: of those it holds only the production
actions.

| Field | Known values | Not checked when |
|---|---|---|
| `cluster` | `actions.clusters`, where actions run | `actions.clusters` is empty |
| `service` | the service catalog's names | no catalog is loaded |
| `action` | `restart_deployment`, `kb`, `ticket`, `create_ticket`, `page`, `code`, and the name of a registered action type | |

The writes behind the `writes` level today, by action type:

| Action type | Write |
|---|---|
| `kb` | Onyx upsert (recording a thread or files) and delete (Undo) |
| `ticket`, or `create_ticket` (the same here) | creating a Jira issue, commenting on one |
| `page` | routines' Confluence folders, pages and attachments |

### Coding, review and command jobs

A `writes` stop and a change freeze both hold the job queue: no runner is handed a job, of either kind, until it ends.
A job names no cluster or service, so a stop or freeze scoped to one holds it too; one scoped to an `action` other than
`code` does not. An `actions` stop holds no job. When the controls cannot be read, the claim fails and nothing is handed
out. Queued jobs wait and run after the stop; cancelling its [task](database.md#tasks) cancels one.

A job already running is not interrupted: its heartbeats extend the lease and its result is stored and wakes its
session. A lost one is not handed to another runner while held. Whatever publishes a result (a push, a merge request, a
comment) asks the controls itself. What says that there is no result still goes out: [review](code-review.md) answers
whoever asked, and edits a "review is running" line it posted before the stop.

Not gated: what an operator's MCP servers or skill pack commands can do, which Moose's allowlists bound.
[Design 035](design/035-tools-and-credentials.md) §7 (proposed) gates connections that can write.

## Slack

Mention the bot, or send it a direct message:

```
stop [actions|writes] [cluster=<name>] [service=<name>] [action=<type>] [reason=<text>]
stop status
resume <stop id> reason=<text>
```

Code reads these before routing; no model sees them, and no tool can send them. They work in any channel the bot hears,
whatever `slack.allowedChannels` says. Any SRE stops alone. Resuming needs a reason, and unless the stop's scope names a
cluster in `nonProdClusters`, a second SRE confirms with `resume <stop id>` within an hour. A request older than that,
or from someone no longer in `sre`, does not count; `stop` again makes a new stop with no request on it. With `sre`
empty, `stop` and `resume` are ordinary messages. A resume posted by an app under a person's
name is refused.

## API

On the in-cluster port (`o2Gateway.port`), served with or without an LLM, with `Authorization: Bearer <the SRE's own key>`:

| | |
|---|---|
| `GET /api/v1/write-controls` | active stops, and freezes that have not ended |
| `POST /api/v1/write-controls/stop` | `{"level"?, "scope"?: {"cluster"?, "service"?, "actionType"?}, "reason"?}`; answers `{"stopId", "warning"?}` |
| `POST /api/v1/write-controls/resume` | `{"stopId", "reason"}`; 202 while a second SRE has to confirm |

## Configuration

```yaml
config:
  writeControls:
    sre: [U0000000A, U0000000B]      # Slack user ids; at least two
    onCall: [U0000000A]              # may exempt another's action from a freeze
    notifyChannel: C0000000          # stops, resumes and exemptions are announced here
    nonProdClusters: [dev-1]
    apiKeys: { U0000000A: { keyFromEnv: WRITE_CONTROLS_KEY_A } }   # 32 characters or more
    freezes:
      - name: new year release freeze
        start: "2027-01-01T00:00"    # local time in timeZone
        end: "2027-01-04T09:00"
        timeZone: Asia/Shanghai
        scope: { cluster: prod-1 }   # optional; same rules as a stop's
```

Keep it in the configuration repository: a change takes effect when the Pods restart, and an invalid one stops startup.
A freeze holds production actions and job claims only. A local time that a clock change repeats or skips is read the wider way.

## For production actions

[Actions](actions.md) do, at proposal, approval and claim. Call `WriteControls.check` (`src/store/write-controls.ts`) in the transaction that proposes, approves or claims:

- Give `kind: "action"` with `cluster`, `actionType`, `service` and `actionId`.
- At claim time, pass `since`: when the action was approved, by the database's clock (`now()`). A stop set after it
  blocks the action even once resumed.
- `by: "stop"` refuses. `by: "freeze"` holds until the freeze ends or `WriteControlService.approveExemption` records an
  exemption from someone on call other than the requester. A stop wins over an exemption.
- A thrown error or `by: "unavailable"` refuses (`checkWrite` does this).

A stop waits for transactions that have already checked, so once it returns, an action is either claimed already (in
progress: not interrupted) or will be refused.

When a command says it cannot tell whether it was recorded, check `stop status` before sending it again.

A refusal partway through saving several files keeps what was saved and offers its Undo.

## Records

`write_controls` holds every stop, resume request, resume and exemption with who, why and when. Rows are only added.
