# Moose — Design 032: Tickets for faulty alert rules, and fixes from them

Status: **proposed**, nothing built · Date: 2026-12-30 · Builds on: 006 (triage), 019 (sessions, reply outbox, coding
jobs), 027 phase 3 (private GitLab only), [code changes](../code-changes.md) · Amends: 006 §12, 014 §10, 019 §4,
023 H1 and §9 (proposed)

A triage may conclude that an alert is a false positive because its rule is wrong. Today that ends as one line in a
Slack thread. With this design Moose files a Jira ticket by itself; an SRE puts a label on it; Moose then runs a
`code` job, opens a **draft** merge request and links it on the ticket and in the alert's thread. A person reviews and
merges. Moose never merges.

## 1. Decisions

| # | Decision |
|---|---|
| K1 | The ticket is created without a click. This ends the rule that only a click writes to Jira (§9). `ticket-create` keeps its click. |
| K2 | Adding the start label starts the work, with no further confirmation. At first only a person adds it. |
| K3 | Code decides from structured fields of the **full** triage run whether to file. The model never calls Jira. |
| K4 | One open ticket per **rule**, not per firing or alert id. |
| K5 | Off by default; `shadow` records what would be filed before `on` files it. Moose polls Jira: no webhook, no inbound port. |
| K6 | The label is no authorization by itself: the changelog must show that a configured person added it. |
| K7 | The job is told what Moose stored when it filed the ticket, plus comments by configured people. Edits to the ticket are not read. |
| K8 | The triage's diagnosis is a lead. "No change, because …" is a proper outcome. |
| K9 | Tickets show progress in comments. Moose changes no status and, before phase 4, no label. |

## 2. When a ticket is filed

`false_positive` alone is not enough: it also covers normal behaviour that a sound rule reported, and `rule` in
`src/triage/output.ts` is optional free text about priority, defects or noise. So with `ruleTickets` on, the full run's
schema gains a required `rule_fault`: `none`, `defect`, `priority` or `noise`. `defect` means that the alert's own rule,
not another alert's of the incident, fires on a normal state because of its expression, threshold or window; `rule` then
says what is wrong. Without `ruleTickets`, schema and prompts stay as they are.

A triage qualifies when the full run answered with verdict `false_positive`, confidence `high` (code already lowers an
answer that rests on peer agents alone), `rule_fault: defect` and a `rule` text; the alert's identity is `o2` and it is
the primary of its incident; no cluster is listed as unread; and its channel is public, or private with
`slack.allowPrivateChannels`, as for `ticket-create`: the project's readers are not the channel's.

It then waits 10 minutes. An incident update (`reconclude` in `src/triage/service.ts`) that no longer qualifies, or a
person who rates the answer 👎, "real issue" or "wrong conclusion", drops it. An update after that adds one comment.
Every firing with a full answer is recorded, qualifying or not: phase 3 needs the real ones.

## 3. One ticket per rule

A rule is often deployed once per cluster, with another alert id and a name such as `[cluster-1]_DiskFull` each time.
`rules` (§8) says what is the same rule: the first entry that matches the org and the name gives the key `<id>/<rule>`,
where `{rule}` is that part of the name. Without a match the key is `<platform URL>/<org>/<alert name>`, and there is no
repository to start in. Patterns are matched in linear time, not as regular expressions. A qualifying firing then:

| The ticket is | Moose |
|---|---|
| not there | files one, within `maxPerDay`; over it, nothing is filed and the next firing tries again |
| open | adds a comment with the firings since the last one, at most one a day |
| open, with its merge request merged | the same, and the comment says the rule still fired after the merge |
| closed as fixed (`fixedResolutions`), over a day ago | files a new one that links the old one |
| closed as fixed within a day | only records it: the fix may not be deployed yet |
| closed any other way, deleted, moved out of the project or not readable | files nothing for 90 days after noticing: someone decided so |

The alert's thread gets one line saying which of these happened. In `shadow` nothing is posted, and its rows do not
count as tickets once the mode is `on`.

**The ticket** is code's text: rule, alert link, how often it fired, the triage's `summary`, `cause`, `rule` and
actions marked as unreviewed, a link to the thread, and how to start (or that starting is off). Its labels are
`labels` and `moose-ref-<id>`, never the start label. The model's text is redacted and rendered as plain text: no live
link of its own, and on Data Center its wiki markup escaped, which `markdownToWiki` does not do today.

### Creating once

Jira documents no idempotency key for creating an issue, so the row comes first and the label finds the issue. The
triage's end writes a row; a unique index allows one live ticket per key. A worker in every replica leases a due row,
commits, and only then calls Jira. The issue's id is saved and names the ticket from then on: a move changes its key.

