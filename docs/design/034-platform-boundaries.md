# Moose — Design 034: What belongs in Moose, and where work runs

Status: **proposed**, nothing here is built unless it says so · Date: 2026-12-31 · Builds on: 019 (inbox, jobs), 023 (action types), 026 (extensions), 033 (session log) · Amends: 006, 019 §2, 023 §3 and §4, 032 (§9 below) · Amended by: [036](036-investigation-workspace.md) (proposed: §4, what `run.completed` says and leaves out)

Moose is a platform for agents that do a team's work. Its core takes events in, decides who handles them, schedules and limits the work, and sends results out. How a team triages an alert or when it wants a ticket is not the platform's business.

The code has drifted from that. [AGENTS.md](../../AGENTS.md) says that how a team wants requests handled is a skill pack. But only a mention can be routed to something configured. An alert post goes from `src/entries/slack.ts` straight to `src/triage/`, so whatever should happen after an alert had to be written in `src/`. Tickets for faulty alert rules (032) are the latest example: a policy, its configuration and three tables in the core, for one scenario.

This design draws two lines and adds the few parts that let a scenario live outside.

## 1. Decisions

| # | Decision |
|---|---|
| B1 | The core has no scenario. A scenario is an **agent definition** in the deployment's configuration and the **skill packs** it names. |
| B2 | Moose's own process, the **Runtime**, decides and remembers. Commands, repository code and a tenant's own tools run in a **workspace**. The core knows the workspace's interface, never its back end. |
| B3 | An event goes to **every** agent that subscribes to it, once each. A mention still gets one route. |
| B4 | A model decides whether something should be done. Code decides whether it may be, and does it: a write of Moose's own is a proposal (§5), never an ordinary tool. |
| B5 | A skill pack brings steps, knowledge and scripts. It brings no permission: events, tools, limits and credentials are in the agent definition, which whoever runs Moose reviews. |
| B6 | A test keeps the core from importing scenarios. Today's violations are a list that may only get shorter. |
| B7 | Scenarios move one at a time. The old code is deleted as soon as its replacement works and passes its tests; the two do not run side by side for a trial period. The core comes first, then triage, which changes most, once 033 allows it (§10, §11). |
| B8 | Everything that follows from one event has one **flow id**. Where a flow stands is a query over what is there, not a state of its own (§4). |

## 2. The two lines

**Platform or scenario?** Would another team want this done differently? Then it is a scenario. Would every team need it, and need it to be right? Then it is the platform.

**Runtime or workspace?** Does it run code or commands that Moose did not ship, or read files of a repository? Then a workspace. Does it hold the record, or a credential of Moose's own? Then the Runtime.

| | Runtime | Workspace |
|---|---|---|
| **Platform** (this repository) | entries, inbox, subscriptions, sessions, runs, queue, timers, guards, approvals, stops, delivery | the executor, the runners, the harness adapter |
| **Scenario** (outside) | agent definitions, the text of skills, output schemas | scripts of skills, a tenant's tools ([035](035-tools-and-credentials.md)), the repository and its tests |

What must hold whatever a model says stays in code: at most one ticket, a limit per day, who may start work, stops, redaction, audience. A skill can ask for these, not guarantee them.

**Where the model's loop runs** does not change. Triage and chat loop in the Runtime and send single calls out. A coding or review job loops inside the workspace, in its harness.

**One agent workspace, several back ends.** What an agent asks for is a kind of work; what provides it is a back end, which the deployment chooses.

| Kind of work | For | State |
|---|---|---|
| `command` | one command of a skill pack or a tenant's tool, a new workspace each time | built (`src/sandbox/`, `executor/`) |
| `investigate` | reading code across repositories | not built |
| `code`, `review` | a job with a harness or a review engine | built on registered hosts and Pods (019, 021) |

| Back end | Isolation | State |
|---|---|---|
| Process sandbox (bubblewrap) | namespaces and seccomp, on the kernel of Moose's node; the lightest | built, for `command` |
| Container or Pod of its own | apart from Moose's Pod, on a shared kernel | built, for jobs |
| gVisor, microVM | a kernel of its own, or one in between | later |
| Virtual machine | a machine of its own | registered hosts, for jobs; made on demand: later |

All take calls or jobs in the same form, so no agent definition and no skill names a back end. A back end states how strongly it isolates, and the core refuses work that needs more ([035](035-tools-and-credentials.md) §4). **A workspace is a cache:** conclusions, evidence and patches go back to the Runtime when the call or job ends.

**Where scenario code goes:** a script in a skill pack first; an MCP server if it needs a service of its own; an extension (026) only if it must run in Moose's process.

## 3. Agent definitions

```yaml
agents:
  alert-rule-ticket:
    description: Files a ticket when an alert rule is at fault
    on:
      - event: run.completed
        where:
          agent: triage
          output.verdict: false_positive
          output.confidence: high
          alert.identity: o2          # a stored rule, not a pasted text
          alert.primary: true         # of its incident
          complete: true              # no source, such as a cluster, went unread
        channels: [C0000000A]
        delayMinutes: 10
    packs: [alert-rule-ticket]
    maxRunsPerDay: 50
    mcp: [o2]
    workspace: command            # none | command | investigate | code | review
    chain: agent
    budget: { maxSteps: 20, wallClockSec: 300 }
    reply: none                   # none | thread; in shadow, nobody is told of a ticket that is not there
    actions:
      create_ticket:
        mode: shadow              # shadow | auto | ask
        project: OPS
        labels: [alert-rule]
        about: alert-rule-fault     # agents that name the same one share its tickets
        key: { rules: [{ id: per-cluster, orgs: [prod], names: ["[*]_{rule}"] }] }
        again: { fixedResolutions: [Done], declinedDays: 90 }
        requires: [{ pack: alert-rule-ticket, digest: "sha256:<digest>", argv: [replay-rule, check] }]
        maxPerDay: 5
```

