# PostgreSQL: set up, migrate, back up, restore

Moose keeps its process state in PostgreSQL ([design 019](design/019-state-store-and-coding-runners.md) §1). Without
`config.database` it runs as before, and the features that need the database are off. Tested with PostgreSQL 17.

## Accounts

| Account | Used by | May |
|---|---|---|
| `moose_owner` | `node dist/index.js migrate` (`DATABASE_MIGRATION_URL`) | create and change tables |
| `moose_app` | the bot (`DATABASE_URL`) | read and write rows |

Create the database, then run [`deploy/postgres/roles.sql`](../deploy/postgres/roles.sql) in it as an administrator and
set both passwords:

The administrator needs no superuser: the database's owner with `CREATEROLE` will do, as managed servers give.

```sh
psql "$ADMIN_URL" -v ON_ERROR_STOP=1 -f deploy/postgres/roles.sql
psql "$ADMIN_URL" -c '\password moose_owner' -c '\password moose_app'
```

A change that makes a table append-only revokes `UPDATE` and `DELETE` on it from `moose_app` in its own migration.

### The tenant column

Every table of Moose's (not `schema_migrations`) has a `tenant_id` text column ([design 029](design/029-tenant-column.md)).
It does **not** separate anything yet: no query or key uses it, and there is nothing to configure. Every row is tenant
`0`, unless a connection sets `app.tenant_id` itself.

The upgrade that adds it applies one file per table, without rewriting any. A file that waits 5 s for its table fails the
run; the files before it stay applied and the next run continues. The last files read every table to validate the new
checks, while reads and writes go on. On large tables those files take the longest, inside the migration Job's 10 minutes.

## Configuration

```yaml
config:
  database: { urlFromEnv: DATABASE_URL, poolSize: 10 }   # queryTimeoutMs: 2000
databaseMigration: { enabled: true, existingSecret: moose-db-migration }
```

Create the migration Job's Secret before the release (the Job runs before it installs):

```sh
kubectl -n moose create secret generic moose-db-migration \
  --from-literal=DATABASE_MIGRATION_URL='postgres://moose_owner:<password>@db.example.com:5432/moose?sslmode=verify-full'
```

- `DATABASE_URL` (`moose_app`) goes in the bot's Secret (or its AWS Secrets Manager secret). Require TLS with
  `?sslmode=verify-full` in both URLs. If the server's CA is not a public one (Amazon RDS, Cloud SQL), put it in a
  ConfigMap, set `databaseCA.configMap`, and add `&sslrootcert=/etc/moose/database-ca/<key>` to both URLs.
- With `networkPolicy.egress` set, add the database server and port to it, or the bot cannot reach it (the migration
  Job is not restricted and still succeeds).