| Outcome | Then |
|---|---|
| Created | saved; the thread gets the link |
| 429, or a `writes` stop | not created: tried again later, for a day; then given up, and the thread is told |
| Other 4xx | not created: `failed`, with Jira's reason in the thread and the log. The next firing tries again |
| Timeout, 5xx, crash before the id was saved, lease lost | `unknown`: search for `moose-ref-<id>` at each poll for an hour. Found: adopted |
| Still not found after the hour | the thread is told that it may exist, with the label. A firing a day later searches once more, then files |

One empty search proves nothing: Jira Cloud's may lag "from a few seconds to minutes" behind writes [1].

## 4. Starting

Every `pollSec`, each replica searches `project = OPS AND labels = "moose-autofix" AND statusCategory != Done` and
keeps the issues in Moose's own table. For each, outside any transaction, it reads the issue, its changelog and
its comments:

1. The **start** is the newest changelog entry that added the label. Its id is the job's idempotency key, so it is
   handled once, and two replicas queue one job.
2. Its author must be in `startUsers`. Anyone else, an automation rule included: one comment says who may start work.
3. The repository comes from the rule's entry. None: a comment says so.
4. With `maxOpen` changes from tickets working or open, or under a stop or change freeze: a comment says why, and the
   start waits, the oldest first.
5. The job is queued as `request` does today, in the session of the alert's thread (§5).

A start refused in step 2 or 3 is over. To start again, also after a failure, remove the label and add it again.
An issue that Moose did not file is never started. If a person of `startUsers` labelled it, one comment says so.

**Who may start.** `startUsers` maps a Jira account (Cloud's `accountId`, Data Center's user `key`) to a Slack user in
`writeControls.sre`. `src/identity` was rejected: nothing recognises a Jira account there, so an admin would have to
link each person anyway. A reviewed list is no more work, and is how `codeChanges.gitlabUsers` authorizes.

**What the job is told.** Anyone who can edit the issue can change its text, so it is never read back: the instruction
is what Moose stored, which the ticket showed when it was filed. Added are comments of `startUsers` people that were
written, and last changed by one of them, before the start and that everyone may see. That is how an SRE corrects the
diagnosis. The "started" comment quotes the instruction, and says if an edit or a comment of theirs was left out.
019 §2 wants the requester to approve text from a narrower source before a job gets it: labelling the ticket that shows
it is that approval.

**Not another approval flow.** AGENTS.md sends anything that waits for a person's yes to `src/actions/`. A label is a
request, like `@bot fix`: Moose holds no pending action. That rule's list of exceptions gains it.

## 5. The code change

`src/code-changes/` accepts a Slack request or a merge request comment. The ticket is a third origin of the same change:

| Part | For a ticket |
|---|---|
| Gates | those of `request`: `mayWrite`, one live change per session and repository, the session unchanged; then all the publisher's checks |
| Requester | the Slack user `startUsers` names |
| Session | that of the thread the ticket came from. If that thread has a live change of the repository already, the ticket gets its link and nothing starts |
| `origin` | the Slack thread, as today, so that `session undo` and CI failure notices keep working |
| `reply_to` | a new target `{kind: "jira", issueId}`. The result goes to both |
| Branch, title, commit | `<bot name>/<id>`, as today; `Draft: OPS-12 <rule>: fix a false positive`; `OPS-12` in the message, which is fixed text in the publisher today |
| Description | also the ticket's link, and "Not replayed against past data" until phase 3 |

`code_changes` gains a nullable `ticket_id`. A failed pipeline and `@bot fix` on the merge request work as today.

**The `jira` sender** (`src/replies/`) posts comments, each ending in a short reference made from its idempotency key.
After a lost answer it looks for that reference in Moose's own comments, as the GitLab sender does with its marker. Text
is redacted, and on Data Center escaped, so that it mentions no one.

**The prompt** says, besides today's rules, that the diagnosis may be wrong in its cause, its file and its remedy.
First confirm the cause in this repository, including how the evaluator applies the lookback and whether one matching
datapoint is enough to fire. Find where the rule is really defined (a shared library, a template), its other instances
and the files generated from it. Say how much later, or no longer, a real problem would fire. If the cause is not
confirmed or lies elsewhere, change nothing and end with "No change, because …".

**No change.** Today an empty patch is refused ("the run produced no change") and the agent's words are dropped. For a
ticket, a run that `finished` with an empty patch ends as `no_change`: the ticket gets the agent's last message as
unverified plain text, cut with a notice, and the thread one line. The ticket stays open for a person.