- **`mode` covers only actions, not the reply.** An agent in `shadow` with `reply: thread` still answers in the thread, so the example has `reply: none`.
- **A route is an agent definition without `on`.** `routes.<name>` keeps working and is read as one; its keys are public.
- **`where`** compares named fields with values, all of which must match. No expressions and no code: what needs judgment is the agent's to judge. A field that the event's schema does not have stops the start.
- **Output** has a JSON Schema from the pack, as a routine's classify step has today. A `where` on another agent's `output` is checked against it.
- Startup refuses an unknown pack, server, event or action, a `workspace` nothing provides, and `requires` that names a command its pack does not declare.
- **A pack has a digest** over all its files, which Moose computes when it loads the pack; a run records it beside `metadata.version`. The version is what the author wrote, and the files can change under it. So `requires` pins the digest: with another one the pack counts as not loaded (§12), and whoever runs Moose reviews the script again before they change it.
- **An agent with `actions` names its `channels`** for each event that can come from a channel, or the start is refused: a ticket has other readers than the channel. Without `actions`, a missing `channels` means every channel Moose may read (`slack.allowPrivateChannels`).
- **Subscribed runs have slots of their own,** `agent.concurrency.subscribed` (default 2 per Pod), apart from `total`, as routines have. An alert storm then takes no slot from triage or a question. `maxRunsPerDay` (default 100) limits each agent; a delivery over it ends as dropped and is counted, and the first one of a day is logged as a warning.

**Built:** the section `agents` with its checks (`src/config/agents.ts`), and its runs (§4). For operators: [agents.md](../agents.md). What this section left open:

- Refused as "not built yet": the workspaces `investigate`, `code` and `review`. `command` needs `sandbox.backend`.
- `actions` has `create_ticket` alone, for agents alone: a route refuses it (§5).
- `agents` needs the database and `inbox.triage`, since the inbox is where agents get their events from, and an LLM.
- `on` and `packs` are required; what people ask stays in `routes.<name>`. An agent cannot have the name of a route, also one that an extension adds, or of one in `a2a.agents`, since all are agents in `run.completed`.
- `budget.maxSteps` may not exceed `agent.maxSteps`, nor `budget.wallClockSec` `agent.wallClockSec.event` (default 600).
- `where.agent` may not name what never sends the agent a `run.completed`: the agent itself, triage while it is off, or a route that can only answer privately (§4): with a server with `auth: requester`, `ephemeral`, or open only in DMs. Nor a built-in route, which sends none. Of `a2a.agents` only one in mode `delegate` with the entry `slack`, and not open only in DMs, has runs to follow. With a section in `extensions`, a name that the configuration does not know is checked at startup, once the extensions have said which agents they add.
- `complete` and `alert.primary` are refused beside a `where.agent` other than `triage`: only its event has them. Without `where.agent` they match triage's alone.
- Two entries of one agent that can match the same event have the same `delayMinutes`, since the agent gets that event once.
- A missing `channels` means every channel; an empty list is refused.
- A server with `auth: requester` is refused: an event has nobody to sign for.
- A `where` on `output` must name its `agent`. The configuration is read before the packs, so the field and value are checked at startup after they are loaded (`src/agents/outputs.ts`).
- A pack that only agents name is hidden from every other entry's runs, as one that only routines name is.

## 4. Events and subscriptions

An entry checks the signature, turns what arrived into an event and stores it. It knows no scenario.

| Event | From | Today |
|---|---|---|
| `slack.mention`, `slack.dm` | Slack | routed (one route) |
| `alert.posted`, `alert.resolved` | an alert post in Slack | goes to triage, and to each agent that subscribes |
| `gitlab.comment`, `github.comment`, `*.merge_request` | webhooks | comments that mention the bot; new commits are polled by review |
| `jira.labeled` | a poll of the changelog | not built |
| `job.completed` | the queue | built as `job_done`, to one handler per kind |
| `run.completed` | a run of triage, a route or an agent | goes to each agent that subscribes |
| `run.rated` | a person's rating | not built: triage tells its observers, and a rating as wrong ends a waiting delivery |

**What `where` may name** is in `src/agents/events.ts` (built). The core defines it, and whoever sends an event maps what it knows onto it:

| Event | Fields |
|---|---|
| `alert.posted`, `alert.resolved` | `alert.identity` (`o2`, `text`), `alert.org`, `alert.name`, `alert.priority` |
| `run.completed` | these, with `request` as a third identity; `agent`, `state` (`done`, `budget_exhausted`), `complete`, `alert.primary`, `output.<field>` |

Values are compared exactly, type included, and a field that the event lacks does not match.

**Handing out.** The transaction that stores an event also stores one delivery per matching agent, in the inbox, with the key `<event>:<agent>`. So each agent gets an event once, also when it is delivered again, and one that fails holds back no other: each delivery has an inbox session of its own, as an alert has today, and is linked to the thread's session. Only the deliveries of one agent about one subject (below) share one, so they run one after the other. A rolling update may match with old and new definitions; the key still allows one run per agent. **A Pod claims only deliveries of agents that it has loaded,** as the inbox does with kinds of events, so an old Pod leaves those of a new agent alone.

**Several agents on one event** do not know of each other. One may file a ticket and another prepare a fix. When only one of them should act, that is one decision, so it is one agent with both skills. Two things need care:

- **Replies.** At most one agent per event and place has `reply: thread`; startup refuses two whose filters can both match. While `triage.enabled`, triage counts as one that replies to `alert.posted` in `triage.channels`. The others speak through what they do.
- **The same change.** Agents that may want the same ticket share its key by giving it the same `about` (§5). Without that, each has keys of its own.

**Built** for `alert.posted` and `alert.resolved` (`src/agents/deliveries.ts`, `src/triage/agent-events.ts`), from any channel, whether triage handles it or not:

- **The events.** `alert.posted` is the first post of a firing, as for triage: an edit of it or a repeat is none. `alert.resolved` comes once per firing and channel, since OpenObserve may mark its replies in the thread resolved too; the run finds the thread of such a reply before it starts. Of a text, which names no firing, it comes once per post. Alerts that OpenObserve posts with Moose's own Slack app count: Moose posts no `o2_alert` metadata itself, and Bolt drops its plain messages. The same alert in two channels is two events. The run gets all that the post says of the alert, also what `where` may not name. A text is an alert only as `triage.textAlerts` says, also with triage off. If its metadata event comes after all, that one counts and the text's delivery is dropped.
- **The sender is not checked yet.** Any app that can post in a channel Moose is in can send `o2_alert` metadata, with any org, and so start an agent; triage checks the platform, this does not. So an alert from a platform or org that `triage.platforms` does not list starts no agent, also with triage off, and `create_ticket` checks it again. This guards against a mistaken configuration or source, not against a sender who names a listed platform.
- **Private channels.** Without `slack.allowPrivateChannels` nothing of a post in one is stored for agents. If Slack does not say in a second what the channel is, the delivery asks again before it runs. `slack.allowedChannels` is about what people ask, and does not apply.
- **The run.** Its source is `event`. The event is in `<job_input>`, marked as untrusted, and in `event.json` with `sandbox.dataFiles`. `packs`, `mcp`, `workspace`, `chain` and `budget` bound it. It has no other team's agents and no cluster reader, which a definition cannot name. Its record in the session log belongs to the thread.
- **Slots.** Deliveries have an inbox worker of their own with `agent.concurrency.subscribed` slots, which claims one only for a free slot. So waiting is no try. The agents take turns, so that one in a storm does not hold back another.
- **A failed run** is tried again after 1, 5 and 30 minutes, then the delivery is dead: in the log and the metric, not in the thread. A lost Pod's run goes on elsewhere as §8 of 033 says. `maxRunsPerDay` counts the delivery, not the tries, per UTC day.
- **`delayMinutes`.** The timer's purpose is `agent`. `src/timers/index.ts` calls the handler registered for a purpose in the transaction that marks the timer fired or expired; here it adds the delivery. A timer whose handler fails is tried again until it expires, and is cancelled if the handler fails then too. Timers make no inbox events any more, so one without a handler holds back nothing.
- **A message that was deleted** is no failure. With `reply: thread` the delivery ends as `deleted` before it runs, since its answer could not be placed; otherwise the agent runs.
- **When the event cannot be stored,** Slack sends it again. Triage has then said in the thread that it is off, so only the agents get it. Without Redis only the Pod that said so knows, and another triages it too.
- **The same reply rule, coarser than triage:** the event names the org but not the platform, so an org of the same name on another platform counts as triage's. With `triage.textAlerts` off, a pasted text does not.

**`run.completed`** is sent once an agent has its final answer, in state `done` or `budget_exhausted`. **Built** for triage, routes and agents, those of extensions included (`src/agents/completed.ts`, `src/triage/agent-events.ts`):

