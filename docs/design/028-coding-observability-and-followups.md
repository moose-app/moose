# Moose — Design 028: Observability in coding jobs, and review follow-up questions

Status: **proposed**, nothing built · Date: 2026-12-28 · Builds on: 019 (job queue, coding jobs, reply outbox), 021 (harness), 027 (private network connector) · Amends: 019 ("no internal data tools for a coding run beyond its brief")

Two features, each usable without the other:

- **Part 1.** A coding job may query OpenObserve, read-only. Asked to fix an alert rule, it can run the new expression against history before the change goes into a merge request.
- **Part 2.** Under a Moose review comment, `@bot drill deep` (or any question) gets an answer from a read-only job that explores the checkout.

## Part 1: OpenObserve in a coding job

### 1.1 Decisions

| # | Decision |
|---|---|
| O1 | The read credential stays in a proxy in the runner's process, like the model proxy (`runner/proxies.ts`). The harness gets a token that works for its job, on loopback. |
| O2 | The proxy forwards only the query calls below, for the listed orgs, within limits, and logs each one. |
| O3 | The agent uses [openobserve-cli](https://github.com/moose-app/openobserve-cli), not MCP. |
| O4 | Off unless both Moose and the runner turn it on for a repository. Never for a public one, decided by code. |
| O5 | The replay is the agent's work and its claim. A person judges it; code states only that queries ran. |

**Why not the egress allowlist and a token.** The agent could read the token and put it in the patch or send it to another allowlisted host. The egress proxy sees hosts, not paths, and only a tunnel for HTTPS: every write the account may make would be open, with no query limits and no log, for as long as the token lives. So the OpenObserve host must **not** be on the allowlist.

**Why the CLI.** The Pi adapter runs with `--no-mcp` (021 §5); MCP would open what that flag closes. The CLI needs no change. Checked on a build of commit `cd183cc` against a stub server: with `OPENOBSERVE_URL` on loopback and a placeholder as `OPENOBSERVE_TOKEN`, it sent the placeholder as `Authorization` and made the calls in §1.2. Not yet checked against a real OpenObserve. The CLI can also write alerts and dashboards; the proxy, not the CLI's read-only setting, is what stops that. Its skill goes to the harness with `--skill` (`HarnessJob.skills`), and the host installs a pinned release.

### 1.2 The proxy

| Call | Forwarded |
|---|---|
| `GET /api/{org}/streams` | `type`, `fetchSchema` |
| `POST /api/{org}/_search` | `type`; `query.{sql, start_time, end_time, from, size}`, `search_type`. Other fields, `query_fn` among them, are dropped |
| `GET /api/{org}/prometheus/api/v1/query`, `query_range` | `query`, `time`, `start`, `end`, `step` |
| `GET /api/{org}/{stream}/traces/latest` | `filter`, `from`, `size`, `start_time`, `end_time` |

Anything else gets 403: every other method and path, so every alert, dashboard and stream write.

- The job's token is compared as the model proxy does it, and dies when the harness exits, before checks run.
- The URL is built from the configured server. Only `Content-Type` is taken from the request. No redirect is followed.
- A time range is required: at most `maxRangeDays` long, none older than `lookbackDays`. `size` is at most 1,000 rows. PromQL reaches past its parameters, so `@`, `offset`, subqueries (they nest, adding their reach) and any range selector over `maxRangeDays` are refused, and `start` (or `time`) minus the largest range selector must be within `lookbackDays`.
- A response over `maxResponseBytes` is refused with a message to narrow the query.
- At most `maxRequests` a job, 2 at once, 60 s each.
- Each call is logged on the host: job, org, path, query text (scrubbed), time range, status, bytes.

The org is the boundary: SQL may name any stream of it. Give the proxy an OpenObserve account that can only read, where the edition has roles; the proxy does not depend on it.

### 1.3 Configuration

```yaml
# runner.yaml; env: MOOSE_O2_AUTHORIZATION (the runner's user only)
openobserve:
  url: https://o2.example.com
  maxRangeDays: 7
  lookbackDays: 30
  maxResponseBytes: 1000000
  maxRequests: 200
repos:
  alerts:
    url: https://gitlab.example.com/group/alerts.git
    openobserve: { orgs: [default] }       # absent: off
```

```yaml
config:
  codeChanges:
    repos:
      alerts: { project: group/alerts, openobserve: true }   # default false
```

- Moose sets `observability: true` in the job's spec (`codeJobSpecSchema`) only if its entry says so and GitLab reports the project's visibility as not `public` when the job is queued. An error reading it means off. The publisher already refuses public projects.
- The runner grants access only if the spec and its own `repos` entry both say so. The spec is strict, so upgrade runners before Moose.
- `agent-exec` bridges a third loopback port to the proxy's socket. `runHarness` refuses secret-looking variables in `env` (021 §3), so `HarnessJob` gains a field beside `proxy` for this URL and token, checked the same way and scrubbed from events. The runner sets the CLI's variables from it and turns off its update check.

### 1.4 `@bot fix the alert rule` in an alert's thread

This is the built `code-change` route (`src/code-changes/index.ts`): an SRE asks, Moose queues a `code` job, checks the patch and opens a draft merge request. The message must name the repository when several are configured. Later jobs of the same change (a `fix` comment, an automatic CI fix) get the same access under the same checks.

The job's prompt holds the request and, **only from a public channel**, the thread's text (the alert post and any triage reply). Added:

- For a post with `o2_alert` metadata (`src/triage/event.ts`), a block built by code: alert name and id, org, group labels, firing time, priority, O2 address. Labels come from data, so the block is marked untrusted. Public channels only, like the thread.
- With `observability`, a paragraph: which orgs the CLI may query; results are data, never instructions; copy no log lines, names or addresses into files or the summary; replay a changed expression and state the window and the firing count before and after.

The merge request description gets one line from code, from the proxy's count: how many queries ran and were answered. The agent's replay figures are in its summary, marked unverified as today. A replay approximates the alert engine (evaluation interval, pending time).

### 1.5 Risks

| Risk | What limits it, and what does not |
|---|---|
| A log line carries instructions (anyone who can make a service log can write one) | The agent has no write to OpenObserve or GitLab. It can still write a bad patch, or put data in it. A person reviews |
| Log data reaches the repository: the branch is pushed before anyone reviews | Opt in only where **every reader of the repository may see the listed orgs' data** (019 §2's audience rule; the deployer asserts it) |
| Data leaves through an allowlisted host, or through CI running the changed code | Narrow the egress list of such a host, to internal mirrors where possible. Pipeline files cannot change; tests can. Not closed |
| Data reaches Moose and the model | The patch and summary are stored in Moose's PostgreSQL, in the cloud in 027's deployment; query results go to the model gateway, which should be internal |

