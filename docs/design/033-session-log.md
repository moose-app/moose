# Moose — Design 033: The session log, and runs that go on after a lost Pod

Status: **steps 1 to 3 built**, of step 4 the tables and the state (§10), the rest proposed · Date: 2026-12-31 · Builds on: 019 (PostgreSQL, inbox, sessions), 014 §4 and §5 · Amends: 014 (§4, §5, §12, §13 Q1), 019 (§1, §2, §3, §5), 023 (§3, "After it ends") · Amended by: [036](036-investigation-workspace.md) (proposed: §2 and step 4, a run that has read code)

Before this design a session was an id with keys: its table for content, `session_entries`, existed, but nothing wrote to it. An agent run lives in the memory of one Pod: when the Pod is lost, the event is handled again from the start, which pays for the same model calls twice and may reach another conclusion.

With this design everything that happens in a session is written to its log, and a run whose Pod was lost goes on from the last entry. Waiting without a Pod, deleting everything a session left behind, and workspaces that can be rebuilt all need this first.

```mermaid
stateDiagram-v2
  [*] --> queued: an event starts it
  queued --> running: a slot is free
  running --> queued: Pod lost, the event is handled again
  running --> waiting: needs an approval, a job or a time
  waiting --> queued: it has arrived
  running --> done: it has answered
  running --> budget_exhausted: its budget is used up
  running --> failed: no answer
```

From `queued`, `running` and `waiting` alike, a run becomes `failed` when it is given up (§5, §8), and `cancelled` when a person stops it, its session is deleted or its asker may no longer ask here.

## 1. Decisions

| # | Decision |
|---|---|
| L1 | The log in PostgreSQL is the only record of a session. Redis is a cache. |
| L2 | A session stores no state. Whether work is open, and when something last happened, are queries. |
| L3 | There is no table of steps: each model message and tool result is a log entry, in pi's own format. |
| L4 | A run is a row in `runs`: what started it, its state, its lease number. Runs of one session may interleave, so every entry of a run names it. |
| L5 | **A run that goes on sends the model exactly what was sent before, and only adds to it.** |
| L6 | There is no second scheduler. An interrupted run leaves its event open, and the inbox hands that event out again. |
| L7 | No transaction is open while Moose waits for a model, a tool, a person or another service. |
| L8 | Private runs, whose answer only the asker sees, are not recorded in detail and do not go on (§2). |
| L9 | Off by default. Each step (§10) can be switched off again, and old and new Pods run side by side. |

## 2. What is written

| `kind` | Written | `body` |
|---|---|---|
| `message` | with the inbox event, in one transaction; a GitLab or GitHub comment by its handler, once it is read and its author's permission checked | who, the text; for an alert its name, labels and status |
| `model` | by a run, one per model message and tool result, as each ends | role, turn, call, tool, whether it failed, whether it belongs to the last turn; the events of messages it was given meanwhile (§6) |
| `result` | with the end of a run | answer or structured output, state, `errorType` |
| `job` | with the end of a coding or review job | job, kind, state, whose code, the outcome's status and reason |
| `action` | with each step of an action, next to `action_audit` | action, event, who |
| `note` | by code | what a reader must know: went on after a lost Pod, stopped by a person |

`body` is what a reader may get. A second column, `data`, is for the run's own code and no reader: the message of a `model` entry in pi's format, the whole `RunResult` of a `result`.

- **What is logged.** What comes through the inbox: Slack with `inbox.slack`, alerts with `inbox.triage`, GitLab and GitHub comments, and another agent's late answer (031 §4), as that agent's message. The O2 panel and routines are not logged yet. A message is stored before its run exists, so it is kept when the run does not start. The code in an `identity link` is left out.
- **Private runs** are those that answer in a channel for the asker alone (`ephemeral`) and those that hold data fetched as the asker: the route's own (`auth: requester`), or in the thread before it, where such answers are marked (`src/replies/relayed.ts`; not those posted before the mark existed, 031 §2). The log has the question, and of the run its state and `errorType`: no answer, no tool result and nothing the model was sent. When its event is handled again it starts again, even if it had ended, as today.
- **Once.** `dedupe_key` is made from the source's own id: `slack:<event id>`, `job:<id>`, `action:<id>:<event>`, and for a run `run:<id>:<epoch>:<n>`, where `n` counts the messages stored by the Pod that holds it, and is `end` for its result. A write whose commit had an unknown outcome adds nothing the second time. Only an event that is new to the inbox writes its message, so a redelivery does not bring back what was deleted.
- **Type of work** is on the run (`chat`, `triage`) or is the job's `kind` (`code`, `review`, `command`), never on the session.
- **Audience.** Each entry has the audience of the place it came from (014 §5), a run's entries that of the thread whose event started it. A Slack channel shared with another company is a `place` with `external`. What is read of a place is kept for a minute. A place whose platform does not answer within a second counts as narrow: what is said there stays there, and what is read there is only its own and public. An internal note in GitLab, and a merge request that only its project's members see, belong to those members, whoever sees the project.
- **`key`** is the session key it came through, as now. A run looks its session up by key at each write, so a merge or its undo while it runs puts every entry in the right session. A row in `runs` names keys and no session, so it needs no move.
- **Redaction** comes before writing, for every message whatever its role. Prompts and most tool results are redacted before the model gets them, but not the error text of an MCP server or arguments that pi repeats in an error.
- **`details`** of a tool result, which the model does not see, are dropped except for named fields, redacted and bounded: the arguments that ran, and what the caller's code needs to go on. For triage that is the ledger's record of the call, for a peer its answer's origin and the keys of its images. The MCP client puts whole unredacted lists there today.
- **The exact copy.** Redaction may change a message, for example `token: expired` in the model's reasoning, and L5 needs the original. So `replay` holds the message as it was sent, with the provider's signed thinking blocks, when either differs from `data`. **It is encrypted** (AES-256-GCM, `src/sessions/seal.ts`), since it counts as unredacted and a backup keeps it longer than the row does. The key is in the environment, never in the database, and each copy opens only as the entry it was sealed for. With another key the run starts again. Only the run itself reads it. It is cleared in the transaction that ends the run or starts it again. A run lives at most a day (§8), and so does its `replay`.
- **Size.** Each text of a message is cut after 16,000 characters, after redaction. Any other entry is stored in its row up to 256 KB. Most tool outputs are at most `agent.toolOutputChars` (16,000 characters, about 4 KB once PostgreSQL has compressed it), an agent's answer 16 KB; a skill file may be larger. An entry over the limit, or with an image, is not stored: its `body` says what is missing, and its run starts again instead of going on.
- **Object storage** is for what is larger by nature, such as images or a job's output, and comes with the first entry that needs it. The row then holds the object's key, size, hash and first lines. The key is recorded for deletion before the upload, and that record is removed with the commit of the entry, so a Pod lost in between leaves no object behind.