**While it runs.** Each poll reads the issue. Label removed, or ticket closed: the job is cancelled and a comment says
so. The publisher's `gate` asks again before the commit and before the merge request; if Jira cannot be asked, publishing
is retried on the handler's backoff. Cancelling the task works as today. Once the merge request is open, the label no
longer matters. The pipeline watch, which already sees that a merge request is no longer open, then also comments
whether it was merged or closed.

## 6. Failures

| What happens | Result |
|---|---|
| Crash between Jira's create and Moose's commit | `unknown`, found by its label (§3) |
| Jira down | rows and starts wait; comments retry in the outbox; `moose_rule_ticket_poll_age_seconds` grows. Triage is not affected |
| Two replicas see one label | one job: the start's id is unique |
| Labelled by someone else, or removed and added again by them | not started, one comment: only the newest addition counts |
| Ticket edited before or after the label | edits not used, and said so |
| Label removed, or ticket closed, mid-run | cancelled; nothing is published after the check |
| Job failed, timed out, refused by the publisher, or given up | the reason on the ticket and in the thread; add the label again |
| Merge request closed unmerged | comment; no restart |
| Rule fires after the merge | comment on the open ticket; a new one once it was closed as fixed for a day |
| Moose loses access to the project | polls fail and are logged; an issue that answers 404 counts as deleted only while the project itself can be read |
| Database down, or a Pod lost before the triage's row is written | nothing is filed or started; the next firing, or poll, does it |

## 7. Safety

- **Untrusted text.** Alert names, labels and log lines reach the triage, then the ticket, then the job. They cannot
  choose the project, repository, requester or start. At worst a job writes a wrong patch, within the publisher's
  checks, and a person reviews a draft.
- **Write controls.** Filing and the comments on repeated firings are `ticket` writes, so `gateJira` must cover them.
  A `writes` stop holds them; a change freeze holds only actions and jobs, so it does not. Both hold starting and
  publishing (`code`). Progress comments go out, as replies on GitLab do.