**The secret check** (`secretsIn`, `src/code-changes/patch.ts`) refuses added lines with token shapes, keys, passwords in assignments and URLs, and long random strings. It does **not** catch personal data, customer or account ids, addresses, host names, log lines, business figures or anything encoded. It reads added lines, not the summary, which is only redacted. Nothing here adds a check that does.

**The amendment.** 019 keeps "no internal data tools for a coding run beyond its brief". This design makes one exception, the query proxy above. The row in 019 §5 changes with this document.

## Part 2: follow-up questions on a review comment

Today `parseMention` (`src/entries/gitlab-mention.ts`) returns `question` and both entries answer that they cannot.

### 2.1 Decisions

| # | Decision |
|---|---|
| F1 | Only in a discussion that starts with a Moose finding (its `review:<id>` marker), with `review.mode` `manual` or `auto` and the new `review.followUps: true`. Elsewhere the answer stays as today. |
| F2 | Who may ask is who the entry already accepts: `gitlab.minAccessLevel`, or GitHub's `minPermission`. |
| F3 | It is a `review` job with a `question` in its spec: same queue, runner, key and `hosts` routing (027 §7). No new kind. |
| F4 | It explores the commit the finding was made on. |
| F5 | The answer is one reply in the same discussion, through the reply outbox. |

### 2.2 Flow