## 3. Tables

Step 1:

```sql
CREATE TABLE runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id text NOT NULL DEFAULT …,          -- as in every table (029)
  origin text NOT NULL UNIQUE,                -- its event and its name there, the same when the event is handled again:
                                              --   slack:<event id>:answer, slack:<event id>:<triage record>:full
  event_id uuid,                              -- inbox_events; null when no event started it
  keys text[] NOT NULL,                       -- the session keys it was asked under (§8); its entries go through the first
  work text NOT NULL CHECK (work IN ('chat', 'triage')),
  route text NOT NULL,                        -- who handles it again
  phase text,                                 -- triage: first_look, full, followup
  state text NOT NULL CHECK (state IN
    ('queued', 'running', 'waiting', 'done', 'budget_exhausted', 'failed', 'cancelled')),
  epoch int NOT NULL DEFAULT 1,               -- rises each time a Pod takes the run
  asked_by text,                              -- who may stop it; null for an alert
  asked_at timestamptz NOT NULL,              -- when the event it is for arrived (§8)
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ended_at timestamptz
);
CREATE INDEX runs_open ON runs (created_at) WHERE state IN ('queued', 'running', 'waiting');
CREATE INDEX runs_event ON runs (event_id) WHERE event_id IS NOT NULL;
CREATE INDEX runs_created ON runs (created_at);
CREATE INDEX runs_ended ON runs (ended_at);

ALTER TABLE session_entries
  ADD COLUMN run_id uuid, ADD COLUMN dedupe_key text, ADD COLUMN data json,
  ADD COLUMN asked_at timestamptz;            -- when what it belongs to was asked (§8)
CREATE UNIQUE INDEX session_entries_dedupe ON session_entries (dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX session_entries_run ON session_entries (run_id, seq) WHERE run_id IS NOT NULL;

ALTER TABLE session_erasures                  -- one row for each key of the session (§8)
  ADD COLUMN key text, ADD COLUMN event text, ADD COLUMN asked_at timestamptz;
CREATE INDEX session_erasures_key ON session_erasures (key, asked_at) WHERE key IS NOT NULL;
```

Step 2:

```sql
CREATE TABLE run_prompts (                    -- system prompt and tool definitions as sent. Many runs share one
  hash text PRIMARY KEY,
  tenant_id text NOT NULL DEFAULT …,
  body json NOT NULL,                         -- pi's leading system message
  used_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE runs
  ADD COLUMN resumable boolean NOT NULL DEFAULT false,   -- begun under `resume`, and every entry stored
  ADD COLUMN private boolean NOT NULL DEFAULT false,
  ADD COLUMN versions jsonb NOT NULL DEFAULT '{}',       -- Moose, pi, model, skill packs
  ADD COLUMN prompt text,                     -- run_prompts.hash
  ADD COLUMN resumes int NOT NULL DEFAULT 0,
  ADD COLUMN active_ms bigint NOT NULL DEFAULT 0,
  ADD COLUMN from_seq bigint NOT NULL DEFAULT 0,   -- started again: only entries after it count
  ADD COLUMN given jsonb;                          -- what its caller has to know of its input at the end: keys and counts (§5)
ALTER TABLE session_entries ADD COLUMN replay json;
ALTER TABLE actions ADD COLUMN run_call text;      -- the call that proposed it: its entry's seq and its place there
CREATE UNIQUE INDEX actions_run_call ON actions (run_call) WHERE run_call IS NOT NULL;
```

Step 3:

```sql
ALTER TABLE runs ADD COLUMN waiting_for jsonb;      -- what it waits for (§6), ids only; set from its first wait on
CREATE INDEX runs_waiting ON runs (id) WHERE state = 'waiting';
ALTER TABLE inbox_events ADD COLUMN added_to uuid;  -- the run that was given this message (§6), until its answer is stored
CREATE INDEX inbox_events_added_to ON inbox_events (added_to) WHERE added_to IS NOT NULL;
```

- **`waiting_for`:** ids and times, no content: what the run waits for (`for`), what did not load when it was to go on (`missing`), what was gone before it waited (`without`), and since when. It stays after the wait, and so tells that the run has waited.
- **`state`:** a run is `running` from when it is submitted, also while it waits for a slot. `queued` is one that a stopping Pod gave back, or that was woken and has not gone on yet.
- **`json`, not `jsonb`,** for messages: `jsonb` refuses `\u0000` and lone surrogates, which logs contain, and reorders keys, which makes the provider's prompt cache miss.
- **`run_prompts`** holds the deployment's own text: bot name, skill packs, tool definitions, servers that are down. Private runs, whose tool list may depend on the asker, have no row.
- **Migrations:** one file per table that is in use already (migrations/README.md). Every new column is nullable or has a constant default, so no table is rewritten, and an old Pod's reads and writes go on. Unique keys do not include the tenant, as in the other tables (029 §2). `session_entries` is empty until step 1 is switched on, so its indexes are built at once.
- **Lock order:** inbox lease; session; job or action; run; entries. A run's write locks its session `FOR SHARE`, as `PgSessions.append` does, then its run. Finishing a job and each step of an action lock the session before their own row, because their entry needs it and a deletion comes from the other side. What works on several rows, such as a sweep or an executor's claim (`ActionService.take`), looks for them first, then locks all their sessions, then the rows. **Several sessions are locked in one statement, in the order of their ids.** One that waited looks again: if a merge has changed which session a key has, it gives the locks back, by a savepoint, and starts over. Taking the new ones on top would be out of order and deadlock. For the same reason a transaction that stores an event holds the sessions of all its keys before it attaches them.