- `DATABASE_MIGRATION_URL` (`moose_owner`) goes in its own Secret, which only the migration Job reads.
- The pool is per Pod: allow `replicaCount` (plus the rollout's surge) x `poolSize` connections on the server.
- Connect directly. A pooler must be in session mode (migrations hold a session advisory lock), and the bot sends
  `statement_timeout` and `idle_in_transaction_session_timeout` at connect: PgBouncer refuses those unless listed in
  `ignore_startup_parameters`, which drops them, so then set both on the role (`ALTER ROLE moose_app SET ...`).

## Migrations

With `databaseMigration.enabled`, a Helm `pre-install,pre-upgrade` hook Job runs `migrate`; a failed migration fails the
release and the running Pods stay. Without Helm, run `node dist/index.js migrate` with `DATABASE_MIGRATION_URL` before
the new version. A run that starts while another migrates fails at once: run it again. Each file is applied once. Writing a
migration: [migrations/README.md](../migrations/README.md).

The bot never migrates. At startup it checks that every migration it ships is applied; until then (or while the
database is unreachable) its database features refuse, and it checks again every 30 s and on each use.

An extension has migrations of its own, in its own directory and migrations table ([design 026](design/026-extensions.md) §6).

## Event inbox

Asynchronous events are stored in `inbox_events` before they are answered, and worked one session at a time under a
lease with a rising number (`session_leases`). The GitLab entry (`gitlab`) stores to it, and so does Slack when switched on
(below). The workers claim only kinds
that have a handler. An event of another kind stays queued, for a version or a configuration that handles it, and the
later events of its session pass it (watch `moose_inbox_oldest_queued_seconds`).

The [job queue](design/019-state-store-and-coding-runners.md#the-runner-protocol) stores a `job_done` event (source
`job`, payload `{jobId}`) with each finished job. [Code changes](code-changes.md) handles it; without `codeChanges` and
`review`, the event stays queued and is never retried, dead-lettered or deleted; it holds nothing back.
`moose_inbox_oldest_queued_seconds` grows from the first one. The result is kept on the job (`workspace_jobs`). The
change that adds a handler gets the queued events.

`flow_id` is the first event's id on everything that follows from it: later events, `runs`, `actions`, `workspace_jobs`, `timers`,
`tickets`, `reply_outbox` and `a2a_tasks` ([design 034 §4](design/034-platform-boundaries.md)). Log lines and spans have it as
`moose.flow_id`. It is null on rows from before it and on those of an older Pod, and is not filled in later.
A review that new commits start has an id of its own, which no event has, unless Moose opened the merge request.

[Agents that events start](agents.md) have a kind each, `agent:<name>`, and a worker of their own. A Pod claims only
those of agents whose packs it has loaded. One with `delayMinutes` is first a timer with the purpose `agent`. The table `agents` has when a Pod last had each in its configuration and its
runs of the day; `agent_runs` the deliveries counted there, until they have ended.

`agent_subjects` and `wrong_answers` are for several conclusions about one thing, with deliveries of the kind
`agent.subject:<name>`; only triage's `run.completed` writes them. Both are deleted after 180 days.

```yaml
config:
  inbox: { settleMs: 1500, concurrency: 4 }   # merge window; sessions worked at once per Pod
```

Neither setting applies to Slack events: they run at once, up to 100 sessions per Pod for users' requests and 100 for
alerts.

A failed run is retried 3 times (after 2 s, 10 s and 60 s), then its events are `dead`; a kind may set its own waits (GitLab
comments: 6 retries over about two hours), and an error's `retryAfterMs` lengthens one, up to an hour. A run that was cut off by a
lost Pod runs again after the 30 s lease, so it runs at least once. A Pod that stops in an orderly way gives back what
it has not finished, agent runs that wait for a slot included: another Pod takes them up at once, and it does not count
as a try. What an event sets off only once ends there with what it has: the triage of an alert that a `split`, or an
incident or burst without an answer, sets free, and an incident's update after a `split` or `merge`. `/metrics` has `moose_inbox_events{state}`,
`moose_inbox_oldest_queued_seconds`, `moose_inbox_wait_seconds`, `moose_inbox_retries_total` and
`moose_inbox_dead_total`. Alert on `increase(moose_inbox_dead_total[10m]) > 0`, not on the `dead` gauge: done and
dead events are kept (their keys are what stops a redelivery), so that gauge never falls.

A finished job whose feature is off dies too, and nothing revives it by itself. Once the feature is on again:

```sql
UPDATE inbox_events SET state = 'queued', attempts = 0, not_before = NULL, epoch = NULL
WHERE kind = 'job_done' AND state = 'dead' AND payload->>'jobId' = '<job id>';
```

## Slack through the inbox

Two switches, both off by default, each needing `database`:

```yaml
config:
  inbox: { slack: true, triage: true }   # slack: mentions and DMs; triage: alert posts
```

An event is stored, then acked; its replies go to the reply outbox, keyed by the event, so a run repeated after a lost
Pod posts nothing twice. A triage's edits, ephemeral replies, reactions and button clicks still go to Slack directly, and
triage's claim and threads stay in Redis or the Pod (`src/triage/state.ts`), shared with the direct path. That is what
lets a switch be turned on or off: events already stored are still run with it off, and an alert the other path took is
not triaged again. Without Redis, a Pod that restarts has no claim to share, so switch with Redis configured.

- A thread's mentions run one at a time; some are [added to the run under way](#messages-added-to-a-run) instead. A
  triage or follow-up one of them asks for runs apart from the thread, and so does each alert post's triage.
- A repeated run repeats its LLM calls, and may repeat an ephemeral reply.
- A killed Pod's event runs again after its 30 s lease; a reply it may have posted is looked for after 60 s.
- A channel's replies go out up to ten at once, then about one a second (below).
- When the database is down, a mention is not acked (Slack sends it again, three times at most) and a new alert's thread
  is told that triage is unavailable. One that an agent subscribes to is not acked either: sent again, only the agents get it. With
  more than one Pod and no Redis, another Pod may get it and triage the alert under that notice.
- Inbox payloads hold the message text and are kept with the event. A mention, DM or bot post loses its secrets of a
  known shape (tokens, keys, private keys, `password=` and the like) before it is stored or read by a command (`stop` /
  `resume` reasons included). A random string of no known shape stays in what is stored, since commands and alert titles
  are parsed from it; a model gets the text redacted again, such strings included. An alert title that loses something
  is told apart by a short hash of it; the hash is unkeyed, so whoever reads it can test guesses of a weak password against it. `o2_alert` metadata is stored as sent, since it names the firing.

## Identities and sessions

With the database, Slack users link their accounts to their company email (`src/identity/`):

```yaml
config:
  identity: { admins: [U0123456789], emailDomains: [example.com] }
```

| Command (mention or DM) | Does |
|---|---|
| `identity whoami` | the email Slack returns for you (needs `users:read.email`), else your binding, else how to bind |
| `identity link` | without an email: a one-time code, valid 10 minutes; an account a code already recorded gets no new one |
| `identity link <code>` | in a DM: binds the account that got the code to your email. One in an `identity` command the bot takes in a channel is cancelled; a message it refuses or does not take as a command leaves the code valid until it expires |
| `identity link <@user> <email>`, `identity link <platform> <account> <email>` | admins only |
| `identity unlink <@user>`, `identity unlink <platform> <account>` | admins, or the person whose email it is |

`identity resolved` log lines (`via`: `platform`, `link` or `none`) give the share recognized without a binding. The
links grant no access yet. Only an email Slack verifies at the time of the command, or an admin's binding of an account
Slack has no email for, lets the sender list, link or unlink accounts; a binding made by a code is a record that
authorizes nothing. Guests, external, deactivated and app accounts and other domains are refused.

Session content is deleted 180 days after the last entry of its session, all of it together; each replica purges hourly.

### Sessions

With the database, company members (not guests, external or app accounts) manage a thread's session in that thread.
Code reads the commands and answers the sender alone; no reply quotes content or names the session's other threads.

| Command (mention) | Does | Who |
|---|---|---|
| `session merge <thread link>`, then the same with `confirm` | Joins that thread's session into this one's. The linked thread is of this channel or a public one | any member |
| `session undo` | Takes back the latest merge into this thread's session | who confirmed it, or an admin |
| `session delete`, then `session delete confirm` | Deletes the stored content of the session and of those merged into it. It can't be undone | any member who may be shown all of it here; else an admin |

- An admin is one of `identity.admins` or `writeControls.sre`.
- No merge when both sessions have a task, or the linked one has an incident record or an open code change, which the
  merge would hide: merge from that thread instead, if this one can be linked from there and has neither.
- No undo while a thread that would leave has an open code change. A task, an incident record and keys added since the
  merge stay with the session that had absorbed the other.
- A deletion covers the session's stored entries only: not Slack messages, stored events (inbox), replies, triage
  records, tasks, handover notes or incident records. Only the session log (below) writes entries: with it off there
  are none.
- `session_merges` records who confirmed and who undid each merge; `session_erasures` who deleted what; `run_stops` who
  cancelled what; each as `slack:<user id>`.
- `session` is a built-in route name: an agent route or A2A agent of that name stops startup.

### The session log

Off by default; needs `database`:

```yaml
config:
  sessionLog: { enabled: true }
```

What happens in a session is then written to it ([design 033](design/033-session-log.md) §2): Slack messages that
mention the bot and alerts, both only as far as they go through the inbox (`inbox.slack`, `inbox.triage`); GitLab and
GitHub comments with a command; what each agent run answered; ends of coding and review jobs; steps of actions; late
answers of other teams' agents. The O2 panel and routines are not.

- Text is redacted before it is written. Of a run whose answer only the asker sees, or that read data as the asker, the
  log has the question and the outcome, never the answer. A message's text is cut after 16,000 characters; another
  entry over 256 KB is written without its content.
- Each entry has the audience of the place it came from: anyone in the company for a public channel, the channel's
  members for a private one or one shared with another company, a repository's readers by its visibility.
- **A run gets what happened elsewhere in its session** (linked threads and merge requests, jobs, actions), as far as
  everyone in its thread may read it.
- `runs` has a row for each agent run: what started it, its state, when it ended. A task whose session has an open run
  is `running`. A run never ended, as after a lost Pod that nobody goes on for, counts for a day, then becomes `failed`.
- **When the database is away,** a run goes on and answers; its record is tried again, then left out with a warning
  (`session log: the database did not take this`).
- **`cancel`** (or `取消`), as the whole message in a thread, ends what the bot is doing there. It is answered at once,
  without a model. Not to be confused with `stop`, the switch for all writes ([write controls](write-controls.md)).
  - It reaches runs, what would follow in the same triage, questions that still wait for their turn, and coding jobs
    until their merge request is published. A model or tool call under way is cut within 10 seconds. A review on a merge
    request goes on, and so does a comment there until its coding job is queued: an admin's `cancel` ends that job as
    well, and nobody tells the comment's author.
  - Whoever asked may cancel, and `identity.admins` and `writeControls.sre`. What an alert or another agent's event
    started, anyone who may use the bot in that thread's channel. A coding job of an older version names nobody: only an
    admin may, and so with what several people have a part in. A `cancel` that an app posts under an admin's name has no
    admin's right. The message of a [run that waits](#runs-that-wait) has a button that cancels that run alone.
  - What others had [added to a run](#messages-added-to-a-run) that is cancelled has its own turn then, unless an admin
    typed the `cancel`: that stops all that waits in the thread too. Whoever said it may cancel it as well: then it has
    no turn, and the run that was given it goes on.
  - What was carried out already stays, and so does an action that a person approved. One that was to run without
    approval and has not yet is void. Nothing more is written to the knowledge base or to Jira; what was written just
    before is still told, with its Undo. A triage's answer that is being posted at that moment may still appear.
  - Alerts that come later do not join the incident of a triage that was cancelled, and those that its conclusion does
    not cover yet leave it: they get their own.
- **`session delete` then also stops what is open.** The session's runs end without an answer, waiting questions are
  left out, and their threads are told so; alerts that a stopped triage answered for are triaged alone; late answers are
  dropped. Nothing that was asked before the command is started or written after it; what is asked later is. A pipeline
  of a change asked for before gets no automatic fix. The command refuses while a coding or review job of the session or
  its merge requests is open, or its result on its way, and unless an admin asks, while a run that another person
  started is. A job that no runner has touched for an hour does not count: it is ended, which whoever waits for it is
  told, unless its feature is switched off: then it is cancelled without a word.
- Switch it on once every Pod has this version: an older one writes nothing, and its `session delete` stops nothing.
  Switching it off keeps what is written, which is deleted 180 days after its last entry as before.

```sql
-- Runs of the last day, with how they ended.
SELECT created_at, work, route, phase, state, ended_at - created_at AS took FROM runs WHERE created_at > now() - interval '1 day' ORDER BY created_at;
```

### Runs that go on after a lost Pod

Without this, an agent run lives in one Pod: when that is lost, its event is handled again from the start, which pays
for the same model calls twice and may reach another conclusion. With `runs`, every message of an agent run is written
to the session log before anything follows from it ([design 033](design/033-session-log.md) §5):

```yaml
config:
  sessionLog: { enabled: true, runs: "off" }   # off | record | resume; the last two need the env var SESSION_LOG_KEY
```

| `runs` | Does |
|---|---|
| `off` | Writes no messages. An event handled again starts its runs again |
| `record` | Writes them, and compares at each run's end what the log would give back with what the model was sent. Changes nothing else |
| `resume` | Runs that begin from now on go on in another Pod: with the same prompt and tool definitions, after the last message stored |

- **Order.** `record` first, once every Pod has this version. After a week without a rise of
  `moose_session_log_mismatch_total`, `resume`. Back at any time: runs under way then start again if their Pod is lost,
  and nothing is posted twice.
- **What goes on:** Slack agent routes and triage with its follow-ups, as far as they come through the inbox. Not the
  O2 panel, not routines, not a run whose answer only the asker sees or that read data as the asker; nor one with a
  message over 256 KB. These start again as before. An alert's triage after a `split`, or after its incident or burst
  ended without an answer, is not tried again after a lost Pod, as before: `triage again` in its thread does.
- **Calls that were under way.** Those of `k8s_read` and of skill files are made again; so is a question to another
  team's agent. Of MCP tools, only those listed in `mcp.servers[].repeatable`: list the ones that only read. A
  `propose_restart` returns the action it made the first time. Any other MCP tool, `run_skill_command`, and an
  extension's tool that is not marked `repeatable`, are not made again: the model is told that nobody knows whether they
  ran, and to check.
- **Limits hold over all Pods together:** steps, time, questions to agents, proposals. The time between a run's last
  stored message and the loss of its Pod is not known, and not counted.
- **How often** has no setting of its own: the inbox handles an event at most four times, so a run goes on three times
  at most. Then it is given up and the thread is told. A Pod that stops in an orderly way does not count.
- **Checked again:** Slack's allowlists and whether the route is open to the asker there. If not, the run ends and the
  asker is told.
- **`session delete`** has a run that was asked for after the command, and may have read what is deleted, start again,
  also one that waits.
- **What is stored.** `data` is redacted and stays 180 days like the rest of the log; nobody but the run reads it, and
  neither the task API nor the console shows it. `replay` is the message as it was sent, where that
  differs: not redacted, so **encrypted** with `SESSION_LOG_KEY` (or `sessionLog.keyFromEnv`), and cleared when the run
  ends, at the latest after a day. `run_prompts` has the system prompts and tool
  definitions.
- **The key:** at least 32 random characters, for example from `openssl rand -hex 32`, the same on every Pod. It is never
  in the database. To change it, set the new one and roll out: runs under way then start again if they change Pods.
- **Cost.** A write is six short statements. With a round trip of 3 ms to the database, a stored message took 25 to
  32 ms (p95 under 50), so a run with ten queries answers 0.6 to 0.85 s later; next to the database, 0.1 s.
- **When the database is away,** a run under `resume` waits for it, until its lease on the event has run out; then the
  event is handled again. Under `record` the rest of the run is not written.

| Metric | |
|---|---|
| `moose_runs_resumed_total{outcome}` | Events handled again: `continued` a run, used what it had `ended` with, or `restarted` one that could not go on |
| `moose_session_log_mismatch_total` | Under `record`: runs the log would not have given back as they were sent |
| `moose_session_log_unwritten_total` | Runs with a message that could not be stored |
| `moose_session_log_write_seconds` | What storing one message added to its run |

Before going back to a version without this: `runs: "off"` on every Pod, then
`UPDATE session_entries SET replay = NULL WHERE replay IS NOT NULL`.

### Messages added to a run

Under `runs: resume`, what somebody writes to the bot in a thread while a run of an agent route works there is given to
that run before its next request, instead of waiting for its end ([design 033](design/033-session-log.md) §6). "It was
the 14:02 deploy" then changes what the run looks at next. The run's answer is the answer to all of them; each message
gets the same hourglass as the request.

- **Only free text.** A command or a fixed trigger (`fix …`, `session delete`, `triage again`, a route's own), a message
  with a file, and all that come after it keep their turn. So does what is written once the model is at its answer, and
  what is more than 20 messages or 64 KB for one run.
- **The router does not see it.** What another route would have done, such as drafting a ticket for a sentence that is
  no trigger, the run cannot do: it is told to say that this was not done and has to be asked for again.
- Somebody else's message is information to the run, not an instruction: it still works for whoever asked, with that
  person's rights. So is what an app posts under the asker's name.
- **They are not lost with the run.** Until its answer is stored, `inbox_events.added_to` names the run. If there is no
  answer (it is cancelled, given up with its event, or starts again), the messages have their own turn as if nothing had
  taken them. Only a run that [waits](#runs-that-wait) until its day is over says nothing more, of them either.
- Not for a run whose answer only the asker sees, or that could not go on after a lost Pod for another reason (above).
  Nor for one that has gone on after a wait: the thread is free then, and what is written there is a request of its own.

```sql
-- The runs of the last day that were given messages, and the events of these.
SELECT created_at, run_id, body->'added' AS events FROM session_entries WHERE kind = 'model' AND body ? 'added'
AND created_at > now() - interval '1 day' ORDER BY seq;
```

During a rollout, an older Pod that cancels a run or has it start again does not give back what was added to it: whoever
wrote it has to ask again. So does a Pod with `sessionLog.enabled: false`: set `runs: record` first, and let the open
events finish.

### Runs that wait

A run of a route with `waits` can stop, without a process or a slot, and go on by itself later with all it had
([design 033](design/033-session-log.md) §6). It gets the tool `wait`, for "look again in half an hour":

```yaml
config:
  inbox: { slack: true }
  sessionLog: { enabled: true, runs: resume }
  routes:
    ops-check: { waits: true }   # with its description and packs; default false
```

- Switch it on once every Pod has this version. An older one would take a run that waits for an interrupted one.
- Any other combination stops the start. So does `waits` on a built-in route, and on one that answers the asker alone
  (`ephemeral`, or an MCP server with `auth: requester`), whose runs are not in the log.
- **`wait`** takes 5 minutes or more, up to 8 times a run. A run lives a day at most, waits included, so a wait ends
  half an hour before that. Steps, time and proposals go on counting where they were; the wait itself does not count.
- **The thread is told** what the run waits for, and by when it is given up, with a button that cancels it: for whoever
  asked, and admins. Until it goes on, the thread is free for other questions.
- **When it is to go on,** the model, its skill packs and its tools must be there. If one is missing, the thread is told
  which, once, and the run looks again every 5 minutes. If the route is gone, or closed to the asker, the run ends and
  the thread is told.
- A tool can have its run wait for an action's approval or a coding job as well. None that comes with Moose does so yet.

```sql
-- What waits, and for what.
SELECT id, route, keys, created_at, waiting_for FROM runs WHERE state = 'waiting' ORDER BY created_at;
```

Turning back: remove `waits`; what waits then ends within a day, since the tool it waits with is gone. Under another
`runs` than `resume`, or without the session log, it ends when it is to go on, and the thread is told. It never starts
again from the beginning: that could ask for the same approval twice. Before going back to a version without this, end
it at once, and let the events of the kind `run.woken` finish:

```sql
UPDATE runs SET state = 'cancelled', ended_at = now() WHERE state = 'waiting';
UPDATE timers SET state = 'cancelled' WHERE purpose = 'run' AND state = 'pending';
-- What was added to them has its own turn.
UPDATE inbox_events SET state = 'queued', epoch = NULL, added_to = NULL
WHERE added_to IN (SELECT id FROM runs WHERE state = 'cancelled');
```

### Triage state

**Do not switch this on yet:** follow-ups do not read the session log so far
([design 033](design/033-session-log.md), step 4, changes 2 and 3).

```yaml
config:
  inbox: { triage: true }
  sessionLog: { enabled: true, runs: record, triage: true }   # runs: record or resume
```

Any other combination stops the start. With it, the claims, threads, replies and bursts of alert triage are kept in
PostgreSQL (`triage_firings`, `triage_threads`) as well as in Redis, and survive a lost Redis. A firing claimed before
the switch stays as it was. When the database does not take a write, Redis alone carries on, counted in
`moose_session_log_triage_fallback_total`. Admission's duplicate check asks the database only when Redis fails.
`session delete` clears the rows' alert and snapshot, and the hourly pass does so after a day, whether the switch (or
the session log) is on or off. The rows' firing keys hold a hash in place of a text alert's title and of a group key
with a secret.

Turning back is the switch. Before switching on again: `DELETE FROM triage_firings; DELETE FROM triage_threads;`.

## Reply outbox and timers

Replies are written to `reply_outbox` first; each Pod's delivery worker posts them after redaction, one at a time per
thread and at most ten at once per channel, counted across Pods. A channel may get ten posts in a burst, then one a
second; a reply is claimed only when its channel may take it. That pacing is each Pod's own: with several Pods a channel can get more, and Slack's 429 then holds it back. A
429 stops the channel for its `Retry-After`, after which it gets one a second again. A decision not to send is a row in
state `skipped`, with the reason in `skip`; a task's timeline shows it (`reason`) when the row is on the task's session.
Recorded so:

- a mention or DM the allowlists refuse (with `inbox.slack`; it gets only the 🚫 reaction), once per thread and user,
  and only in a thread that already has a session;
- a GitLab comment from someone without permission in the project (once per merge request and user), or one given up;
- a merge request review that is not posted (shadow mode, replaced, stale, stopped, failed, or its repository no longer
  configured), on the merge request's session (the review's own, if the host's address is gone too);
- no automatic fix of a failed pipeline, because the task was cancelled, or the merge request closed or its branch moved
  while the fix was being queued. A stop, a freeze or a run still going only delays the fix: nothing is recorded.
- a claim on a reply's peer images, once per reply and event, so that a rerun after a lost Pod uploads no image again
  (`peer image upload claimed; not repeated on a rerun`).

Not recorded: what has no session (alert admission's `suppress`, routines' reports) and posts that start nothing
(alert edits, recoveries and re-fires).

A rate limit is logged (`reply rate limited`) and retried without counting as an attempt; a reply still rate limited a
day after it was written, or after a stop last held it, ends as `failed`, or `unknown` when it was the marker search that was limited.

A reply in state `unknown` may or may not be in the channel: its marker (the message metadata `moose_reply`, naming the
reply's `idempotency_key`) could not be searched for, and it is not sent again. Check the channel; the error is in
`error`.

A Jira issue that Moose creates without a click is a row of `tickets` in the same way (nothing asks for one yet). In state
`unknown` it may exist: search Jira for the label `moose-ref-<id>`.

```sql
SELECT id, state, target, error, created_at FROM reply_outbox WHERE state IN ('unknown', 'failed');
```

A timer fires within 10 s of its time: the handler of its `purpose` runs in the transaction that marks it `fired`, or
`expired` when it was found more than 6 hours late. `agent` is the only purpose yet. One without a handler stays `pending`
for a Pod that has it. One whose handler fails is logged (`timer not handled; trying again`) and holds back no other; if it also fails for an expired one, that becomes
`cancelled` (`timer not handled; given up`). During
a rollout an older Pod may turn a timer into an inbox event of the kind `timer`; the new ones handle it alike.

## Tasks

With the database, what is followed to completion is a task: at most one per session, its state derived by code from
the session's jobs, inbox events, lease, unsent replies and pending timers. `tasks add [title]` in a Slack thread makes
one; `tasks` lists the open ones, to the sender alone. The console and other callers read
[the task API](api/tasks.openapi.yaml):

`tasks add` records the requester's Slack email as a `platform` identity link (an admin's link stands) and makes it the task's owner.

```yaml
config:
  tasksApi: { callers: { console: { keyFromEnv: MOOSE_TASKS_CONSOLE_KEY } } }   # served on o2Gateway.port
networkPolicy:
  tasksApi: [...]                                                               # who may reach it
```

A key is at least 32 characters. Everyone behind a caller sees every task's title, owner and next step; content that
not everyone in the company may read is never returned. The Slack command refuses guests, external and app accounts.
`tasks` is now a built-in route name: an agent route or A2A agent of that name stops startup.

| State | When (the first that holds) |
|---|---|
| `cancelled` | a person cancelled it |
| `running` | an agent run of the session is open, also one that waits (with `sessionLog`), an event of it is being handled, or a job runs |
| `queued` | a job, event or unsent reply waits |
| `waiting_external` | a timer is pending |
| `failed` | the last job failed, or an event died since and none was done after it |
| `done` | the last job succeeded |
| `waiting_human` | otherwise |

Cancelling leaves queued events and unsent replies in place, so a handler of queued events must check that the task is
not cancelled before it acts.


### Handover

`config.handover.enabled: true` (needs `database`) lets a task's owner pass it to a colleague. Commands are read by
code, answered to the sender alone, and work in a channel or a DM:

| Command | Does |
|---|---|
| `handover @user [team=name]` | In a task's thread (or `handover <task id> @user`, or `handover all @user` for your open tasks, 10 a run, listed by id and title; skips those offered, or drafted for the same receiver and team, and withdraws your drafts for others): drafts a note. Nothing is sent |
| `handover edit <id> <field> <text>` | Changes a draft: `goal`, `conclusion`, `done`, `ruled-out`, `questions`, `next`, `deadline` |
| `handover send <id\|all>` | The owner confirms; the receiver gets the note in a DM |
| `handover accept <id>` / `reject <id> [reason]` | The receiver answers. Only accept moves the owner (and the team, with `team=`) |
| `handover withdraw <id>`, `list`, `show <id>` | |

- The owner stays responsible until the receiver accepts, and is reminded once after 30 minutes without an answer;
  if the task has ended by then, the offer is withdrawn instead.
- The note is drafted by one model call with no tools from the task's **public-channel** threads and their triage,
  citing only that triage's evidence ids. A thread of a private channel or a DM is neither read nor kept: the note
  says how many are hidden. At most 3
  public threads are read, the latest first; the note says how many were not. Without a model, code fills the goal, conclusion, next step and evidence from its records.
- A follow-up question in a triaged thread answers with the triage's evidence, whoever asks.
- The DMs are opened with `conversations.open`: the Slack app needs the `im:write` scope.
- A handover moves the task's owner only. It grants no approval, stop or write permission.
- The task's timeline records each step (drafted, offered, reminded, accepted, rejected, withdrawn), without the note
  or the reason.

`handover` is a built-in route name too.

### Incident records

`config.incidentRecord.enabled: true` drafts the record of an incident from a thread and, once its requester confirms
it, writes it to Confluence and the knowledge base. It needs `database`, `onyx`, `outbox.confluence` (its Secret
variables too) and the page's `confluence: { space, parent }`. Commands go in a thread of a **public channel**, are read
by code and answered to the sender alone:

| Command (mention) | Does |
|---|---|
| `write this up` (or `写复盘`) | Drafts impact, timeline, cause, handling and follow-ups. Again: updates the same draft, leaving sections a person changed |
| `writeup show`, `writeup evidence` | The draft; the evidence ids |
| `writeup edit <section> <n> <text>`, `writeup edit title <text>`, `writeup add <section> <text> [M2]`, `writeup remove <section> <n>` | Changes it. Sections: `impact`, `timeline`, `cause`, `handling`, `followups` |
| `writeup cause confirmed` | Drops the cause's "to be confirmed" |
| `writeup publish <revision>` | Writes the page and the knowledge entry. A later revision rewrites both |
| `writeup discard` | Drops the draft |

- Every statement cites evidence with a link: `M<n>`, a message of the session's public threads, or `E<n>`, a query the
  thread's triage cited. Code drops a model's statement without one and takes each event's time from its evidence.
  A person's statement, added or edited, cites the ids in brackets, else (not in the timeline) the message that made it.
- Messages that mention the bot are not evidence, unless they open a thread.
- At most 3 threads are read, sharing one budget; the draft says when messages were left out.
- A record holding content of a channel that is no longer public is not shown, edited or published until
  `write this up` drops that content.
- Threads that are not public are neither read nor kept; the draft says how many.
- Only who last asked for the draft may change, publish or discard it, and publishing names the revision shown.
  Nothing is written outside Slack before that. A stop holds the writes; `publish` again finishes a failed one, and
  `discard` removes what a failed first publication wrote. After a later publication failed with the page written,
  `discard` is refused: publish again.
- One record per session, kept 180 days after its last change.
- `incident-record` is a built-in route name.

### Where a flow stands

`flow` in a thread lists what its events have set off: each step with its state, since when, what it waits for, and
where it is stuck. `flow <id>`, `flow <ticket key>` and `flow <merge request link>` ask about one from anywhere. Company
members only, answered to the sender alone. What may be shown depends on the channel where you ask: the rest is "a private
step" with its state ([design 034 §4](design/034-platform-boundaries.md)). Agent runs are listed with
`sessionLog.enabled` only: without it none is stored, and a request in Slack is "a private step" outside its channel.
The console's page Flows, `/flows/<id>`, and `GET /api/v1/flows?about=` of the [task API](api/tasks.openapi.yaml) show
the same to everyone who may use them, for an id, a ticket key, or the link of a merge request or a thread. They show
what anyone in the company may read, whoever asks; a request in Slack without a stored run is always private there.
`flow` is a built-in route name: a route or an agent of yours with that name stops the start, so rename it.

`moose_flows_stuck{reason}` is the number of flows with a stuck step, read once a minute. A stuck row without a flow id
counts as one. Every Pod exports the same total, so do not add them up:

```promql
max by (reason) (moose_flows_stuck) > 0   # for: 5m
```

It is absent while the database does not answer. `dead`, `unknown` and `failed` count for 24 hours, then the alert ends
by itself; `flow` still shows them.

| `reason` | Means | Look at |
|---|---|---|
| `unclaimed` | due for 10 minutes, and nobody took it | Is a worker, job runner or executor for it running, and its feature on? After `stop writes`, jobs count too; a held action or reply does not while it is tried again |
| `lease_lost` | taken, and its lease ended 10 minutes ago | the same: no other Pod took it over |
| `dead` | a delivery failed on every try | `last_error`; "A finished job whose feature is off" above revives one |
| `unknown` | an action, ticket or reply that may or may not have happened, and that Moose no longer looks for | check the target by hand before you repeat it |
| `failed` | a run, job or reply failed and was not tried again | the error in `flow`, then ask again |

To find the flows, as `moose_app`; then `flow <id>` where its thread is. Each flow that counts is here, and some that do
not, such as a failed run that was tried again or an action that a freeze holds. Where `flow_id` is empty, ask `flow` in
the thread that the row names, or `flow <merge request link>` for a review. Where it names only a session,
`SELECT key FROM session_keys WHERE session_id = '<session_id>'` gives the thread, `slack:<team>:<channel>:<thread>`.
Without a row the session was merged: look again with its `merged_into` from `sessions`. For a `code` job,
`SELECT origin FROM code_changes WHERE session_id = '<session_id>'` names the thread that asked, also after an undone merge.

```sql
SELECT e.flow_id, e.id, e.session_id, substring(e.payload::text from '"channel":"([^"]*)"') AS channel,
  coalesce(substring(e.payload::text from '"threadTs":"([^"]*)"'), substring(e.payload::text from '"ts":"([^"]*)"')) AS thread_ts,
  e.kind, e.state, e.not_before, e.last_error FROM inbox_events e LEFT JOIN session_leases l USING (session_id)
  WHERE (e.state IN ('queued', 'claimed') AND e.changed_at <= now() - interval '10 minutes' AND (l.held AND l.expires_at > now()) IS NOT TRUE)
    OR (e.state = 'dead' AND e.changed_at > now() - interval '1 day');
SELECT flow_id, id, keys, route FROM runs WHERE state = 'failed' AND ended_at > now() - interval '1 day';
SELECT flow_id, id, session_id, spec->>'project' AS project, spec->>'iid' AS iid, kind, state, result->>'reason' AS reason FROM workspace_jobs
  WHERE (state = 'queued' AND changed_at <= now() - interval '10 minutes')
  OR (state = 'running' AND lease_expires_at <= now() - interval '10 minutes') OR (state = 'failed' AND changed_at > now() - interval '1 day');
SELECT flow_id, id, channel, thread_ts, type, state, due_at, expires_at FROM actions WHERE (state = 'pending' AND expires_at <= now() - interval '10 minutes')
  OR (state = 'approved' AND coalesce(due_at, decided_at) <= now() - interval '10 minutes')
  OR (state = 'executing' AND claimed_at <= now() - interval '10 minutes') OR state = 'unknown';
SELECT flow_id, id, session_id, data->'payload'->'event'->>'channel' AS channel, data->'payload'->'event'->>'threadTs' AS thread_ts, purpose, due_at FROM timers
  WHERE state = 'pending' AND due_at <= now() - interval '10 minutes';
SELECT flow_id, id, (SELECT concat_ws(' ', channel, thread_ts) FROM actions WHERE ticket_id = tickets.id LIMIT 1) AS asked_in, issue_key, state, due_at, error FROM tickets
  WHERE state IN ('pending', 'creating', 'unknown')
  AND (due_at <= now() - interval '10 minutes' OR (due_at IS NULL AND settled_at > now() - interval '1 day'));
SELECT flow_id, id, target, state, error FROM reply_outbox WHERE (state = 'pending' AND greatest(changed_at, retry_at, held_at) <= now() - interval '10 minutes')
  OR (state = 'sending' AND expires_at <= now() - interval '10 minutes') OR (state IN ('unknown', 'failed') AND changed_at > now() - interval '1 day');
SELECT flow_id, id, thread, agent, deadline_at FROM a2a_tasks WHERE ended_at IS NULL AND deadline_at <= now() - interval '10 minutes';
```

## When the database fails

| | |
|---|---|
| Alert admission, the O2 panel | answer as usual |
| Asynchronous entries on the database | answer 503 (Slack: 500, or no ack in socket mode); the sender retries, or reconciliation finds the event |
| Jobs | none is created, claimed or completed |
| Production actions and other writes behind the [write controls](write-controls.md) (KB, Jira, Confluence) | refused |

Each query is cut off after `queryTimeoutMs` (2 s), and waiting for a pool connection counts. `/metrics` has
`moose_db_pool_connections`, `moose_db_pool_max`, `moose_db_errors_total` and `moose_db_schema_ready`.

## Back up

Use the server's continuous backups with point-in-time recovery where it has them (managed PostgreSQL: turn them on and
keep at least 7 days). Also, or otherwise, a daily logical dump, stored encrypted outside the database host:

```sh
pg_dump "$ADMIN_URL" --format=custom --file=moose-$(date -u +%Y%m%dT%H%M%SZ).dump
```

## Restore

Restore into a new, empty database, never over the live one.

1. Stop the writers: scale the bot to 0 and stop the job runners. Alerts are still sent: the admission caller fails
   open.
2. Create the database. With point-in-time recovery, restore the server to the chosen time instead and go to step 4.
3. Create the accounts, then load the dump:

   ```sh
   psql "$NEW_ADMIN_URL" -v ON_ERROR_STOP=1 -f deploy/postgres/roles.sql
   pg_restore --dbname="$NEW_ADMIN_URL" --exit-on-error --single-transaction moose-<time>.dump
   ```

   On a new server, set the two passwords as above.
4. Check: `migrate` against the new database reports the schema current (or applies what the dump predates); as
   `moose_app`, `SELECT name FROM schema_migrations` lists the migrations and `CREATE TABLE x (id int)` is refused.
   Compare row counts of the main tables with what you expect.
5. A reply unsent at the backup may have been sent since. Make the worker look for its marker before posting:

   ```sh
   psql "$NEW_ADMIN_URL" -c "UPDATE reply_outbox SET maybe_sent = true WHERE state IN ('pending', 'sending')"
   ```

   The same for a Jira issue still to be created: search for it first.

   ```sh
   psql "$NEW_ADMIN_URL" -c "UPDATE tickets SET lost_at = now(), since = now() WHERE state IN ('pending', 'failed')"
   ```

6. Point both Secrets at the new database, scale the bot up, check `moose_db_schema_ready` is 1, start the runners.

State after the backup is lost, and older state acts again: replies may be sent again (despite step 5, when the marker
cannot be found), timers may fire again, jobs may run again. Review pending actions and set the stops again before
allowing production actions.

### Rehearsals

| Date | Where | What |
|---|---|---|
| 2026-12-26 | PostgreSQL 17 in local Docker, not staging | dump and `pg_restore` steps 2–4 into a second, new server, with a sample migration and rows |
| 2026-12-26 | PostgreSQL 17 in local Docker, not staging | roles, dump and restore into a second database as a non-superuser administrator; `migrate` over TLS with a private CA |

Rehearse on staging before production depends on the database. Point-in-time recovery has not been rehearsed.