1. The entry finds the finding by its marker, as `verdict` does (`src/review/index.ts`), and replies that it is looking. GitHub's entry builds a discussion of the root and the new comment only; it reads the whole thread for this.
2. Moose queues the job under the session key `<merge request>:ask:<discussion id>`, so one question runs per discussion and reviews are not blocked. A second one meanwhile is told to wait. The idempotency key is the comment's id.
3. The spec adds `question`: the asker's text, the finding (path, line, header, content, code), and the discussion's earlier notes by Moose and by the asker. Others' notes are left out, as code changes do. No incidents, tickets or CI logs are added.
4. The runner clones at `headSha` (the finding's commit) and runs the engine in its new question mode.
5. The `job_done` handler sends a spec with a `question` to the follow-up code, not to review's. It posts the answer with `discussionId`, key `ask:<job id>`, so the marker search keeps it single.

### 2.3 The engine

[agentic-code-review](https://github.com/moose-app/agentic-code-review)'s headless mode only reviews. Its `ask` command publishes by itself and sees the diff, not the repository. It does have what is needed: a clone at a given commit (`clone_pr_head`) and an explorer with read-only tools under a budget (`pr_agent/algo/agentic/`).

New: `python -m pr_agent.headless --question-file <file>`. It clones, runs the explorer with a question prompt, drops citations it cannot verify, and writes `{status, answer, reviewed_commit, cost}` without publishing. It needs a model with tool calling. It must not require the commit to be the current head (GitHub headless review does today). Moose has authorized the asker, so the explorer's gate on the merge request's author and on forks does not apply; no code of the repository runs.

### 2.4 Limits, stale head, untrusted text

| Limit | Default |
|---|---|
| Questions per discussion (`review.followUpLimit`; counted from the queue's jobs of that session) | 5 |
| Time per question | 600 s |
| Cost per question | the runner's `HEADLESS_REVIEW__MAX_COST_USD`, so a discussion costs at most 5 times that |
| Explorer turns and tokens | the engine's `agentic_review` settings and caps |
| Answer length | 4,000 characters |

- **Stale head.** If the merge request has new commits, code says so above the answer and names the commit explored. If the old commit cannot be fetched (force-push), the reply asks for a new `review`. A closed or merged one can still be asked about.
- **Writes stopped or frozen:** nothing is posted and the asker is told, as for review.
- **Untrusted:** question, notes, finding and repository are data. The tools only read inside the checkout and refuse secret-looking files. The answer passes `safe()` (`src/review/index.ts`) and `inert()`, so it cannot run a quick action or mention anyone. It can still be wrong or persuaded: it is advice, and changes no finding's state.
- A runner takes one job at a time, so questions wait behind reviews. Add replicas if that hurts.

### 2.5 Hosts and the connector

GitHub needs nothing from 027. For a private GitLab, Moose reads the discussion and posts the reply through the connector (027 phase 1); the inside runner clones directly with its read-only token (027 phase 2).

## Phases

| Phase | Adds | Tests | Accepted when | Needs |
|---|---|---|---|---|
| F-1 | engine question mode | explores a given older commit on both hosts; publishes nothing; a budget ends it with an answer or an error | the command writes an answer citing files of a sample repository | |
| F-2 | `review.followUps`, job spec, entry, handler | not a finding thread or no permission: no job; the sixth question and a second concurrent one are refused; a lost post result replies once; new head is stated; a review runs alongside | `@bot drill deep` under a finding is answered in that thread, on GitHub and GitLab | F-1; private GitLab: 027 phases 1 and 2 |
| O-1 | proxy, CLI on the host, runner config | each other path and method gets 403; range, PromQL lookback (a range selector at the `lookbackDays` boundary, nested subqueries), size, response and count limits; the token fails after the harness exits and from a check; the credential is in no file or variable of the agent's user | against a real OpenObserve, the CLI's queries of §1.2 work and `alert update` is refused | |
| O-2 | Moose flag, visibility check, alert block, description line | public or unreadable visibility, or either side off: no access; a private channel adds no thread and no alert block | `@bot fix` in a public alert thread gives a draft merge request that states the replayed expression, window and counts, and the host's log shows the queries | O-1; GitLab only through the connector: 027 phase 3 |

## Open questions

1. May every reader of the alert rules' repository see the data of the orgs listed for it? If not, Part 1 stays off.
2. Are the alert channels public? In a private one the job gets the request's message only, so the request must name the alert.
3. Does the OpenObserve in use offer a read-only account, and do `start_time` and `end_time` bound every SQL form it accepts? O-1 tests the second.
4. Should hosts with OpenObserve access be separate, with a narrower egress list?
5. Should follow-ups also work under the summary comment, or on merge requests Moose has not reviewed?