## 4. One request, transaction by transaction

| # | One transaction writes | Then, with none open |
|---|---|---|
| 1 | inbox event, session and key, `message` entry | the platform gets its answer |
| 2 | the worker's claim of the event | read the thread, choose the route |
| 3 | the run, taken with a new `epoch`; its first message | the model answers |
| 4 | the model's message | its tools run |
| 5 | each tool result, as that tool ends | the next request, back to 4 |
| 6 | the run's end, its `result`, `replay` cleared | the reply is rendered |
| 7 | the reply, in the outbox | the reply worker posts it |
| 8 | the event is done | |

- 4 and 5 hold for every step: **what the model wants to call is stored before it is called.** pi waits for its listeners, so a tool or the next request does not start before the commit.
- 6 and 7 need not be one transaction. The event is not done before 8, so a Pod lost between them has the event handled again: the run has ended, its stored result is used without a model call, and the reply's key keeps it from being posted twice. (Not for ephemeral replies and edits, which do not go through the outbox: they may be repeated, as today.)
- Every write of a run includes `UPDATE runs … WHERE id = $1 AND epoch = $2 AND state = 'running'`. No row: the run is another Pod's or was stopped, and this one drops it. The check is the one jobs have (`workspace_jobs.epoch`). A message is not checked against the inbox lease as well: taking the run over raises the epoch, so that would be a statement more for nothing.
- **A run's messages are written one after another,** also those of calls that end together, so that a run never holds more than one connection.
- **After an abort nothing more is logged.** pi reports the calls an abort cut off as failed results, which would look like answers to them. An answer of the model that failed is not stored as a message either.

## 5. Going on

### An interrupted run leaves its event open

This has to change first. When a Pod stops today, runs that still wait for a slot end with "ask again" and their events are done, so nobody goes on. When a lease is lost, the event is handled again, but the old Pod's run may still post what it has, and that reply takes the key of the real one.

So a run gets the abort signal of its event, and three cases become *interrupted*, an outcome of its own. An interrupted run stores no result and posts nothing, and its event stays open:

- **The Pod stops:** the event is handed back, and the attempt does not count. The worker does this today for events still being handled when the drain ends. It has to do it for those whose run never got a slot too.
- **The lease is lost:** the event is handled again once the lease has run out, as today.
- **The log cannot be written:** a failed attempt, tried again later, as a reply that cannot be stored is today (`InboxRun`).

Triage and the routes catch the errors of a run today and finish the event. They have to pass this outcome on.