| | Triage | A route or an agent |
|---|---|---|
| Says | `agent`, `run`, `state`, `output`, `complete` (false when a source such as a cluster went unread), `alert` with `primary` | `agent`, `run`, `state`, `event` (the name of what started it, `agent.answer` for another team's agent's late answer, and its id, the inbox's key; a mention that did not go through the inbox has none), and the `alert` of that event, without `primary` |
| Key | the run: each conclusion, an incident's update too, has one of its own | the event that it handled and the run's name in it, so handling it again sends no second one |
| Stored | after the run ended, with retries | in the transaction that stores the result (033 §4, step 6). Without the session log or the inbox, for a run that the log does not take, or when Slack does not say in a second what the channel is: after the answer, with retries; the thread, or the agent's slot, waits 3 seconds for it, and the rest goes on in the background |
| Subject | the firing | none: each event counts for itself |

- **Triage's way is accepted as it is:** a Pod lost in between may lose the event, or send a second one with a new key, which the rule for conclusions below makes harmless. Its observers are told side by side, and none waits for another. A shutdown waits for what is being sent, a route's or an agent's too, within `agent.drainSec`; then the tries end, and what may be lost is in the log.
- **No conclusion, no event:** triage's first look sends none, also when the full run fails and the first look stays, and neither does a follow-up's answer, which so ends no wait. A run that ends `done` with nothing to post sends none either. With `reply: none` an agent's answer is for the record alone, but there must be one: a run without text ends `failed`, which sends none.
- **The event may come before the answer is in the thread:** it is stored with the result, and the reply goes out after. An agent that reads the thread needs `delayMinutes`.
- **A route's or agent's event has no text.** It would have only structured output, and neither has a schema for that yet.
- **A contradiction does not reach down a chain.** An agent's event names no subject of the alert before it. A run that was contradicted before its result was stored hands nothing on; once it has, a new conclusion of triage does not stop the agents that follow it.
- **`alert.primary`** is read from the incident tables when the event is stored and again before the run. It is true for an alert in no incident, so always without `triage.grouping`. A `request` has none.
- **Private runs send none:** an ephemeral answer, data of the asker (033 §2), and any run in a DM or group DM, whatever the configuration. One in a private channel sends only with `slack.allowPrivateChannels`, as its alert post does. A place that Slack does not describe may be a group DM, so it sends none; while Slack gives no answer, nothing is stored and it is asked again.
- **Nothing of a private place is stored for an agent,** neither channel id, thread nor session key. A conclusion shown in a public and a private thread keeps only the public one. Its alert's session key is kept too, and all threads of the alert share that session, so a deletion in the private one still stops the delivery. If the private thread's alert has a session of its own, as another alert of the incident may, a deletion there is checked when the event is stored, but not after.

**Several conclusions about one thing.** An event may name its **subject**, for a triage the firing, and two times: when `triage again` was asked for (none for the first triage) and when it concluded. Per agent and subject two conclusions are kept, also when no delivery waits: the one **asked for last** (of several with the same time, the one that concluded last) and the one that **concluded last**. Of two that no time tells apart, one that does not match counts as the later.

**The agent acts only while both match `where`.** So an update of the first triage that contradicts a later `triage again` stops a ticket, and one that agrees again lets it go on. For one agent and one subject:

- When both come to match, a delivery starts to wait. Its event is that of the conclusion asked for last: while it waits, a newer one of these that matches takes the place of its event and does not restart the wait, and an update of the first triage that agrees with a later `triage again` changes nothing. So the event does not depend on the order of arrival. When one of the two no longer matches, the delivery ends.
- After a delivery was dropped for another reason (a rating, a merge, a refused proposal), one starts again only when there is another event to act on, as after a new `triage again`.
- **One from a channel that `channels` does not list** is kept only if it does not match, as "does not match" and its times, without what it says. So it can end a delivery, but never start one or replace its event.
- Once a run of the agent has ended with a result for the subject, later conclusions start nothing, and a delivery that is claimed after that is dropped. Since the deliveries share an inbox session, one that starts after a contradiction was lifted waits for a run still under way, and does not act a second time.

- **No loops.** An event carries its depth. An agent gets no event that its own run caused, also through others: after A, then B, A does not start again. Nothing is handed out beyond depth 3: a mention or an alert is 1, its run's event 2, the next agent's event 3. **What Moose did outside comes back through an entry as a new event,** so each entry compares the author with Moose's own account there. A message, comment or label of its own starts nothing, as with comments today. A merge request it opened takes its depth and cause from the record of the run that opened it; without a record it is not handed out.
- **`delayMinutes`** (5 minutes to 14 days, the timers' limits) stores a timer in place of the delivery. A due timer goes to the handler of its kind (033 §6 needs that too). Each has the delivery's own session, so the limit of 5 pending timers per session does not apply across agents. One found more than 6 hours late expires, as timers do, and is counted. When the timer fires, code matches `where` again on the newest conclusion and on what can change without one, such as `alert.primary` after a merge. It drops the delivery if that fails, or if a person rated the answer as wrong. **It checks the same again** before a failed delivery is retried and in the transaction that accepts a proposal, also after an `ask` card is approved, so a contradiction during the run still prevents the write.

**Built** for several conclusions (`src/agents/subjects.ts`, `deliveries.ts`):

- **A delivery names the subject, not an event.** Its event is read when it runs, so a newer one only changes the row. Its kind is `agent.subject:<name>`, which older Pods leave alone. Whether one waits is read from its timer or inbox event, so none that failed for good, expired or was removed is taken for waiting.
- **`toActOn` is the check,** under the subject's lock: when a delivery is claimed, which is right after its timer and before each retry, and again in the transaction that stores the answer in the reply outbox and marks the subject as ended. So no second answer about it is stored; a contradiction that comes after that transaction does not recall the answer. The transaction that accepts a proposal calls it too, again after an approval and when an action is queued (`src/actions/ticket-tool.ts`). A run whose proposal it refused leaves the subject open, also across a lost Pod; a refusal for any other reason does not, and one after the run ended does not open it again. An event without a subject, as in a chain, has nothing to check. A run that it stops ends as `overturned`, with no answer, and does not count as the agent's one result.
- **A rating as wrong** is what 032 counts as one, with one list for both (`AGAINST`, `src/triage/observer.ts`). It is for good, for the triage's record with its later updates: changing the rating changes nothing.
- **An agent with several entries** takes a conclusion in a channel of one that only another entry's `where` matches as a contradiction.
- **What the newest event says** stays in `agent_subjects` until its last change is 180 days old. With `sessionLog`, a deletion of its session stops the delivery, but does not delete it, as with payloads in the inbox.

**One id for the whole flow.** An alert may be triaged by one agent, become a ticket through a second and a fix through a third, over days. The first event's id is the `flow_id` of all of it.

- **Carried by code,** in a column of `inbox_events`, `runs`, `actions`, `workspace_jobs`, `timers`, `tickets` and `reply_outbox`. Whatever is stored while an event is handled takes that event's; no model names or sees it. The columns may be null: rows from before, and those of an older Pod during a rollout, have none and are not filled in later.
- **An event that comes back from outside** (a label on a ticket, a merged request) takes the flow of Moose's own record of that ticket or merge request. Without a record it starts a flow, if it is handed out at all: what Moose did itself is not ("No loops").
- **When two flows meet,** in one ticket or one incident, each keeps its id. The ticket has the flow that created it, and later events on it belong to that one. The other's action names the ticket, so the query shows both ways.
- **In traces and the log** it is the attribute `moose.flow_id` on every span and line of a run, action or job. A flow is not one trace: it may take days, and a trace that long cannot be read or kept. It is no metric label and is not sent to other teams' agents.

**Built:** the columns (with one on `a2a_tasks`, whose late answers outlive their event), with or without the session log, and the attribute. `inFlow` (`src/sessions/cause.ts`) sets the flow in the async context: the inbox worker for each event, and a poller for the record it works on. The stores read it there, so a caller passes nothing. A comment on a GitLab merge request that Moose opened, and a review of its new commits, take the flow of its job. A review of anyone else's new commits has a random id of its own, since no event is stored for them. In an incident or a burst, each alert's id is stored with it, and its triage, updates and notices about its incident have that id, whichever alert, button or Pod brings them about, also after a split; `triage` and `triage again` are a new triage in the flow of the message that asks. An extension that wakes a thread outside an event starts a flow of its own. Without an event, such as a button or a Slack request while `inbox.slack` is off, nothing else has an id. The query is `src/sessions/flows.ts`, used by `flow` in Slack, the task API (`GET /api/v1/flows`), whose answer the console shows, and the metric. Events about tickets are not built.

**Where a flow stands** is asked of those tables, so nothing can disagree with them. For an id, or for the thread, ticket or merge request it touched, the answer lists each step in order: agent or type, state, since when, and what it waits for:

| The step | Then the flow |
|---|---|
| a timer or an approval that is due later; a delivery or job due for less than 10 minutes, or behind another of its session that runs | waits, for a time, for named people or for a free slot |
| an `approved` action that a stop, a freeze, another action on its target or an unreadable user group holds, or that its queue has tried and not ended | waits for its next try or until that ends; what held it is shown as "held earlier", since nothing records the end |
| an action that is `waiting`; a ticket that is `pending`, or `unknown` and still searched for; an open question to another team's agent | waits for its ticket, its next try, or the other team until the deadline |
| a delivery, job, timer, `approved` action, ticket or reply that nobody has taken 10 minutes after it was due, or whose lease ended 10 minutes ago | **is stuck** |
| a dead delivery; an action or reply that is `unknown`, or a ticket once Moose has stopped searching for it; a reply that `failed`; a failed run or job that nothing follows | **is stuck**, with the error |
| every step ended, such as a `shadow` action, and none of the above | has ended |

- **Due** counts from `not_before`, so a delivery between two tries waits. The 10 minutes after a lease are so that a rollout raises nothing. An `executing` action has 10 minutes in all, which is its lease. An `approved` one that waits in a queue, such as a ticket, is due at its next try: each try moves that, also while a stop holds it, so one that nobody takes after the resume is stuck at most 25 minutes later. Any other is due at its approval, or, while it is recorded as held, when it expires: nothing is stored when a freeze ends.
- **What follows a failure** is a later run for the same event, or a later job of the same kind in the same session. A retry after a session merge is not seen, since its job has the other session: the failure counts until its 24 hours are over. While the event is tried again, or the job's end is handled, it is not stuck yet. Another step of the flow does not clear it.

People ask with `@moose flow` in the thread, or `flow` with an id, a ticket key or a merge request's link anywhere. The console's page Flows takes the same, and a thread's link. Any other text that begins with "flow" is a request as before. The question itself is no step and no flow: the one being asked by its event's id, earlier ones by their words. One in the words of a trigger of your own stays as a request that ended.

- **In a thread** an agent's delivery is found by the thread that its event names (migration `20270113000100`). One about a subject does not name it: once it has ended, it is found only with its flow, by another step of the thread. So is one about an `alert.resolved` that came as a reply, which names that reply; `flow <id>` finds both.
- **Rows without a flow id** are listed under "Steps without a flow id": what belongs together is not known.

**Who sees a step** is decided by the place where the question is asked, not by the asker's memberships, with the rule for what one place may be told of another (033 §2). The answer goes to the asker alone, since it mentions approvers.

- A run that is ephemeral or used its asker's own data is private everywhere, with the event that started it. Only a run tells this, and without `sessionLog` none is stored. So a Slack request without a run is shown in its own channel alone, without its error; anywhere else it is a private step. A delivery about a subject goes by the place of its newest conclusion, and shows no error, which may be from another place. A ticket has no session: an action of its flow that asked for it decides. A job goes by its code's project and every thread of the session that stands for its own now, after a merge the one that absorbed it. A code job goes also by where its change was asked for, since a job queued during a merge stays with that session after an undo; without a thread or that place it is private. What code cannot place is private.
- **In the console and the task API** the reader is anyone in the company, whoever is signed in: as in a public channel, but no place is the reader's own. So a Slack request without a run is always private there, and a thread that is private throughout is answered like one that is unknown, also by its link. Code of the bot decides this, before the answer leaves it. Approvers named by their Slack accounts are "its approvers".
- On a GitLab merge request a comment and a reply go by the project, if the log tells that the comment was no internal note. An answer in a discussion, the record of one left out, or a job that a comment asked for (`ask`, `improve`, `review`, `fix`) may be about such a note: it is for the project's members, so it is private everywhere. So is a job that a task's retry runs again, whose key no longer tells who asked. A job that a push, a failed pipeline or a Slack thread asked for goes by the rule above.
- To others it is "a private step" with its state (waiting, running, stuck, ended), without a count. An id, a ticket or a merge request of which nothing may be shown is answered like one that is unknown. In a thread, flows that are private throughout are one line without an id.
- How long an answer takes can hint that a flow in a place that may not be shown exists. That is accepted: only company members can ask.

`moose_flows_stuck{reason}` counts the flows that have a stuck step, each once per reason (`unclaimed`, `lease_lost`, `dead`, `unknown`, `failed`). A stuck row without a flow id counts as one flow. Every Pod exports the same total. The last three are final and count for 24 hours, so that an alert ends; the answer shows them for as long as the rows are kept.

**Not subscriptions:** alert admission and the O2 panel answer a waiting caller, so they stay calls.

## 5. Writes are proposals

023 makes an action a registered type with frozen parameters, checked and executed by code. `create_ticket`, `comment_ticket` and `start_code_job` become such types, run by the bot (`by: "bot"`).

One thing is new: **an action may need no person.** 023 always waits for one. The agent definition says how each type is handled:

| `mode` | |
|---|---|
| `shadow` (default) | checked and recorded; nothing is done |
| `ask` | a card, as in 023, to the action's `approvers` |
| `auto` | done at once, within the limits |

**Who approves an `ask`** is in the definition, `approvers` beside `mode`, in the form of 023 §4. Without it the type's default holds, and a type without a default (`create_ticket` has none) stops the start. 023 also refuses two routes with a common channel that may propose the same type, because there the router's model picks the route and so the approvers. That stays for mentions. It does not apply to subscriptions, where code matches the event; but agents with the same `about` must name the same approvers.

**From `shadow` to `auto`** as 032 asked: a person who answers for the target reads two weeks of recorded proposals and would have accepted at least 80% of them. The change of the configuration says who read them and the count. Code does not check this.

`auto` is only for types that say they allow it. A production action never does, so for a Deployment's restart it stops the start. **Built** for `create_ticket` alone (`src/actions/create-ticket.ts`, `ticket-tool.ts`). Its run kind is `queue`, not `bot`: `do` is replaced by `prepare`, which reads what the decision needs and returns the transaction that queues the write and ends the action, or leaves it `waiting`. An unattended action (`shadow`, `auto`) does not expire while it is held: a stop or an unreadable Jira delays it. An approved `ask` expires as in 023. `shadow` drops an approved action that is not queued; what is queued is written. A retried run words its proposal anew, so the type names one proposal by agent, event and key (`once`), unless that one was voided or failed. A stop of `create_ticket` is a stop of `ticket`; a change freeze and `stop actions` hold neither.

Whatever the mode, code:

- asks the stop switch, as every write does today; `start_code_job` asks for freezes too, and in `auto` it needs an event caused by a person who may start jobs (019 §4), such as the label in §9;
- applies `maxPerDay` and the project, repository and labels of the definition, which the model cannot name;
- builds **the key** from the event, not from the model's text, so that one rule gets one ticket. The patterns are those of `src/tickets/patterns.ts`, matched in linear time; they know no alerts;
- checks **`requires`**: a command whose arguments begin with `argv` ran in this run, and **the latest such one** exited with 0 and printed `{"check": "passed", "event": "<id>"}` as its last line, with the id of this run's event. Exit 0 alone proves nothing: `plan` and `check --help` end with it too. The command reads what it checks from `event.json` (§6), or the model could have it check something else, and it ignores no argument that it does not know. This is how a scenario makes a check binding without its rule being in the core;
- redacts the text and makes it plain, adds the audit entry, and executes it once.

**How `create_ticket` uses `src/tickets/`,** which creates an issue once:

- **One source, `create_ticket`, for all agents,** so that they can share a key. `maxPerDay` is counted per agent from the action's own records, under the source's lock; `src/tickets/` gets the sum of the agents' limits as its own.
- **The key** is `<about>/` and then the target. `about` is the agent's name unless the definition sets it; startup refuses two definitions with the same `about` and another `project`, `key`, `again` or `approvers`. The target is `<platform URL>/<org>/<alert name>`. The first entry of `rules` that matches gives `<id>/<rule>` instead, as `ruleKey` does today: it leaves platform and org out on purpose, so that all orgs it lists share the ticket. With more than one platform, an entry must name its own. An event that is no alert names its own subject in its schema.
- **A key is free again** by the table of 032 §4, which code keeps for every caller: an open issue gets a comment, at most one a day; one closed as fixed over a day ago gets a new issue that links it; one closed in another way holds the key for `declinedDays`. The type stores the key's generation and the day of its last comment, and `src/tickets/` is asked with `<key>#<generation>`, because a key there gets one issue for good. The type locks the key's own row in the transaction that queues an issue or a comment, and reads the generation and the day of the last comment under that lock. It asks Jira for the issue's state before, and starts again if the row has changed since. **`settled` never writes that row:** it ends the action only, and the current issue is read from the `tickets` row of the current generation. **The order in the transaction** is the key's row, then `Tickets.request`, then the action's row, which `settled` does write. So the lock order that `Tickets.request` asks for holds, and the two cannot deadlock.
- **Its end comes later.** `src/tickets/` answers through `settled`, after a stop or a day of retries. So `prepare` may leave the action `queued`: the action is then `waiting`, holds no lease, and ends as `succeeded`, `failed` or `unknown` in the transaction of `settled`. The row for `src/tickets/` and the change to `waiting` are one transaction, so a lost Pod leaves both or neither, and `settled` ends the action from any state that is not final. The type names no target to lock: `src/tickets/` already takes one at a time, and a lock kept by `unknown` would stop the next day's search. This adds a state to 023 §3, and the `queue` run kind.

## 6. Data for the workspace

A check often needs data that the Runtime queries with its own credential, and a script that works on it in a sandbox. Passing it through the model costs tokens, is cut at `agent.toolOutputChars` (16,000), and lets the model change it.

So a read tool's call may name a file: `save_as: "before.json"`. The Runtime stores the result for the run and gives the model the name, size and first lines. `run_skill_command` gets `files: ["before.json"]`, and the sandbox finds them under `/work`. The executor's API takes files already; the tool the model gets does not offer them.

- **What a file holds:** the tool, **the arguments that ran**, the time, and the result, redacted by the tool guard but not cut. A script can so check that it was given the query it needs. The files of one command are at most 4 MB together, which is the executor's limit. A result over that is an error, never a shorter file.
- **`event.json` is always there,** written by code from the event that started the run; the model cannot name a file so. A check takes its subject from it, never from an argument the model chose.
- Files belong to the run and are deleted with it. They have the run's audience.
- Output of a command can be kept as a file in the same way.
- A run that goes on after a lost Pod (033) needs them again: see below.

**Built** (`sandbox.dataFiles`, off by default; `src/sandbox/files.ts`):

- Only MCP tools take `save_as`: they only read. `k8s_read`, peers and Moose's own tools do not. A run gets it when one of its packs can run something.
- A file is JSON `{tool, args, time, result}`; `result` is the redacted text. Code that reads a call's output (evidence, result cards) still gets what it would without `save_as`; only the model gets the preview. Its name is letters, digits, `.`, `_` and `-`, without directories, and is not written twice. A failed call saves nothing.
- All files of one run are at most 16 MiB together. A result that cannot be redacted is not kept.
- `event.json` is what the entry's code puts in `RunInput.event`, redacted, also by the name a value stands under (one that cannot be scanned is not written), and goes with every command of the run. Only a run of an agent has an event so far, so a check must refuse without the file.

**Not built:** keeping a command's output as a file, and keeping files for a run that goes on after a lost Pod: they are in the Pod's memory, and such a run is told to save again.

**Files of a run that goes on** (proposed; build it with 033 step 3, where a run that waited for an approval always goes on without them):

| | PostgreSQL | Artifact store | Ask the model to save again |
|---|---|---|---|
| Retention | deleted in the transaction that ends the run or starts it again; at most a day (033 §8) | a deletion after the commit, which can fail; a lifecycle rule as backstop | nothing is kept |
| `session delete` | in its transaction, with the runs it cancels | needs 033's pending deletions (step 5), not built | nothing to do |
| Audience | read by the run alone, by run id and epoch | the same, and by whoever can read the bucket | the new read is checked as any call |
| Size | up to 16 MiB a run, for open runs only; WAL and backups carry it | no concern | none; tokens for the repeated calls |
| Also | works wherever `sessionLog` does | optional today: a deployment without one keeps nothing | the data may have changed or aged out, and the run may not ask again |

**Recommended: PostgreSQL.** A table `run_files (run_id, name, content text, tenant_id)`, written in the transaction that stores the tool result that made the file, so the log never says "saved" for a file that is not there, and read back into `RunFiles` with the transcript, names and total included. A file that the database does not take is the case of today: the run is told to save again. The files live a day at most and are bounded, which is what object storage would be for (033 §2). This replaces the earlier intent to use the object storage of run records.

**`event.json` is not stored again.** The entry's code sets `RunInput.event` from the stored inbox event, which is kept for longer than a run lives (a run woken by 033 §6 names the first one), so building the run again writes the same file. An entry that sets it must take it from the stored payload alone, never from a new read of the platform.

## 7. One kind of job

`src/job-queue/protocol.ts` fixes three kinds, `code`, `review` and `command`, and the table's `CHECK` repeats them. `command` is one scenario, a question about a merge request. A new scenario would need a change of the protocol, the queue, the table and the runner.

```ts
interface JobSpec {
  template: string;                       // "code", "review": what the runner provides; its own configuration says how
  repo?: { name: string; commit: string }; // a name the runner knows, never a URL
  instruction: string;
  inputs: { path: string; content: string }[];
  packs: { name: string; version: string; digest: string }[];
  output: { patch: boolean; schema?: Json };
  limits: { wallClockSec: number; maxTurns: number; maxCostUsd: number };
  workspaceId?: string;                   // for a back end that keeps one per session
  traceparent?: string;
}
```

- A runner claims by template. Its own configuration still names repositories, commands and limits, and it refuses what goes beyond them.
- What happens with the result is not the queue's: `job.completed` goes to whoever started the job. Checking a patch and opening a merge request, and checking lines before a comment is posted, stay in the core, because they are what lets a result out.
- The protocol gets a version and a JSON Schema, so that a back end in another language can be tested against it. Old kinds are accepted for one release: runners and Moose are not upgraded together.

## 8. Where each module goes

| Module (lines) | Stays in the core | Leaves |
|---|---|---|
| `rule-tickets` (757) | the linear patterns | everything else (§9) |
| `tickets`, `replies` | all | |
| `agents` (new) | all: definitions, subscriptions and deliveries (§3, §4) | |
| `incident-record` (880), `handover` (700) | the record and who is responsible, as task data | the drafts' prompts and form |
| `skills` (1,749) | the clients they call, saving to the knowledge base as an action | prompts and steps |
| `review` (1,862) | which lines may be commented on, posting once, resolving | when to review, what is worth saying |
| `code-changes` (1,027) | patch checks, the publisher | when to start, the prompt |
| `triage` (4,214) | reading an alert post, one handling per firing, grouping, numbered evidence, one reply per thread | phases, questions, verdicts, the output schema, the reply's form |
| `admission` (2,469) | decided on its own: it must answer in seconds and is no agent | |
| `routines`, `catalog`, `actions` | all; the routines' triage digest leaves with triage | |

**The test** (`test/scenario-imports.test.ts`, built) has a list of the core's directories, and **every other directory of `src/` is a scenario**. It reads the imports and fails when a core file, or one directly in `src/`, imports from a scenario. It also fails for a directory that is neither on the core's list nor one of today's eight scenarios (`triage`, `rule-tickets`, `admission`, `review`, `code-changes`, `incident-record`, `handover`, `skills`), so a new one cannot pass as core unseen. `evalset` is a command of its own: what it imports is not checked, and only `src/index.ts`, which starts it, may import it. Today 15 core files import from a scenario. Among them are `inbox/context.ts`, which knows triage's commands, and `actions/route.ts`, which reads an alert post with triage's parser. The list is in the test and names the scenarios each file imports; an entry that no longer holds fails the test too, and none is added (B6).

## 9. Worked through: tickets for faulty alert rules

| # | What happens | Where |
|---|---|---|
| 1 | An alert is posted; triage runs and answers `false_positive` | Runtime |
| 2 | `run.completed` matches `alert-rule-ticket`; a timer waits 10 minutes | Runtime |
| 3 | Nobody contradicted it: the agent runs. It reads the rule and judges whether the rule is at fault | Runtime |
| 4 | `replay-rule plan` checks that the saved rule is the one in `event.json`, and turns it into the range queries to make | command sandbox |
| 5 | The agent makes them through MCP, each saved as a file | Runtime |
| 6 | `replay-rule check` works the plan out again from `event.json` and the saved rule, compares the files' arguments with it, and computes the result. If the rule fires, it prints the line of §5 with the id from `event.json` and exits with 0; otherwise it does neither. It refuses arguments it does not know | command sandbox |
| 7 | The agent proposes `create_ticket` with its text | Runtime |
| 8 | Code checks key, limit, `requires` and stops, creates the issue once and tells the thread | Runtime |
| 9 | Later: an SRE adds the label, `jira.labeled` starts another agent, which proposes `start_code_job` | Runtime, then a coding workspace |

"Fix it directly" is a second definition on the same event. Neither names the other.

**What changes in 032**

| 032 | Now |
|---|---|
| K3: code decides from structured fields and its own replay; the model never calls Jira | **In part.** The model decides whether the rule is at fault and proposes. Code still files, and still only within the limits |
| K1, K2, K4 to K9 | Kept, as limits, keys and skills. K4's table is `create_ticket`'s (§5) |
| §2: `o2` alerts, nothing unread, the primary of its incident | Kept, in `where` |
| K10: no ticket unless the replay reproduces the firing | Kept through `requires`. The replay is now the pack's, run on data that code fetched |
| §2: `rule_fault` in triage's schema | Goes. The new agent judges it, at the price of one more run per false positive |
| §3: `src/rule-tickets/replay.ts` | Becomes the pack's script, with its tests |
| §9: `ruleTickets`, `src/config/rule-tickets.ts` | Go. `run.completed` and the agent definition replace them. `TriageObserver` stays until triage moves: it is how triage sends the event |
| The record of which firings were reported, which admission's duplicate check asks | Goes with triage. Without triage, admission then cannot tell that a firing was already reported: the check gives no answer, as today without triage. How admission asks it after the move is settled before phase 4 |
| §9: `rule_tickets`, `rule_overturns` | Dropped a release after the code. The order of conclusions (§4) does what `rule_overturns` did |
| §9: `rule_firings` | Nothing writes to it any more, but it stays until §13, question 1 is settled: replaying a **new** rule on earlier firings (032 §6) needs that history. Its labels are not redacted, so the purge of all three tables after 180 days moves to the core and runs until they are dropped |
| §11, phase 1b | The policy is not built in the core. What 1b has built stays |

The model's judgment varies more than code's. The pack starts in `shadow`, which files nothing, so a person can read its proposals before `auto` is set (§5). `src/rule-tickets` does not wait for that: it is deleted once the pack does its work (decided 2026-12-31).

## 10. With 033

- Subscriptions and `run.completed` need the inbox and, for the result's transaction, 033 step 1. Where a run has no such transaction, and for triage, the event is stored after the run (§4), and a Pod lost in between may lose it. That is no worse than the observer.
- A delivery is an inbox event, so a run it starts has an `origin` and goes on as 033 says.
- An action or job that a run waits for needs 033 step 3. Nothing here waits: the run ends after proposing, and `job.completed` starts a new one.
- Triage is taken apart after 033 step 4, so that its state moves once. **That step is what phase 4 waits for.** If it is late, phases 5 and 6 go first; triage is not moved without it.
- `origin` names one run, so that it is not run twice; `flow_id` joins many. The event has both.

## 11. Phases

| Phase | Adds | Tests | Done when |
|---|---|---|---|
| 0 | the import test and its list | a new import from a scenario fails; a new directory fails; a stale entry fails | built: it runs in CI |
| 1 | agent definitions, deliveries, `run.completed`, timers handled, `save_as` (built, §6), `flow_id` and its query | a flow of three agents with a timer, a job and a label from outside has one id, and the query names the step it waits for; it finds each kind of stuck step; a private step shows no content; rows of an older Pod do no harm; two agents each get an event once with two replicas and a redelivery; one fails, the other does not; an old Pod leaves a new agent's delivery; an update that contradicts the first answer drops a waiting delivery, one that confirms it does not restart the wait or run the agent twice; an update of the first triage after `triage again` starts nothing, but drops the delivery if it contradicts it; a conclusion from a channel that is not listed drops one and never starts one; a contradiction during the run, or before a retry, prevents the write; a merge during the delay drops it; a pack broken for two days loses no delivery; no loop, also through a comment, label or merge request of Moose's own; a storm of events leaves triage its slots; a run over `maxRunsPerDay` is dropped and counted; `actions` without `channels` stops the start; a private run sends nothing; a file over the limit is an error; without `agents`, behaviour is as before | a made-up agent runs on an event with no change in `src/` |
| 2 | 023 phase 1; `create_ticket`, `mode`, `requires` | each limit alone prevents a ticket; `ask` without approvers stops the start; a pack whose script changed under the same version is off; a stop holds it; `auto` on a restart stops the start; a key from hostile text; a proposal without the required command is refused, and so is one after `plan` alone, after a failed `check`, after `check --help`, or whose check ran on another rule; two agents with the same `about` get one issue, others one each; two proposals at once, after the issue was closed as fixed and while it is open, give one issue or one comment; a Pod lost while the ticket is queued; every row of 032 §4's table; an issue that Jira refuses ends the action as `failed` | shadow proposals are recorded |
| 3 | the pack for 032, in `shadow`; `src/rule-tickets` is deleted | the old replay's tests pass on the script; an altered or missing file is refused, and so is an unknown argument; the last line is the one §5 asks for | a real false positive goes through the pack to a recorded proposal, and `src/rule-tickets`, `rule_fault` and `ruleTickets` are gone. A configuration that still has `ruleTickets` stops the start, with a message that an agent replaces it |
| 4 | triage, once 033 step 4 is done (§10) | the evaluation set, before and after | no worse on a set that people labelled, and `src/triage` is gone. Ratings, follow-ups and split or merge stay possible; how is settled before this phase |
| 5 | incident record, handover, code skills | each scenario's tests, on the pack | their directories are off the list |
| 6 | the generic job; then code changes and review | the contract tests on two runners; an old runner with a new Moose, and the reverse | a new template needs no change in Moose, and both directories are off the list |

**A short transition.** People change triage every week, and two versions of it would have to be changed twice. So:

- Phases 1 and 2, the new core, come first and go to `main` in small changes. Without `agents` in the configuration Moose behaves as before; only the `flow_id` is stored, and `@moose flow` answers. There is no long-lived branch.
- Phase 3 proves the core on the smallest scenario. Triage follows as soon as 033 step 4 is done; if that is late, phases 5 and 6 go first (§10).
- While a scenario moves, its old directory gets fixes only, and each fix also adds a case to the tests that the pack must pass. New wishes go into the pack.
- The old code goes in the change that switches the scenario over (B7).

**Accepted when**

1. A second scenario on the same event, "prepare a fix for the rule", is added with configuration and a pack, and `src/` does not change.
2. The command sandbox or a job's back end is replaced by another, and no agent definition or skill changes.
3. For a real alert that became a ticket and then a merge request, `@moose flow` shows every step under one id.
4. The list of the import test is empty but for admission, in whatever order phases 4 to 6 were done.

**Must pass before `src/rule-tickets` is deleted.** The review of this design left four cases open. Their exact rules are settled with the code, and these tests decide; the first and the last exist for today's code in `test/rule-tickets-db.test.ts`:

| Phase | Test |
|---|---|
| 1 | An alert is posted in a channel that is not listed and in a listed one, in either order, the second also after the triage ended: the agent gets one delivery, and replies in the listed channel |
| 1 | A matching conclusion from a channel that is not listed changes nothing, the kept conclusions included. One that does not match, and was asked for last or concluded last, stops a waiting delivery, a retry and a run under way. All orders of up to four conclusions give what the rule in §4 says |
| 2 | A proposal and `settled` for one key run at once, without a deadlock: `settled` writes no row that is locked before `Tickets.request` is called (§5) |
| 1, 2 | A run whose proposal was refused, because its event was contradicted, merged or rated as wrong, does not close the subject: a newer `triage again` that matches starts the wait again |

## 12. Failures

| What fails | Then |
|---|---|
| Database | nothing is handed out; the entry answers with an error and the sender tries again, as today |
| One agent's run | its delivery is tried again, then dead; the others are not affected |
| A pack does not load, or has another digest than `requires` pins | its agent is off and logged, its deliveries wait; the others run |
| Command sandbox | the command fails, so `requires` is not met and nothing is written |
| A definition is removed | nobody claims its deliveries and timers. A sweep ends them as dropped, and counts them, once the agent has been in no Pod's configuration for 24 hours, which is longer than any rollout. Each Pod records the agents it is configured with, also those that are off, so a broken pack loses nothing. Built: every 10 minutes, in the table `agents`, also by Pods without any agent |

`moose_agent_deliveries_total{agent, event, outcome}` counts them (built; `outcome` is `done`, `failed`, `over_limit`, `private_channel`, `superseded`, `deleted`, `cancelled`, `expired`, `overturned`, `unconfigured_platform` or `removed`); `moose_actions_total{type, mode, outcome}` counts proposals.

## 13. Alternatives and open questions

**Not chosen**

- **A workflow engine.** Steps in configuration would be a second programming language. Order and judgment are the skill's; what must hold is the platform's.
- **A list of observers in triage,** as the way to add scenarios. It turns the dependency round, but each scenario is still code in the core. There are two for the transition: `src/rule-tickets`, and the one that sends `run.completed`.
- **Each scenario as an extension.** It would move the code, not the coupling: a release of code for each change of a team's process.
- **The router's model picks one agent per event.** It would run for every alert, and a wrong pick would be silent.

**Open**

1. **History of firings.** 032 §6 replays a new rule on earlier false and real firings. A general query over past `run.completed` events would serve it, for as long as sessions are kept (180 days). To settle before phase 2 of 032 and before `rule_firings` is dropped.
2. **Definitions in one file or one each?** One each would let a team own its own, but who reviews `actions` then?
3. **Example packs.** Should this repository have any, outside `src/`, so that a new deployment starts with a working triage once phase 4 is done?

**To correct when it is built:** AGENTS.md (layout; its "Architecture principles" already say what this design decides; the vocabulary for agent, event and workspace), 023 §3 and §4 (an action without a person), 019 §2 (kinds), 006 (entry and output), 032 as in §9, `docs/how-it-works.html`, `docs/architecture.json`.