- **Merging may deploy.** In a GitOps repository the merge is the release. Before phase 2, the project needs what
  [code changes](../code-changes.md#set-in-gitlab) asks for: a protected target branch, two approvals or a code owner
  other than the requester, no secrets or cloud roles on `<bot name>/*` pipelines.

**Jira.** The service account needs Browse projects (search, issue, changelog, comments), Create issues and, new, Add
comments; Edit issues only from phase 4, to add the label [2]. Data Center's reference does not list permissions [3].

Cloud searches with `GET /search/jql` (`nextPageToken`), pages an issue's history at `GET /issue/{id}/changelog`, oldest
first, and takes comments as ADF [2]. Data Center has `GET /search` (`startAt`), `GET /issue/{id}?expand=changelog` and
wiki markup [3].

To check on a live site of each kind: that a changelog item for `labels` holds the whole label list before and after;
that Data Center's changelog is not cut for a long history; that the project's create screen has the Labels field.

## 8. Data, metrics, configuration

Two tables, with `tenant_id` as in 029:

- `rule_tickets`: key, state (`shadow`, `pending`, `creating`, `unknown`, `open`, `closed`, `failed`), lease, issue id
  and key, stored text (redacted), origin thread, triage record, last comment, last start (changelog id,
  Jira account) and its outcome. With the session's jobs and replies it is the audit trail.
- `rule_firings`: rule key, firing (unique, so a rerun counts once), onset, group labels, verdict, `rule_fault`. Kept
  180 days.

Metrics: `moose_rule_tickets_total{outcome}` (shadow, created, commented, capped, muted, dropped, unknown, failed),
`moose_ticket_starts_total{outcome}` (started, refused, no_repo, waiting, published, no_change, failed, cancelled),
`moose_rule_ticket_poll_age_seconds`.

```yaml
config:
  jira: { baseUrl: https://jira.example.com, projects: [OPS] }
  ruleTickets:
    mode: shadow                       # off (default), shadow, on
    project: OPS
    labels: [alert-rule]
    fixedResolutions: [Done, Fixed]    # as Jira spells them
    maxPerDay: 5
    rules:
      # `*` (the shortest) and `{rule}` match any characters; names are tried in order. A renamed id starts new tickets.
      - { id: cluster-rules, orgs: [prod], names: ["[*]_{rule}"], repo: monitoring }   # repo: of codeChanges.repos
    autofix:                           # phase 2; absent: tickets only
      startLabel: moose-autofix
      startUsers: { "5b10a2844c20165700ede21g": U0000000A }
      maxOpen: 3
      pollSec: 60
```

Startup refuses: a mode other than `off` without `database` and `triage.enabled`; `on` without `jira.baseUrl`; a
`project` not in `jira.projects`; a repeated `id`; an org not in `triage.platforms`; a name without exactly one
`{rule}`; `autofix` without `mode: on` or `codeChanges`, or with a `repo` not in `codeChanges.repos`; empty
`startUsers`, or one whose Slack user is not in `writeControls.sre`; a `startLabel` that is also in `labels` or
`jira.labels`. The issue type is `jira.issueTypes.task`.

A `repo:` tag on the rule is only a lead the triage may mention: `o2_alert` metadata carries group labels, not tags, so
code never sees it.

## 9. What the implementation must correct

"Written only by a click" in `src/integrations/jira.ts`, `README.md`, `docs/how-it-works.html`, `docs/architecture.json`
and its HTML; the account's permissions in `docs/slack-requests.md`; the exception of §4 in `AGENTS.md` and 023 H1 and
§9; a write by code without an approval step in 014 §10; "Nothing links a triage to a ticket or merge request" in 006
§12; how a coding job may start in 019 §4.

## 10. Phases

| Phase | Adds | Tests | Done when |
|---|---|---|---|
| 1a. Shadow | `rule_fault`, keys, both tables | each condition of §2 alone prevents a row; one key for two clusters' names; a hostile 512-character name is matched in linear time; an overturned or downvoted answer is dropped; `off` leaves schema and prompts byte-identical | two weeks of shadow rows were read by an SRE, who would have filed at least 80% of them |
| 1b. Tickets | filing, comments, `jira` sender | two replicas file one issue; a lost answer, 5xx and a crash file one; 429 loses none; every row of §3's tables; a stop; markup, mentions and a secret in the model's text are harmless on both flavours | a false positive has one ticket, a second firing one comment |
| 2. Fixes | polling, starts, the ticket origin, `no_change` | every row of §6; label by a non-SRE, by automation, before the ticket is known; an edited comment is left out; one job from two replicas; cancel at each step; a Slack `fix` still behaves as today | one labelled ticket ends in a draft merge request linked in both places, and one in "no change" |
| 3. Replay | §11 | the old expression reproduces a known false positive; a new one that misses a real firing is reported | the merge request shows the table |
| 4. Automatic label | `autofix.auto: true`, off by default | the start is accepted only from Moose's own account and only with `auto` | §12 holds |

**Private GitLab.** `codeChanges` with `gitlab.via` is refused at startup today. Phase 2 there needs, in this order: 027
phase 3 (`publish` in the connector), a `code` runner inside the network with `hosts: [gitlab]`, then `autofix`. It can
be built beside phase 1, which needs none of it. GitHub is out: code changes publish to GitLab only.

## 11. Phase 3: replay

After a merge request opens or changes, Moose's code (no model) runs the old and the new rule over recorded firings
through the org's O2 server, as admission's live check does (`src/admission/live.ts`), and posts the result on it. The
old rule must fire on both the false positives and the real firings of the key, else the replay is **inconclusive**. The
new one must stay silent on the first and fire on the second; the table says how much later.

It evaluates as O2 does (period, frequency, whether one matching datapoint is enough); the old rule's row checks that
code. Expired data, too few real firings or an unreadable rule make it inconclusive, never passed. It blocks nothing.
Rules may be generated, so a command per repository in the coding runner's own configuration, like `checks`, would
print the rule before and after the patch as JSON (open).

## 12. Phase 4: Moose adds the label

Before a deployment turns it on:

- phase 3 runs, and of the last 20 merge requests from tickets at least 80% were merged without a person's commit;
- 019 §4 lets only the operating team start coding jobs, because the host isolates them by OS user alone. A job that no
  person starts needs the gVisor or microVM isolation 019 names, or a new decision there;
- nobody has read the text first, so everyone who reads the repository may read the triage's sources (019 §2).

## 13. Alternatives

An action card (023) to start the job expires in Slack; a ticket waits, is assigned and is searched. A Jira webhook
needs an inbound port and a secret, to save a minute. Status transitions differ per project; comments need no configuration.

## 14. Open questions

1. Is 90 days of silence right after "won't do"? A deployment may want it for good.
2. May a ticket quote a triage from a private alert channel where `slack.allowPrivateChannels` is on?
3. Can each rule repository print its rules before and after a patch (§11)?

## Sources

Read on 2026-12-30; nothing was tried on a live site.

1. [Search and reconcile](https://developer.atlassian.com/cloud/jira/platform/search-and-reconcile/)
2. [Cloud REST v3](https://developer.atlassian.com/cloud/jira/platform/rest/v3/intro/), its OpenAPI file
3. [Data Center 9.17 REST v2](https://docs.atlassian.com/software/jira/docs/api/REST/9.17.0/)