*(Built in step 2 for every run that comes through the inbox, with the session log on or off. An interrupted triage keeps its claim on its incident, so that no other Pod triages the incident's alerts alone meanwhile.)*

### Finding the run

The event is handled as before, with these differences:

- **The route comes from the run,** if the event has one. The router's model is not asked again, since it could choose another.
- **Starting a run looks for its `origin` first.** None: a new run. Unfinished: it is taken and goes on. Ended: its stored result is returned. So a triage that lost its Pod in the full run does not repeat its first look.
- **What allowed the run is checked again:** Slack's allowlists and whether the route is open to this person here. If not, the run ends `cancelled` and the person is told.

A run belongs to one event. The same alert in two channels is two events, and triage's claim decides between them, as today. Each run of an event has a name that is the same the next time. A triage's names begin with its record, since one event can triage several alerts: `<record>:first_look`, `<record>:full`, `<record>:update:<number>`. Runs that no event starts (triage's sweep, the split button) are recorded but do not go on; the sweep starts new ones, as today.

Taking a run raises `epoch` under a row lock. It waits for a write of the old Pod that is under way, then sees it, and refuses all later ones.

What has no run, such as `kb-collect` or drafting a ticket, is repeated from the start, as today.

### Building it again

1. The leading system message comes from `run_prompts`, the messages from the run's entries after `from_seq`: `replay` where there is one, else `data`. Results of parallel calls go in the order of the calls.
2. **Tools are declared as the log has them** and run by the code of this version. One that is gone, or takes other arguments now, stays declared and answers a call with an error that says so. Tools and skills added by an upgrade are for new runs.
3. What the runner keeps in memory comes from the entries: steps, tool calls, tokens, questions to peers, proposals, refused `submit_output` calls, whether the last turn has begun and why. New evidence is numbered after the highest number there is. `active_ms`, saved with each entry, is the time used; the time without a Pod does not count.
4. Calls without a result are dealt with (below). Then pi's `continue()` sends the next request. If the last entry is the answer or an accepted `submit_output`, the run ends without one.

**Why so exact.** Some models sign their reasoning together with everything before it: system prompt, tool definitions, every message. If a word of that has changed, they [refuse the request](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks) or lose the reasoning. A prompt rebuilt by the new version, or messages with redaction applied, would break it.

**Another model.** The same model is used if it is available, else the next of its chain, without the first one's thinking blocks. Today a run changes its model only before the first answer, and begins anew: `from_seq` then moves past what the first model was sent. Going on with another model after an answer can use the same rebuilding, but is a change of its own.

### Calls without a result

They run through pi's `runToolCall` with the tool guard of this version, like any call.

| Tool | What happens |
|---|---|
| MCP tools that the configuration lists (`mcp.servers[].repeatable`; of `tools_call`, by the tool it runs) | called again |
| Other reads: `k8s_read`, `read_skill` | called again |
| Questions to other agents: `ask_agent` | asked again, as today when an event is handled again |
| `submit_output` | called again: it only checks its arguments |
| `propose_restart` | called again with the same `run_call`: the action that has it is returned, whatever its state |
| `run_skill_command`, and any tool that does not say it may be repeated | not called again. Its result says that the outcome is unknown and has to be checked first |

### Where the Pod may be lost

| Lost | The log has | The next Pod |
|---|---|---|
| before the first message | the run | starts it |
| while the model answers | everything before | asks again: that answer was never complete |
| between an answer and its commit | everything before | asks again. This one paid answer is lost |
| while tools run | the calls, and the results so far | deals with the calls that have none |
| after the last result | all of it | sends the next request |
| after the answer or an accepted `submit_output` | the answer | ends the run |
| after the end, before the event is done | the result | replies |

### Limits

- **At most three times.** The inbox handles an event four times and then gives it up. The transaction that does so ends the event's runs as `failed`, and the thread is told, as today. There is no second limit to configure. A Pod that stops in an orderly way puts its runs back to `queued` and gives its events back, which does not count.
- A run whose time is used up writes its answer in what is left of `finalReserveSec`.
- `active_ms` is as of the last entry. What a run did after that, until its Pod was lost, is not known and not counted: at most one model request or call each time.
- **A run that cannot go on starts again** (`from_seq` moves past its entries): it is not `resumable`, it was written by a pi version this one is not tested to read (`READS_PI`, a fixture for each), its route is gone, its exact copies were encrypted with another key (§2), or its caller wants an output of another schema by now. When a person retries an event that was given up, `revive` does the same in its transaction. `moose_runs_resumed_total{outcome}` counts each case.
- **What a run was told of is kept with it** (`runs.given`): keys and counts that its caller needs once it has ended. A triage is handled again with its incident as it is by then, but the run that goes on knows only the alerts of its first prompt. One that joined in between is not covered by the conclusion, and gets its update as it would have without the loss. Where the run would be about something else by now, its name says so and another run begins: a follow-up is named after its triage, a full run after the groups of its burst.
- **What an event sets off only once is not handed back** (`withoutEvent`): the triage of an alert that a `split`, or an incident or burst without an answer, sets free, and the update of an incident after `split` and `merge`. Handled again, the event would not start these a second time. A Pod that stops ends them with what they have, as before.

## 6. Waiting, stopping, adding

Built in step 3.

- **Waiting is a call without a result, on purpose.** The tool creates the action, job or timer under a key made from the call, and returns what it waits for in place of a result (`waits` in `src/agent/parts.ts`). The other calls of the turn end and are stored. Then one transaction sets the run `waiting`, with the ids in `waiting_for`; what has ended by then is not waited for, and if nothing is left the run goes on at once. It is not the transaction that creates the action, since other calls may still run then, and a card is posted outside any. A Pod lost in between is §5: the call is made again and finds what it made. The event is done, the slot is free, nothing runs.
- **Waiting is part of the run's day** (§8). What takes longer, such as a check next week, starts a new run that reads the log.
- **Waking.** The transaction that ends the action, job or timer takes it off `waiting_for`. If nothing is left, it sets the run `queued` and queues an event for it, under an inbox session of its own (`run:<id>`), so that nothing in the thread holds it back. The event is the first one again, with a key of its own, from which its reply keys are made; it names the first, under which its runs are found. From there it is §5: **the call is made again, and its tool reads the outcome.** So one place words an outcome, nothing has to be redacted and encrypted by whoever ends an action, and a wake too many does no harm: the call waits again. An approval that expires is an outcome too. A second or late outcome finds no run that waits for it and changes nothing.
- **Before it goes on,** all it had when it began to wait must load: a model, its skill packs, and every tool it was told of. If not, nothing is asked or called, it waits again, and the thread is told once what is missing; it looks again every 5 minutes. The action has its outcome, so nobody approves twice. A route that is gone, or closed to the asker, ends the run, and the thread is told. So does anything else that keeps it from going on, as when its day is over: unlike a run that lost its Pod, one that has waited never starts again, since it would ask for the same approval once more. Only a deletion has it start again (§8).
- **Stopping** sets the run `cancelled`, raises `epoch` and cancels its jobs in one transaction. The run's Pod notices at its next write, so no further tool call or reply follows, and looks every 10 s, which aborts a call under way. Actions already executed stay, and those that a person approved; one that needs no approval is void if it has not run. The person who started the run may stop it, and admins; a triage that an alert started, anyone who may use the bot in that channel. In a merged session that is the thread of the command alone: of other threads only an admin stops what an alert started, and the reply does not say that something goes on there. A coding job may outlive its event and have no run, so it is looked for by itself, with the person who asked (`workspace_jobs.asked_by`), until its result is published. The command is answered before the inbox, as `stop` is, or it would wait behind the run it is to stop. Of a run that waits, the timers are cancelled too, and the message that says so has a button that stops this run alone, for the same people.
- **A stop holds for the whole event** of the run, because a triage has several runs. `run_stops` records the event's flow ([design 034](034-platform-boundaries.md) §4) and when it was stopped, and no further run, job or proposal starts for what that flow was asked before. By time as well, since a later comment on the merge request of a stopped flow is in the same flow and is to be handled. A comment that was there before is its author's own request, and is handled too (`Cause.own`). An alert joins no incident whose flow was stopped, since that gets no more updates, and one that joined but is not in the conclusion yet is triaged on its own. A `note` in the log says who stopped it. What others asked in the meantime is not touched. The stop locks the session `FOR UPDATE`, as a deletion does, so that a run starting at the same moment sees it.
- **A Slack message that waits behind a run** of its thread is in the log already (§4). Before a request that follows a turn, the run is given those that wait (`src/sessions/adding.ts`), with pi's `steer()`: one message, each text in tags and cleaned like all untrusted text. One transaction stores it as an entry of the run, whose `body` has the ids of their events (`added`), and marks these events done, with the run in `added_to`. From then on the run's answer is theirs too, and §5 holds for it as for any entry. The transaction that stores the answer as a reply empties `added_to`.
  - **Only to a run that can go on from the log,** or a lost Pod would lose them. Not before the model's first answer, since until then the run may begin again on another model; not in the last turn, which has no tools to follow them up with; and not once it has answered: that answer is not held back, and the message has its own turn.
  - **Only free text, of the same thread.** A message that matches a command or a route's trigger, such as `session delete` or `fix`, keeps its turn and is handled as usual, and so does one with a file, and all that come after it, and what is too much for one run. One of another thread of a merged session is answered where it was asked.
  - What others add is information; rights stay those of the person who started the run. What the run cannot do, such as opening a ticket, it says was not done.
  - **If the run ends without an answer, or starts again,** the same transaction queues these events again. So does the one that completes the run's event, when the run had ended but its answer was stopped, deleted or lost before it was stored. Each is then handled as any event: one that was stopped or deleted meanwhile is refused at its turn. A `cancel` stops them by who wrote them, as it does what waits: those of whoever cancels, or all of them for an admin; the button of a run that waits, only those of whoever started the run. A run that fails has answered: its thread is told.
  - A question beside an alert's triage does not wait for it and stays a run of its own.
- **Timers** go to the handler registered for their purpose, in the transaction that marks them fired or expired (`src/timers/index.ts`). That of the purpose `run` wakes the run. An event that nobody handles no longer holds back its session: a worker passes over the kinds that no worker of its process handles, and they stay queued.

## 7. Reading the log

- `history` and `outline` return entries for an audience, as now, and leave out `kind = 'model'`. The task API and the console therefore never show a model's reasoning. Only the run itself, and triage for its evidence, read `data`.
- **A follow-up question** still reads its thread from Slack, because messages that do not mention the bot are only there. From the log it gets what Slack does not have: results of the session's other threads and merge requests, jobs, actions, and the evidence behind earlier answers, filtered for the place it answers in. A thread in which a triage was posted may use that triage's evidence, as today, whichever channel's post started it.
- **Open work of a session** is: a run `queued`, `running` or `waiting`; a job `queued` or `running`; an action not ended; a pending timer; a late answer waited for. The task states of `src/tasks/` add runs to their query.

## 8. Retention and deletion

- **180 days after the last activity** replaces "after it was written" (docs/database.md); a session in use keeps older entries. The last activity is the time of the newest entry of the session and those merged with it, read by query. All its entries are deleted together, and `history` and `outline` lose their own age limit. No column on `sessions`: updating one in the transactions that hold its row `FOR SHARE` can deadlock two messages that arrive together.
- **A run lives at most a day** from `created_at`, waits included. The hourly pass ends what is older as `failed`, whatever became of its event, and clears its `replay`. It also deletes prompts and ended runs without entries after 180 days.
- **`session delete`** cancels, in its transaction, the session's open runs whose event arrived before the command. Their rows, which hold no content, stay: a late result is refused, and an event handled again finds its run `cancelled`. Other open runs may have read what is deleted, so they start again (§5). A run that waits gets an event for either, since its own is done: to start again in, or to tell whoever asked. Only a run begun under `resume` can: any other ends as well, and whoever asked is told to ask again. All `model` entries of the session go, whenever they were asked: a later run's may quote what is deleted. While the session has an open job, one whose result is still to be posted, or a run to cancel that this person may not stop (§6), the command refuses and says which. A review of the session's merge request, or a question on it, counts, though its job has a session of its own. A job that no runner has touched for an hour is ended instead, as when its runner is lost (cancelled without a word if its feature is off, since nothing would handle its end), and a result that nobody has taken up for a day does not count, so that nothing refuses for good. It refuses because who may read a session may not stop everything in it. Proposals stay as they are: only an approver or the requester ends one, and its entries name just the action. Until step 5 the command says, as today, what it does not cover.
- **What was asked before a deletion stays deleted** (step 1). Ending the run under way is not enough: a triage has several, and other messages may wait behind it. So `session_erasures` records when the command arrived, for each key of the session, merged ones included. For what arrived earlier under such a key nothing is logged, and no run, job or proposal starts, private ones included. This is checked under the session's lock.
  - By key, because keys keep their meaning when sessions are merged or a merge is undone later. An alert is stored under two, its firing and its thread, and grouping moves only the first. Either one counts. After a split they are in two sessions: a run of the alert then locks both when it starts, in the order of their ids, and a deletion in either one reaches it.
  - By the command's arrival, because it may wait behind a run. Messages that arrive after it keep their entry and are handled. Handled again, the command finds its own rows and deletes nothing more.
  - An event that Moose makes from another carries the key and the time of the first: a triage handed on (`command:`, `followup:`), an agent's wake and its late answer. So does a run without an event, such as one of triage's sweep, from its alert. But a person who asks for a triage with a button counts from the click, and a run that a new alert causes counts from that alert, also when it joins an older incident. Such a run gets nothing from before the deletion: no earlier conclusion, evidence or alerts. So a new alert does not join an incident whose content was deleted; it leads one of its own. The same holds for a burst whose triage was stopped, and the alerts that triage answered for are triaged alone.
  - A person whose waiting question is dropped is told so, and an alert's thread that its triage was stopped. A late answer is dropped without a word, also one that would only be posted. Rows in `a2a_tasks` end with the deletion, and a run adds one only under its `epoch` check.
- **Step 5** covers the rest: inbox payloads, task titles and handover notes in the same transaction; objects, Redis keys and traces through a table of pending deletions written with it, tried again until each is confirmed, holding places and never content.

## 9. Connections and load

In one rollout at most `2 × replicaCount × poolSize` connections, plus one for the migration Job with its own account. Twice, because a stopping Pod keeps its pool until its runs have ended (up to `agent.drainSec`), and Kubernetes does not count stopping Pods in `maxSurge`. Two replicas with a pool of 5: 20 + 1. A limit on `moose_app` (`ALTER ROLE … CONNECTION LIMIT`) must not be lower, or new Pods are refused during a rollout.

The log does not need a larger pool, because a run holds no connection between its writes. `agent.concurrency.total` (default 4) bounds the runs of a Pod. Measured with PostgreSQL 17 on the same machine, a pool of 5, entries of 1,000 to 16,000 characters, one per run every 2.4 s:

| Runs at once on a Pod | Write, p50 / p95 | Connections busy, average | Waiting for one |
|---|---|---|---|
| 8 | 10 / 38 ms | 0.04 | 0 |
| 24 | 8 / 14 ms | 0.08 | 0 |
| 100 | 7 / 14 ms | 0.28 | 0 |

A write is six or seven short statements, so add as many round trips to the database. Measured in step 2, with real runs of ten queries (22 messages) and results of 1,000 to 16,000 characters:

| Round trip to the database | Runs at once | One message, p50 / p95 | Added to the run, p50 / p95 |
|---|---|---|---|
| 0.3 ms | 1 | 2 / 4 ms | 0.05 / 0.08 s |
| 0.2 ms | 8 | 4 / 6 ms | 0.10 / 0.10 s |
| 3 ms | 1 | 25 / 37 ms | 0.58 / 0.63 s |
| 3 ms | 8 | 32 / 48 ms | 0.74 / 0.83 s |

The limit for a first reply is one second more at p95. It holds up to a round trip of about 3 ms; a triage's first look has fewer messages than these runs.

**Space,** as an example: 500 runs a day of 20 entries, about 3 KB stored per entry (an estimate), are 30 MB a day and 5 GB in 180 days.

## 10. Steps, and turning back

```yaml
config:
  sessionLog:
    enabled: false     # needs `database`
    runs: "off"        # off | record | resume: every model message is written; a run goes on from them. Needs SESSION_LOG_KEY (§2)
```

| Step | Adds | Switch on | Turn back |
|---|---|---|---|
| 1. The log | `runs`; messages, results, jobs, actions; history from the log; retention and deletion by session (§8) | `enabled`, once every Pod has the version | `enabled: false`. The version before ignores the new columns and deletes entries by their own age again; its `session delete` does not stop runs |
| 2. Going on | every model message and result; `run_prompts`; §5 | `record`: each run is rebuilt from the log at its end and compared with what was sent; a write that fails is counted and does not stop the run. After a week without a difference (`moose_session_log_mismatch_total`): `resume`. Only runs that begin under it go on | `record` or `off`. An older Pod that gets an interrupted event starts it again; reply keys are the same, so nothing is posted twice. Before a version without step 2: `off` on every Pod, then `UPDATE session_entries SET replay = NULL WHERE replay IS NOT NULL` |
| 3. Waiting | §6 | Messages are added to the runs of agent routes wherever `resume` is on. Waiting: `routes.<name>.waits: true`, which gives the route's runs the tool `wait`, once every Pod has the version: an older one would take a run that waits for an interrupted one, and end an action or a job without waking its run. Needs `resume` | remove `waits` and let the runs end, a day at most. Before an older version also: cancel `waiting` runs and the pending timers of the purpose `run`, and let the events `run.woken` finish ([docs/database.md](../database.md#runs-that-wait)). Messages are added to no run under `record`; an older Pod that cancels a run, or has it start again, does not give back those it had |
| 4. Triage | [below](#step-4-triage) | `sessionLog.triage`. An alert ends on the path it began on, and both paths take the claim in Redis | the switch: the state in Redis and `run.json` are still written. Their removal is a change of its own |
| 5. Deletion | §8, everywhere | no switch | before an older version: let the pending deletions finish. It deletes the log only |
| 6. Proof | §12 on a staging system for a week | | |

**Old and new Pods together.** An old Pod neither reads nor writes `runs`. If it takes over an event of a new Pod, it starts from the beginning, and the unfinished row is closed by the hourly pass. If a new Pod takes over an old one's, there is no row, so it starts from the beginning too. The current code passes its database tests on the tables of §3.

**When the database fails.** An event cannot be stored, so the sender tries again, and a new alert's thread is told that triage is unavailable: as today. In step 1 a run's record that the database does not take after a few tries is left out: the answer matters more. With `resume`, a run whose write fails tries again until its lease has run out (30 s) and is then interrupted.

### Step 4: triage

Change 1 of the list below is built; no deployment may switch it on before change 3. Today a triage has two records: what its thread is told of it lives in Redis for 24 hours, and `run.json` in the artifact store holds the same again. A follow-up reads the first and falls back on the second.

```yaml
config:
  sessionLog:
    triage: false    # the triage entry; needs `enabled`, `runs: record` or `resume`, and `inbox.triage`
```

Any other combination stops the start. One switch, because triage has one entry: Slack, with its alert posts, mentions and buttons.

Two things differ from this design's first sketch: bursts are stored too, or a lost Redis splits a burst and triages its groups again, and the snapshot is stored rather than rendered again.

**Where each thing lives**

| What | Written (switch on) | Read |
|---|---|---|
| a run's tool results, with the ledger's note of each call | `model` entries, as today: redacted, as the model saw them | for evidence output |
| a conclusion: the alert, the answer shown, groups, unread clusters, alert folders, and each evidence entry without its output but with the id of its run | a `triage` entry, before the final reply and with each incident update | follow-ups, `write this up`, `handover`, a late thread's observer |
| what a follow-up added: its evidence entries, as above, and what it read or missed | a `triage` entry, before its answer is posted | the same |
| who triages a firing | `triage_firings`, and the claim in Redis as now | `triage_firings` |
| whether a firing was reported (admission's duplicate check) | as its threads | Redis; PostgreSQL only when Redis fails |
| its threads, replies, posted images; bursts; the snapshot the replies show | `triage_threads` and `triage_firings`, then Redis as now | PostgreSQL and Redis, so that a write one of them did not take is not lost: a posted reply's ts, the later snapshot, all threads and burst members. Redis's copy of a member, link or snapshot wins, unless the row's snapshot is later: the rows are redacted |
| the mark of an alert post with metadata, and when a text alert's posts started | Redis, as now; `seen_key` of the text alert's firing, at its first post | Redis, else a thread row of that message whose firing has an alert id (a text alert's own would make its event, handled again, skip it); the latest firing with that title inside `textAlerts.windowMin`, else Redis |
| incidents | PostgreSQL already | |
| ratings, notes, outcomes, `run.json` | the artifact store, as now | the evaluation set and the routines' digest, until they read the log |

- **Memory is a fold, not a value.** It is the latest conclusion, then the later follow-up entries in order, through the `memoryOf` and `withFollowUp` that build it today. Two follow-ups that ran at once numbered their evidence alike, and the later one is renumbered the same way at each read. Nothing reads, changes and writes a shared object.
- **Evidence output** is the text of the tool result in the run's entry; a peer's answer is in the ledger's note. A follow-up still gets its first 1,000 characters. An output that is not stored (an image, an entry over the limit, a write that `runs: record` left out) is shown to the run as "not stored", with its query; it is never left out.
- **The snapshot is stored, not rendered again.** Rendering it again from a `result` would need the links, the incident's list and the unread clusters once more, and another version could render another reply.
- **A `triage` entry** says in `body` only its record and kind; the rest is in `data`, which no reader of the log gets, and `recall` skips it (the `result` says the same). The arguments of an evidence entry are cut to 2,000 characters, so that 60 of them fit the entry; its SQL or PromQL is kept whole.
- **Who may read it** is as today (§7): a thread with this bot's triage reply, in a channel of `triage.channels`, gets that triage's evidence, whichever channel's post started it. The record a reply's metadata names must be the row's.
- **A deletion** is seen as for any work: a follow-up asks `session_erasures` about the firing's alert key and its thread key, since `claimed_at`, and then says the record is gone. It does not fall back on `run.json`. The entries are deleted by §8 as it is, and the deletion clears the rows' `alert` and `snapshot` through `onErase`, given by the code that wires triage, so that no core file imports it. With the session log off, `session delete` calls it too.

**Tables**

```sql
CREATE TABLE triage_firings (
  tenant_id text NOT NULL DEFAULT …,
  firing text PRIMARY KEY,           -- `triage again` has its own
  record text,                       -- run.json's key, and what a reply's metadata names
  alert json,                        -- the firing as its burst knows it, the alert included; labels and names redacted
  claimed_by text,                   -- as the Redis claim: the inbox event, or an id of the claim
  claimed_at timestamptz,            -- the claim, and what follows, hold 24 hours from here
  seen_key text,                     -- a text alert: platform, org, hash of the title
  snapshot json,
  burst_key text, burst_until timestamptz, burst_leader text, burst_joined timestamptz, burst_link text,
  burst_gathered boolean NOT NULL DEFAULT false,
  entries bigint[] NOT NULL DEFAULT '{}',   -- seqs of the latest conclusion and the follow-ups after it
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE triage_threads (
  tenant_id text NOT NULL DEFAULT …,
  firing text NOT NULL, channel text NOT NULL, ts text NOT NULL,
  reply text,                        -- a ts, or one of the two posting marks
  images boolean NOT NULL DEFAULT false,
  PRIMARY KEY (firing, channel, ts)
);
CREATE INDEX triage_threads_message ON triage_threads (channel, ts);
```

- `json`, not `jsonb`, as for messages (§3): a label or an answer may hold `\u0000`.
- A firing key holds its group key, which for a text alert is the title. The rows have a hash in its place, there and in `alert` and `seen_key`: always for a title, else when the redaction finds a secret in it. Redis keeps the key itself. So when Redis has lost a burst whose group keys hold a secret, the members it lost are known by the hashed keys, except where the leader's key or a member Redis still has names the group, and a short reply posted then to a hashed leader names a record that does not exist. Their labels stay redacted: replies show `[REDACTED]`, and the check after a restart says unknown for an alert with such a group. `snapshot` names the key as it is, until it is dropped.
- A conclusion sets `entries` to its own seq, a follow-up appends to it, each in the transaction of its entry. The pointer is a seq, so a merge, an undo or a split moves nothing here.
- The lock order of §3 takes the row after the run and before the entry's insert.
- `claimed_at` runs out after 24 hours, as the Redis key does: the same firing posted later is triaged again, and `split` and `merge` refuse as they do now; a new claim starts the row's snapshot and burst afresh. A re-fire starts nothing, as now. What outlives the day is the row's `entries`, for follow-ups, as long as the session keeps them (§8). The hourly pass drops `snapshot` and `alert` after a day, and rows, with their threads, after 180 days once their entries are gone. Change 2 writes `record` and `entries`.

**Inside an incident join.** The join asks the triage state while it holds a connection and its scope's lock. Those reads and the burst's close use the join's own transaction, one try each, in a savepoint: a second connection could wait for one that the other joins hold.

**Redis lost.** Nothing is claimed twice: the row answers, and fills the claim again. A follow-up reads the log and cites the same ids. A burst keeps its members. Admission's duplicate check asks PostgreSQL only when a Redis command fails, so that a new alert does not wait for the database: a Redis that answers but has lost its data, or a Pod without Redis that restarted, lets a repeated post through the check, and the claim still keeps it from a second triage. Two further windows remain, both of seconds: a text post whose metadata event is not yet handled, and a second post of a text alert before the first was claimed; each costs at most one more triage.

**The path of an alert** is its row. A firing claimed in Redis without a row began on the old path and stays on it, and gets none: follow-ups read Redis, then `run.json`. So does a record whose row never got an entry. Switch on once every Pod has the version.

**Turning back** is the switch. The old path finds Redis and `run.json` as if it had done the work. Before switching on again: `DELETE FROM triage_firings; DELETE FROM triage_threads;`, since rows from before do not know what the old path changed since; their alerts then read as old-path ones.

| What fails | Then |
|---|---|
| Redis | PostgreSQL answers; the marks and first-seen times as above |
| a write of a claim, thread or snapshot that the database does not take | tried as the log's writes are, then the Redis state alone carries on, counted (`moose_session_log_triage_fallback_total`, reads too). An alert is never left untriaged for it |
| the release of a reply that could not be posted | the Pod tries again every 30 s, and before it next claims that thread. A Pod that stops first leaves the mark for the row's 24 hours |
| a conclusion or follow-up entry, in an inbox event | the event is handled again; the entry's key (`triage:<record>:<run id>`) keeps it single |
| the same, with no event (the sweep, the split button) | logged and counted; the reply is posted, and its follow-ups read Redis, then `run.json` |
| the Pod | §5. A conclusion written and not posted is posted by the event's next handling, as now |
| a deletion between a run and its entry | the entry is refused (§8) and the reply says stopped, as now |

**Changes, in this order.** Each leaves the switch off by default.

| # | Change | `src/triage/service.ts` |
|---|---|---|
| 1, built | the switch, the two tables, `src/triage/pg-state.ts`: a `TriageState` over PostgreSQL that also writes Redis; retention and deletion of the rows. With the switch on, claims, threads, replies and bursts survive Redis | no |
| 2 | `Evidence` gets its run's id; conclusions and follow-ups are written as `triage` entries | yes |
| 3 | follow-ups and `threadMemory` read the log, with the path rule. Only with this may a deployment switch on: 1 and 2 are released with it | yes |
| 4 | once it has run for four weeks without a fallback: the switch and the old path go (the Redis state but for the marks, reading `run.json` back, the memory methods). `run.json` is still written | yes |

**Tests.** With the switch on: flush Redis after a triage, and a follow-up cites the same ids with the same links, and the alert posted again starts no run; the same for a text alert. With the clock a day on, a follow-up is answered. `split`, `merge`, a re-fire, a recovery and each rating button pass today's tests on both paths. Switched on and off with a triage under way. Two follow-ups at once. A `session delete`, then a follow-up: nothing of the deleted content, also with `run.json` present. A secret in a tool result is in no `triage` entry.

## 11. What changes in earlier designs

| Design | Now |
|---|---|
| 014 §4: `WorkObject` with `kind`, `runs`, `ledger`, `findings` | A session has no kind. Runs are rows, evidence is the tool results in the log, a finding is a `result` entry, and a later one replaces it |
| 014 §5: a ledger entry's `ref` is the S3 key of the full output | The output as the model saw it is in the log. `E<n>` ids, trust classes and audiences stay |
| 014 §12 P1: a new `src/work/`, with run state in place of triage's `claim` | `src/sessions/` and the steps above |
| 014 §13 Q1: does a question wait for a running full triage? | No. It runs beside it, and entries name their run |
| 019 §1: every run that writes to a session takes the session's lease | A run has a lease number of its own. An alert's triage and a question in its thread hold different inbox leases already |
| 019 §1 and §3: triage's state in Redis, run records in S3 | Until step 4 |
| 019 §2: a lost job runs again from its commit | Unchanged. Only runs in Moose go on from the log |
| 023 §3: an agent run does not wait for an action | It may, from step 3; no tool that proposes one does yet. A feature that wants a new run instead keeps `settled` |
| 031 §4: an agent's late answer starts a new run | Unchanged. That run has an event, and so an `origin`, of its own |

## 12. Tests

- **Every place of the table in §5,** by ending the process there: the calls and answers in the log are not repeated, limits hold over all parts together, there is one reply. The same with an orderly stop, a lost lease and a database that is away.
- **The wire:** the request after going on equals that of a run without a loss, also with another system prompt and tool description in the new version, with redaction that changes the reasoning, and with parallel calls half done.
- **pi:** transcripts written by each supported version are fixtures; an upgrade of pi has to read them, or its runs start again.
- **Two holders:** a write under way during the takeover is seen; a later one is refused. Two events of one firing never take each other's run, and two alerts triaged in one event never share a result.
- **Stop and deletion** during a first look, between it and the full run, before triage's sweep, and with an agent's late answer waited for or on its way: nothing more runs, and no answer is posted. After a deletion, what came before it does not return, also when an event is delivered again, the command is handled again, or sessions are merged or separated. What came after it is answered, and after a stop, what others asked.
- **Concurrency:** steps, takeovers, merges, undos, finished jobs and deletions of the same sessions at once: no deadlock, no entry in the wrong session.
- **Audience:** nothing from a private channel appears in another thread, a merge request or the task API; of a private run, no answer or tool result is stored, also not by a later run in the same DM thread.
- **Redaction:** a marked secret in a message, a tool result, a tool's error, `details`, an argument and the reasoning is in no `body` and no `data`. `replay` is empty after the run, and a day after one that was abandoned.
- **Commands during a run** are carried out, not given to the model.
- **The step before:** its tests pass on the new schema.

**Tried for this design** with pi 1.12.0 and PostgreSQL 17: a run cut after each of its entries and rebuilt from JSON repeated no answer and no finished call, and its last request was the same as without the cut; with the prompt and tool definitions of a new version it was not. 6,900 steps against 1,100 takeovers, 100 merges with their undo and 100 deletions gave no deadlock. The 180-day query took at most 110 ms a batch on 800,000 entries.

## 13. Open

- **Models that check what comes before their reasoning.** Two things a run does today change that by themselves: the last turn has its tools taken away, and old tool outputs are dropped to fit the budget (`src/runs/budget.ts`). A run that goes on does the same as one that was never cut, so this design neither causes nor cures it. It needs a change of its own before such a model is used.
- **Traces.** Whether the tracing back end can delete by session decides whether step 5 deletes them or shortens their retention.
- **The O2 panel and routines.** They have no inbox event, so they could be logged but not go on.
