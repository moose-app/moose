# Moose — Design 032: Tickets for faulty alert rules, and fixes from them

Status: **phase 1a built** (shadow, [how to use it](../openobserve.md#faulty-alert-rules-shadow)); of 1b, creating an issue once and the `jira` reply sender are built and have no caller yet; the rest proposed · Date: 2026-12-30 · Builds on: 006 (triage), 013 §8 (live queries), 019 (sessions, reply outbox, coding jobs), [code changes](../code-changes.md) · Amends: 006 §12, 014 §10, 019 §4, 023 H1 and §9 · Amended by: [034](034-platform-boundaries.md) (proposed: §9 there; **do not build 1b's policy in `src/rule-tickets/`**, which goes)

A triage may conclude that an alert is a false positive because its rule is wrong. Today that ends as one line in a Slack thread. With this design Moose replays the rule to check that conclusion, files a Jira ticket, starts a `code` job when an SRE labels it, replays the changed rule, and only then opens a **draft** merge request. A person reviews and merges; Moose then watches whether the rule still fires falsely.

```mermaid
sequenceDiagram
    participant O as O2
    participant M as Moose (code)
    participant J as Jira
    participant S as SRE
    participant R as Coding runner
    participant G as GitLab
    O->>M: alert, and the full triage says false positive, rule defect
    M->>O: replay the live rule over the firing's window
    Note over M: not reproduced: a line in the thread, no ticket
    M->>J: store the evidence in PostgreSQL, then create the ticket
    S->>J: read it, add the start label
    M->>J: poll: who added it?
    loop at most 3 jobs, until the replay passes
        M->>R: instruction from PostgreSQL
        R->>M: patch, rules before and after (or "No change, because …")
        M->>O: replay the new rule on false positives and real firings
    end
    Note over M: never passes: a person is told, no merge request
    M->>G: draft merge request with the replay table
    S->>G: review and merge
    M->>O: 14 days: is the new rule live, does it fire falsely?
    M->>J: the result, then a person closes the ticket
```

## 1. Decisions

| # | Decision |
|---|---|
| K1 | The ticket is created without a click. This ends the rule that only a click writes to Jira (§10). `ticket-create` keeps its click. |
| K2 | Adding the start label starts the work, with no further confirmation. At first only a person adds it. |
| K3 | Code decides from structured fields of the **full** triage run, and from its own replay, whether to file. The model never calls Jira. |
| K4 | One open ticket per **rule**, not per firing or alert id. |
| K5 | Off by default; `shadow` records what would be filed before `on` files it. Moose polls Jira: no webhook, no inbound port. |
| K6 | The label is no authorization by itself: the changelog must show that a configured person added it. |
| K7 | PostgreSQL is the source of truth. The job is told what Moose stored, plus comments by configured people; edits to the ticket are not read. |
| K8 | The triage's diagnosis is a lead, also when the replay reproduces the firing. "No change, because …" is a proper outcome. |
| K9 | Tickets show progress in comments. Moose changes no status and, before phase 4, no label. **A person closes the ticket.** |
| K10 | No ticket unless the replay reproduces the firing; no merge request for a ticket unless the new rule's replay passes. Moose never merges. |

## 2. When a ticket is filed

`false_positive` alone is not enough: it also covers normal behaviour that a sound rule reported. So with `ruleTickets` on, the full run's schema (`src/triage/output.ts`) gains a required `rule_fault`: `none`, `defect`, `priority` or `noise`. `defect`: the alert's own rule fires on a normal state because of its expression, threshold or window.

A triage qualifies when the full run answered `false_positive` with confidence `high`, `rule_fault: defect` and a `rule` text; the alert's identity is `o2` and it is the primary of its incident; and no cluster is listed as unread. Only triages in the channels that `channels` lists count; the others are only counted, never filed or recorded. Alert channels are often private, so leaving those out would leave out most alerts, but listing one is a decision of its own: whoever can read the Jira project then sees its triages, and whoever can read the rule's repository its replay tables. Every other firing with a full answer in a listed channel is recorded: §6 needs the real ones. An alert posted to several channels has one triage and one record, with the first listed channel that shows the answer and may be kept, whichever channel got the alert first.

It then waits 10 minutes. An incident update (`reconclude` in `src/triage/service.ts`) that no longer qualifies, or a person who rates the answer 👎, "real issue" or "wrong conclusion", drops it. Then the rule is replayed (§3); `shadow` only records the result:

| Replay of the live rule | Moose |
|---|---|
| fires | files or updates the ticket (§4) |
| does not fire | no ticket; the thread is told that the diagnosis was not reproduced |
| not possible: a rule §3 does not cover, or one that cannot be read | no ticket; the thread is told why |
| O2 down or slow | tries again for a day after the last check became possible, then as "not possible" |

## 3. Replay

**Why not an instant query.** A rule `min_over_time(x[10m]) > 0` had a period of 30 minutes and ran every 5. A new series was 1 for 30 seconds, then 0. O2 steps through the whole period and fires if any step matches; where the 10-minute window held only the 1s, it did. The triage ran the expression once, got 0, and wrongly blamed partial data. Replayed on the live server as below, the check before the onset was silent, the six from the onset on fired, and the seventh was silent: that is when the alert had recovered.

**How.** Code reads the rule with `GetAlert`, as `src/actions/verify.ts` does, not from the model. A **check** is one `PrometheusRangeQuery` through the tool guard: over the rule's period, at O2's step, the larger of 1 second and period / 256 [4]. The client in `src/mcp/promql.ts` has only two fixed windows; it gains a given start, end and step. The query selects the firing's group (the leader's, of a burst), because the guard cuts long answers. A check fires if any step is past the threshold or, for a rule with one alert per series (`promql_multi_alert`), if the last sample is [4]. An infinite value or NaN never is: O2 v1.3.0 turns it into null before it compares. One difference is left: O2 judges a rule without per-series alerts by the last step past the threshold, so a finite match followed by one that is not finite fires here only. The rule reproduces a firing if the check that ends at the onset, or one a frequency earlier or later, fires.

**Assumptions**: that check ended about at the onset; O2's step is as above (at least 10 seconds before v0.15), though its query API takes whole milliseconds only, so the steps are counted back from the end; O2 v1.3.0 then moves the steps of any range query, its own checks' too, back to multiples of the step (`adjust_start_end`), so unless the period is under 5 or a multiple of 8 minutes, the last step here and O2's can be up to one step (period / 256) apart; the group's labels are labels of the result; O2 saw the data that is there now, so a firing caused by late data does not reproduce. The old rule's replay tests these for each rule, which is why it always runs first.

**The first version covers** PromQL rules on a fixed frequency no longer than the period, where one series is enough to fire. Not SQL and log rules, cron schedules, a count of several series, "must last" (`pending_period_sec`), warning levels, VRL, a rule the guard redacted or cut, or **any setting the code does not know**. Shadow counts each reason.

## 4. One ticket per rule

A rule is often deployed once per cluster, with another alert id and a name such as `[cluster-1]_DiskFull` each time. `rules` (§9) says what is the same rule: the first entry that matches the org and the name gives the key `<id>/<rule>`, where `{rule}` is that part of the name. Without a match the key is `<platform URL>/<org>/<alert name>`, and there is no repository to start in. Patterns are matched in linear time, not as regular expressions. A reproduced firing then:

| The ticket is | Moose |
|---|---|
| not there | files one, within `maxPerDay`; over it, the next firing tries again |
| open | adds a comment with the firings since the last one, at most one a day |
| closed as fixed (`fixedResolutions`), over a day ago | files a new one that links the old one |
| closed as fixed within a day | only records it: the fix may not be deployed yet |
| closed any other way, deleted, moved out of the project or not readable | files nothing for `declinedDays` (90) after noticing: someone decided so |

The alert's thread gets one line saying which. Shadow rows are no tickets once the mode is `on`.

**The ticket** is code's text: rule, alert link, firings, live settings and the replay's result; the triage's `summary`, `cause`, `rule` and actions, marked as unreviewed; a link to the thread, and how to start. Its labels are `labels` and `moose-ref-<id>`, never the start label. The model's text is redacted and plain: no live link, mention or markup of its own, and cut before code's text when the whole is too long. On Data Center its wiki markup is written as character references: a backslash leaves some emoticons working [9]. `ticket-create`'s text, which a person approved, is rendered as before.

**Creating once** (`src/tickets/`, for any caller). Jira documents no idempotency key for creating an issue, so the row comes first and the label finds the issue. The caller writes the row in its own transaction, under its name (`source`) and a `key` that gets one issue at most; a worker that knows the caller leases a due row, commits, and only then calls Jira. The caller is told the outcome in the transaction that records it, and puts it in the thread. The search asks for the label and `creator = currentUser()`, because a clone of the issue keeps its labels.

| Outcome | Then |
|---|---|
| A `writes` stop | not created: waits for as long as the stop lasts, and the day of the next row starts again |
| 429, 401 (a token being replaced), no connection, a certificate that is not trusted | not created: tried again for a day, no sooner than `Retry-After` says (a day at most); then `failed` |
| Other 4xx | `failed`, with Jira's reason in the thread. The next firing tries again |
| Timeout, 408, 5xx, crash before the id was saved, lease lost | `unknown`: search for `moose-ref-<id>` at each poll for an hour, since Jira Cloud's search may lag by minutes [1]. Found: adopted. A search that fails proves nothing and does not end the hour; after a day of them it ends as the next row |
| Still not found | `unknown` for good; the thread is told that it may exist, with the label. A firing a day later searches once more, then files |

`maxPerDay` counts the issues created in the last 24 hours, those that may have been, and those that wait. So a long stop does not end in more than one day's tickets, and over the limit no row is written.

## 5. Starting

Every `pollSec`, each replica searches `project = OPS AND labels = "moose-autofix" AND statusCategory != Done` and reads each issue, its changelog and its comments, outside any transaction:

1. The **start** is the newest changelog entry that added the label. Its id is the job's idempotency key, so two replicas, or two polls, queue one job.
2. Its author must be in `startUsers`. Anyone else, an automation rule included: one comment says who may start work.
3. The repository comes from the rule's entry. None: a comment says so.
4. The live rule must still reproduce one of the key's false positives. Fixed meanwhile, or the data expired while the ticket waited: a comment says so, and no job is paid for that could never pass.
5. With `maxOpen` changes from tickets working or open, under a stop or change freeze, or with O2 down: a comment says why, and the start waits, the oldest first.
6. The job is queued as `request` does today, in the session of the alert's thread.

A start refused in steps 2 to 4 is over: remove the label and add it again, as after a failure. An issue that Moose did not file is never started; a comment tells the person of `startUsers` who labelled it.

**Who may start.** `startUsers` maps a Jira account (Cloud's `accountId`, Data Center's user `key`) to a Slack user in `writeControls.sre`. `src/identity` recognises no Jira account, so an admin would have to link each person anyway.

**What the job is told**: what Moose stored (diagnosis, live settings, when the replay fired), and comments of `startUsers` people that were written, and last changed by one of them, before the start and that everyone may see. That is how an SRE corrects the diagnosis. The issue's own text is never read back, since anyone who can edit it can change it. The "started" comment quotes the instruction and says what was left out. Labelling the ticket that shows the text is the approval 019 §2 wants. It is no approval flow of `src/actions/`: like `@bot fix` it is a request, and nothing is pending.

## 6. The code change

`src/code-changes/` accepts a Slack request or a merge request comment. The ticket is a third origin; a change asked for in Slack behaves as today, without a replay. For a ticket:

- gates and publisher checks are the same; the requester is the Slack user of `startUsers`;
- session and `origin` are the alert thread's. If it has a live change of the repository, the ticket gets the link and nothing starts;
- results go to the thread and to the reply target `{kind: "jira", issueId}` (built; `channel` repeats the issue, so that each is paced by itself). Its sender ends each comment in a visible line `moose-ref-<hash of the idempotency key>`, since Jira hides nothing, and looks for its own comment that ends so after a lost answer. A `writes` stop holds a comment without using up its attempts;
- the title is `Draft: OPS-12 <rule>: fix a false positive`; the commit names `OPS-12`; the description has the ticket's link and the replay table.

**The prompt** says that the diagnosis may be wrong in its cause, its file and its remedy: confirm the cause in this repository first. Find where the rule is really defined, its other instances and the files generated from it. Use only settings the replay covers. Say how much later, or no longer, a real problem would fire. If the cause is not confirmed or lies elsewhere: "No change, because …". Today an empty patch is refused and the agent's words are dropped. For a ticket it ends as `no_change`: the ticket gets the agent's last message as unverified plain text and stays open for a person.

**Where the new rule comes from.** Rules are often generated, so the patch does not show the final expression. The runner's own configuration names a command per repository, like `checks`, that prints **every** rule as JSON, with its org and all its settings, in `GetAlert`'s form. When the job's spec asks for it, the runner runs it on a clean checkout of the base before the agent starts, so that a broken command costs no model call, and on the patch where the checks run: a fresh checkout, none of the agent's processes. It reports the rules that differ, at most 1 MB, so rules changed by accident show too.

The second output comes from repository code the agent may have changed, so it is not fully trusted. What bounds that:

- the base output must equal the live rule in every setting that decides when it fires, or nothing is published: the repository is not what runs;
- it only supplies settings. The firing's record chooses org and server; queries go through the read-only tool and its guard, with at most 4,000 characters, a look-back of at most a day or the old rule's, and 30 seconds each;
- the reviewer sees the diff beside the replayed expression, and after the merge the live rule must equal it (§7).

### Replaying before the merge request

`finish` in `src/code-changes/index.ts` goes from the `job_done` event straight to `publisher.publish`. For a ticket the replay runs between them, in the same handler. The change stays `working` and the event unfinished until the outcome is committed, so a crash only repeats reads; the result is saved on the change, so a retry after a GitLab error does not replay again. The publisher's `gate`, asked before the commit and before the merge request, is also asked before a job is sent back, and for a ticket reads the issue: label removed, ticket closed, task cancelled or writes stopped ends the change. If Jira cannot be asked, the handler tries again. A replay takes at most 5 minutes, 4 queries at once; until the event is done, retries included, the thread's later events wait, as they do for GitLab today.

**What is replayed.** The key's newest 3 false positives and newest 5 firings with verdict `real` that no person rated wrong. First the live rule: a firing it no longer reproduces is left out and named. Then the new rule, at its own frequency from the onset to 60 minutes later, at most 12 checks spread evenly: silent on every false positive, firing on every real one. The table says how much later. A series that lacks one of the group's labels counts against the rule both ways, so a fix that changes the grouping goes to a person.

**Several clusters.** Replayed are the instances the chosen firings came from, each with its own settings; a real firing of one the patch leaves alone proves nothing and is not counted. The table lists all other changed rules as "changed, not replayed".

| Result | Then |
|---|---|
| Passes, with real firings | the draft merge request, with the table |
| Passes, but no real firing could be replayed | the draft; its description and the ticket's comment begin "**Not checked: whether it still catches real problems.**" A rule that never fires would pass too |
| Fires on a false positive, misses a real firing, changes no instance with a false positive, or uses a setting §3 does not cover | sent back: a new job from the same base commit, told the last rule and what it did. At most 2 times; then no merge request, and the ticket and the thread get the table and ask for a person |
| Removes, renames or disables an instance that is replayed, or the base differs from the live rule | no merge request; a person is told, nothing is sent back |
| Inconclusive: no false positive reproduces any more, or O2 fails through the handler's backoff (about two hours) | the same: never counted as passed |

**Afterwards.** `@bot fix` and the fix of a failed pipeline go through `finish` too: rules they change are replayed before the push, the base output then being compared with the rules last replayed; a failure is not pushed or sent back, and whoever asked gets the table. A person's own commit is not replayed; the table names its commit. While a job runs, a removed label or closed ticket cancels it, and a comment says so; once the merge request is open, the label no longer matters. The pipeline watch comments when it is merged or closed.

## 7. After the merge

A merge may deploy, but not at once. So the watch reads the live rule every hour, and 14 days start when it equals the replayed one. If it does not within a day, the ticket and the thread are told: not deployed, or not as replayed.

In the 14 days the ticket gets a comment for a false firing of the key, by the triage's verdict, at most one a day. Nothing restarts by itself: an SRE may label again, and the new job is replayed on that firing too. At the end one comment gives the real and false firings that Moose triaged and suggests closing the ticket or not; with no firing at all, it says that this proves little. Closing the ticket early does not stop the watch; a comment Jira refuses goes to the thread. The watch is a due time in the ticket's row and its counts come from `rule_firings`, so a restart loses nothing.

## 8. Failures and safety

| What happens | Result |
|---|---|
| Jira down | without a connection, rows and starts wait; a 5xx makes a row `unknown` (§4). Comments retry in the outbox. Triage is not affected |
| O2 down | before filing: a day of retries (§2); at the start: it waits (§5); before the merge request: inconclusive (§6); in the watch: read again an hour later |
| Data expired | at the start: refused (§5); before the merge request: inconclusive (§6) |
| Job failed, timed out or refused by the publisher | the reason on the ticket and in the thread; add the label again |
| Merge request closed unmerged | comment, no watch, no restart; the ticket stays open for a person |
| The replay passed, but the rule fires falsely again | a comment (§7), or a new ticket if the old one was closed as fixed over a day ago (§4) |
| Moose loses access to the project | polls fail and are logged; a 404 counts as deleted only while the project itself can be read |
| Database down, or a Pod lost before the triage's row is written | nothing is filed or started; the next firing, or poll, does it |

- **Untrusted text** reaches the triage, the ticket and the job, but cannot choose the project, repository, requester or start. At worst a job writes a wrong patch, and a person reviews a draft. A passed replay does not replace that review.
- **Write controls.** Filing and the comments on repeated firings are `ticket` writes, behind `gateJira`: a `writes` stop holds them, a change freeze does not. Both hold starting, sending back and publishing (`code`).
- **Merging may deploy.** Before phase 2, the project needs what [code changes](../code-changes.md#set-in-gitlab) asks for.
- **Jira.** The account needs Browse projects, Create issues and, new, Add comments; Edit issues only from phase 4 [2]. To check live on Cloud [2] and Data Center [3]: that a `labels` item of the changelog holds the whole list, that a long changelog is not cut, that the create screen has the Labels field, that `creator` can be searched, and that the wiki renderer shows character references as characters.

## 9. Data, metrics, configuration

`code_changes` gains `ticket_id`, `replay` and `replay_attempts`. New tables, with `tenant_id` as in 029:

- `rule_tickets`: key, state (`shadow`, and for a real ticket whether it is wanted, open or closed), its row in `tickets`, stored text (redacted), rule settings (redacted) and replay, origin thread, triage record, last comment, last start, watch. A unique index allows one live ticket per key.
- `tickets` (built): one issue to create, for any caller: source, key (unique together), state (`pending`, `creating`, `unknown`, `created`, `failed`), lease, issue. A table of its own, because the module that creates issues knows no rules, and because a shadow row is one firing, not one ticket. Its text is emptied once the outcome is known; the row stays, since without it the same key would get a second issue.
- `rule_firings`: rule key, alert id, firing (unique), onset, group labels, verdict, `rule_fault`, replay. Kept 180 days. The labels, and the firing's key that holds them, are not redacted: the replay selects by them.
- `rule_overturns`: the firing's id and when a `triage again` that does not qualify was asked for and concluded, for a firing that had no row in `rule_firings` then. It stays beside a row made later. Kept 180 days.

Metrics: `moose_rule_tickets_total{outcome}`, `moose_rule_replays_total{stage, outcome}`, `moose_ticket_starts_total{outcome}`, `moose_rule_ticket_poll_age_seconds`.

```yaml
config:
  jira: { baseUrl: https://jira.example.com, projects: [OPS] }
  ruleTickets:
    mode: shadow                       # off (default), shadow, on
    project: OPS
    channels: [C0000000A]              # required; `slack.allowPrivateChannels` must still allow a private one
    labels: [alert-rule]
    fixedResolutions: [Done, Fixed]    # as Jira spells them
    declinedDays: 90
    maxPerDay: 5
    rules:                             # `*` (the shortest) and `{rule}` match any characters; the first match counts
      - { id: cluster-rules, orgs: [prod], names: ["[*]_{rule}"], repo: monitoring }   # repo: of codeChanges.repos
    autofix:                           # phase 2; absent: tickets only
      startLabel: moose-autofix
      startUsers: { "5b10a2844c20165700ede21g": U0000000A }
      maxOpen: 3
      pollSec: 60
# In the coding runner's own file, under repos.monitoring:
#   rules: { argv: [python3, print_rules.py], timeoutSec: 120 }
```

Startup refuses: a mode other than `off` without `database` and `triage.enabled`, or while an O2 server of `triage.platforms` does not allow `PrometheusRangeQuery`, `tools_call` and its inner `GetAlert`; an empty `channels`; `on` without `jira.baseUrl`; a `project`, `orgs` or `repo` that `jira.projects`, `triage.platforms` or `codeChanges.repos` lacks; a repeated `id`; a name without exactly one `{rule}`; `autofix` without `mode: on` or `codeChanges`; empty `startUsers`, or one whose Slack user is not in `writeControls.sre`; a `startLabel` that is also in `labels` or `jira.labels`. Moose cannot see the runner's file: without `rules` there, the job fails before the agent starts. Runners are upgraded before Moose, because their job schema refuses unknown fields.

### Where the code lives

All of it runs in the bot's process. The agent loop does not change, and triage does not know who uses its conclusions:

```mermaid
flowchart LR
    T["triage<br/>src/triage"] -- "TriageObserver:<br/>concluded, rated" --> P["policy<br/>src/rule-tickets"]
    P --> R["replay of an O2 rule<br/>src/rule-tickets/replay.ts"]
    P -. "next" .-> C["creating an issue once<br/>src/tickets"]
    P -. "next" .-> S["comments<br/>src/replies, a jira sender"]
```

| Part | Knows | Does not know |
|---|---|---|
| `src/triage` | that an observer may be told each full conclusion and each rating, and whether to ask for `rule_fault` | rules' tickets, Jira, `ruleTickets` |
| `src/rule-tickets` | §2 and §4: what qualifies, the rule's key, what an open or closed ticket means | how O2 evaluates, how an issue is created once |
| `replay.ts` | O2's rules and steps (§3) | tickets |
| `src/tickets` | §4's "Creating once" for any caller: row, lease, reference label, search, stops, `maxPerDay` | alerts and rules |

- `TriageObserver` and the conclusion it is told are declared in `src/triage`; `src/rule-tickets` implements them. `src/server.ts` gives triage the observer when `ruleTickets` is on, beside the one that sends `run.completed` to agents (034 §4); the observer says that it needs `rule_fault`, so there is no second setting. An observer never throws, and triage waits for it for 5 seconds at most.
- The observers do not know of each other. A workflow engine waits for a use.
- Not a service of its own: it would need the bot's Jira, O2 and Slack credentials and a reliable way to get conclusions and ratings, for a few rows a day.
- Not an extension (026) yet: extensions get no triage conclusions, O2 queries, Jira or Slack replies. This boundary is what an extension would need.

## 10. What the implementation must correct

"Written only by a click" in `src/integrations/jira.ts`, `README.md`, `docs/how-it-works.html`, `docs/architecture.json` and its HTML; the account's permissions in `docs/slack-requests.md`; the exception of §5 in `AGENTS.md` and 023 H1 and §9; a write by code without an approval step in 014 §10; "Nothing links a triage to a ticket or merge request" in 006 §12; how a coding job may start in 019 §4; the third origin and the replay in `docs/code-changes.md`.

## 11. Phases

| Phase | Adds | Tests | Done when |
|---|---|---|---|
| 1a. Shadow | `rule_fault`, keys, the three tables, the old rule's replay | each condition of §2 alone prevents a row; §3's example fires in the replay and not in an instant query; a per-series rule is judged by its last sample; an uncovered or unknown setting is refused by name; O2 down is not "does not fire"; a hostile 512-character name is matched in linear time; `off` leaves schema and prompts byte-identical | an SRE read two weeks of shadow rows and would have filed at least 80% of those that reproduced |
| 1b. Tickets *(on hold: [034](034-platform-boundaries.md) §9 builds it outside the core)* | filing, comments (creating once and the `jira` sender are built) | two replicas, a lost answer, 5xx and a crash each file one issue; every row of §4's tables; a stop; a channel that is not listed files and records nothing; markup, mentions and a secret in the model's text are harmless on both flavours | a reproduced false positive has one ticket, a second firing one comment |
| 2. Fixes | polling, starts, `no_change`, the runner's `rules`, the new rule's replay | every row of §6's table and §8's; a label by a non-SRE or by automation; an edited comment is left out; one job from two replicas; a crash, cancel or stop during the replay; no commit before a pass; a third failure ends it; a hostile expression is refused; a disabled rule does not pass; a revision by `@bot fix`; a Slack `fix` behaves as today | one ticket ends in a draft with the table, one in "no change", one in a failed replay without a merge request |
| 3. Watch | §7 | the 14 days start only once the live rule is the replayed one; a restart across the deadline gives one result; a ticket closed early | a merged fix has its result on the ticket |
| 4. Automatic label | `autofix.auto: true`, off by default | a start by Moose's own account is accepted only with `auto` | the conditions below hold |

**Before phase 4**: of the last 20 merge requests from tickets at least 80% were merged without a person's commit, and their watches saw no false firing; jobs that no person starts have the gVisor or microVM isolation 019 §4 names, or a new decision there; and everyone who reads the repository may read the triage's sources, since nobody reads the text first.

**Private GitLab.** `codeChanges` with `gitlab.via` is refused at startup today. Phase 2 there needs `publish` in the connector (027's third phase) and a `code` runner inside the network with `hosts: [gitlab]`; phases 1a and 1b need neither. GitHub is out: code changes publish to GitLab only.

**As built, 1a**: a shadow row is one qualifying firing, not one rule, so that each is judged. A qualifying update does not restart the 10 minutes. The channel's privacy is checked when the triage ends, or when a listed channel gets the alert's post after that. A firing has one row however often it is triaged: conclusions are ordered by the `triage again` they come from and by time, so one that is saved late replaces nothing newer, and an incident update of the first triage never makes a row after `triage again`. One that does not qualify deletes the row whatever its channel, before Slack is asked about it. If a `triage again` does so before the firing is recorded, `rule_overturns` keeps the firing's id and the two times, nothing of what was said, and an older conclusion that comes later, as from a listed channel that joins late, records nothing. With no row to lock yet, an advisory lock per firing orders the two. A later `triage again` in an unlisted channel that qualifies does not take that back. Ratings are kept per triage. The final reply waits 5 seconds at most for all this. A rating or such a conclusion that the database cannot take for 6 seconds is lost, and a 👍 does not take back a 👎. A rule that is disabled when it is replayed is not covered. An answer O2 marks as partial counts as O2 down, and so does an alert that `GetAlert` cannot read, unless O2 answers a 4xx such as 404. A failed range query is a 400 in O2 v1.3.0 whatever the cause, timeouts included, so only the texts of its PromQL parser and limits count as a refusal (`o2_rejected`). One of them is a scalar expression without per-series alerts: O2 accepts such a rule, but cannot evaluate it either [5].

## 12. Alternatives

- **Replay after the merge request opens.** A reviewer would spend time on a fix that does not work, and a wrong diagnosis would already have cost a ticket and a job.
- **Give the coding job O2 access.** The host has no such credentials and almost no network (019 §4), and its own test would be its word, not a check.
- **O2's own dry run**, `POST /api/v2/{org}/alerts/evaluate` on its main branch, checks an unsaved alert at past times as the scheduler would [4]. It would replace most of §3, but it is not in v1.3.0, is closed to MCP, and asks for the right to create alerts.
- **An action card (023)** expires in Slack; a ticket waits and is assigned. **A Jira webhook** needs an inbound port.

## 13. Open questions

1. Can each rule repository print all its rules as JSON (§6)? Without that, it gets tickets but no merge requests.
2. How long does O2 keep the metrics? A ticket labelled later cannot start until the rule fires falsely again.
3. How many rules are SQL, or use a setting §3 leaves out? Shadow answers it.

## Sources

Read on 2026-12-30 and 31; nothing was tried on a live Jira.

1. [Search and reconcile](https://developer.atlassian.com/cloud/jira/platform/search-and-reconcile/)
2. [Cloud REST v3](https://developer.atlassian.com/cloud/jira/platform/rest/v3/intro/), its OpenAPI file
3. [Data Center 9.17 REST v2](https://docs.atlassian.com/software/jira/docs/api/REST/9.17.0/)
4. [OpenObserve](https://github.com/openobserve/openobserve), main branch: `src/core/src/alerts/mod.rs` and `dry_run.rs`, `src/promql/src/lib.rs`, `src/api/management/src/request/alerts/evaluate.rs`
5. OpenObserve v1.3.0: `src/core/src/alerts/mod.rs` (the query of an alert), `src/api/search/src/promql/mod.rs` (`search`, always 400), `src/mcp/src/protocol.rs` (`Error <status>: <body>`), and promql-parser 0.11 (`check_ast_for_binary_expr`)
6. [Rate limiting, Cloud](https://developer.atlassian.com/cloud/jira/platform/rate-limiting/): 429 with `Retry-After` in seconds; per issue, 20 writes in 2 seconds and 100 in 30
7. [Adjusting your code for rate limiting, Data Center](https://confluence.atlassian.com/adminjiraserver/adjusting-your-code-for-rate-limiting-987143384.html): 429 with `retry-after`
8. Comments: paged by `startAt`, `maxResults` and `total` in both APIs [2][3]. A text field takes 32,767 characters [by default](https://support.atlassian.com/jira/kb/how-to-resolve-the-exception-comatlassianjiraexceptionissuefieldscharacterlimitexceededexception)
9. Wiki markup: [some emoticons cannot be escaped](https://jira.atlassian.com/browse/JRASERVER-27360); [a character reference as the workaround for a backslash](https://jira.atlassian.com/browse/JRASERVER-76901)
