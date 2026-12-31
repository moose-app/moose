# Moose — Design 019: PostgreSQL for workflow state, coding on EC2

Status: **Decided** 2026-12-26; built so far: the PostgreSQL layer, the job queue (§2), the GitLab comment entry with its reconciliation (§1) the coding host's runner (§4), publishing on request ([code changes](../code-changes.md)) and [code review](../code-review.md); §6 is decided but not built · Builds on: 003, 015 · Replaces parts of: 004 (§1 below), 014 (§3 below), 018 (§5 below)

Events must not be lost, an approval must survive a restart, and a job must outlive the Pod that queued it. This design records two decisions: Moose keeps its workflow state in PostgreSQL, and coding jobs run a harness on EC2.

## 1. PostgreSQL

PostgreSQL is the source of truth for process state: the event inbox, sessions and their keys, runs, the evidence index, action proposals and approvals, the reply outbox and its receipts, timers, identities, workspace jobs, tasks, write controls (stops and freezes) and the audit log of actions. Routines' Outbox, leases and period records stay in S3 as 003 describes them. These need transactions across records: a finished job and the event that wakes its session are written together, or neither is. Each feature's change defines its own tables.

| Store | Holds | When it fails |
|---|---|---|
| **PostgreSQL** | Process state (above) | Asynchronous entries answer with an error, and the sender retries or a reconciliation picks the event up; no job is created, claimed or completed; every production action that needs approval stops |
| **Redis** | Caches and hot state: admission verdicts, triage's hot state, peer tasks, dedupe of paths that do not go through the inbox, locks of runs that write to no session | 004's rules |
| **S3** | Large or append-only content: full evidence output, run records, patches, report attachments, routine leases and period records (003) | No new finding that cannot be backed by evidence; admission still lets alerts through |
| **Onyx** | Searchable knowledge | The answer says the knowledge base is unavailable |

- Without a configured database, what runs today runs unchanged, and the features that need it stay off.
- Alert admission and the O2 panel are synchronous and do not go through the inbox. Admission keeps failing open.
- The database URL comes from the environment only. Migrations and the running bot use separate accounts.
- The inbox takes what arrives asynchronously: Slack events, GitLab and Jira webhooks, job results and timers. An entry moves onto it in its own change.
- For those events, dedupe and one-worker-per-session are PostgreSQL's (a unique key, a lease with a rising number), not 004's Redis keys, which let a run go ahead when Redis fails.
- Every run that writes to a session takes that lease, from the inbox or not. With the database down, the O2 panel still answers but records nothing on the session. Triage's thread bindings and claim stay authoritative in Redis until triage moves onto the work object (014 §12, P1), and in PostgreSQL after.
- GitLab and Jira are reconciled on a schedule, to find missed webhooks. Slack has no such list: an outage longer than Slack's retries loses those events. **Open:** whether to reconcile from channel history; the change that moves Slack onto the inbox decides.

## 2. Sessions, tasks and jobs

A **session** is 014's work object: one durable investigation or conversation, with its runs, evidence, findings, pending approvals and sent messages. Its keys keep 014 §4's format, one line per source:

| Source | Key |
|---|---|
| Slack thread | `slack:{team}:{channel}:{thread_ts or ts}` |
| Alert firing | `alert:{org}:{firing key}` |
| O2 panel | `o2:{org}:{user}:{panel session}` |
| Routine period | `routine:{name}:{period}` |
| GitLab merge request | `gitlab:{host}:{project}:mr:{iid}` |

A key belongs to one session; a new key for the same matter joins it.

A **task** is something to be followed to completion, with a state, an owner and a next step. A session has at most one, and an ordinary question creates none. Code derives its state from the records; a model cannot set it.

A **job** is one coding or review execution, queued in PostgreSQL and claimed by a runner outside Moose's process: coding jobs by the runner on a coding host (§4), review jobs by the runner in the review Pod. No runner connects to PostgreSQL: it claims, renews its lease and returns results through routes of their own on the relay port (015 §5.3), with its own key, limited to its kind of job; the internal API of 003 stays in-cluster.

A job gets only text that the whole audience of its repo may read, since what it writes reaches that audience: its goal, evidence and anything else from the session (014 §15.3). When the run that delegates it has read a narrower source, the requester approves that text before the job starts.

Every job, of either kind, has a lease, at most 2 attempts (a lost runner's job is queued again from the same commit), and limits on time, turns and cost; only the current lease holder's result is accepted; a person can stop it; its model calls and tool calls get `chat` and `execute_tool` spans, with content only behind `telemetry.captureContent`, redacted. A session has at most one active job of each kind.

### The runner protocol

Runners `POST` under `/runners/v1/` with their key (`jobQueue.runners`: a name, its key and the kinds it may claim); `src/job-queue/protocol.ts` has the shapes.

| Request | Answer |
|---|---|
| `claim {kind}` | a long poll of up to 20 s: `{job, lease, heartbeatSec}` or `{job: null}`; 403 for a kind the key may not claim; `{job: null}` under a `writes` stop or a change freeze ([write controls](../write-controls.md#coding-and-review-jobs)) |
| `jobs/{id}/heartbeat {epoch}` | `{cancelled}`; every 30 s, the lease lasts 5 min |
| `jobs/{id}/complete {epoch, state, result}` | `{state, result}`, the same again for the same lease |

- 409 `lease_lost`: the job is another's or cancelled, and the result is not used.
- A job runs at most twice, and only a lost lease runs it again: a `failed` result is final. A job lost twice is failed by a sweep.
- A finished job, failed by a sweep too, and its `job` inbox event are one transaction. [Code changes](../code-changes.md) and [code review](../code-review.md) handle that event (`job_done`); without them, it waits in the inbox (with only one of the two on, the other's event becomes a dead letter, revived by hand: [database.md](../database.md#event-inbox)) and holds back its session's later events ([database.md](../database.md#event-inbox)).
- On startup, and after 2 minutes without the database (not after one failed request), every running job's lease gets at least 2 more minutes before anything can take it.
- The runner keeps a result until Moose answers for it, so a restart of Moose loses neither the job nor its result. After 10 minutes of refusals while heartbeats get through (or 401, 403, 404, or a lost lease), it gives up and the lease runs out.
- On a Pod, at most 4 claims of one runner wait at once, and 2 of its results are received at once (429). The client is `runner/queue-client.ts`.

## 3. What this replaces in 014

| 014 | Now |
|---|---|
| §4, Storage: hot state in Redis with the Pod's own state as fallback, the record in S3, **"No new datastore"** | **Replaced.** The work object, its keys, runs, findings versions and locks are in PostgreSQL. Redis keeps caches and triage's hot state; S3 keeps full output and run records |
| §5: a ledger entry's `ref` is the S3 key of the full output | **Kept.** The entries themselves are indexed in PostgreSQL |
| §4: the work object, its keys and binding rules | **Kept**; this is the session |
| §6 and §10: a `write` provider needs an approval step first | **Kept**, with one exception, adopted from 018 §8: for coding jobs, code pushes the job's own branch and opens a merge request without that step, and the person who merges is the approval. A public repo is not excepted: a person approves the diff before the push |
| §15: code review is another team's peer agent with its own entry, a read-only context server serves it, and changes are keyed `change:{host}:{repo}:{number}` | **Replaced.** Code review is Moose's own capability: review jobs in the queue of §4, a GitLab entry, the merge request key of §2. No peer registration or context server is needed for it. **Kept** from §15.3: a review comment may be read by more people than the source of a fact, so nothing from a narrower audience (a private channel, restricted KB content) goes into one (§4) |
| 015's peer task store in Redis | **Kept** |

## 4. Coding jobs

The main agent stays in Moose. It reads, collects evidence, and delegates a job with a goal and that evidence; it does not edit code itself. The job runs a **coding harness** on one or two long-lived EC2 hosts, one job at a time each. A harness is replaceable behind an adapter; the default is Pi. Review jobs use the same queue and have their own rules, below.

1. A **runner** on the host first kills the second user's processes and deletes leftover directories, then claims a job. It dials out; Moose opens no connection to the host.
2. The runner checks out the job's base commit into a fresh directory and runs the harness there as a second OS user.
3. The runner takes the patch against the base commit, new files and the harness's own commits included, applies it to a fresh checkout of that commit and runs the checks there, after killing all of the second user's processes, with a new home and temporary directory. It does not take the agent's word for either. The checks run the repository's code, so they run as the second user, and the runner's own git never reads configuration from the job's directory.
4. The control plane checks the patch (paths, size, secrets, configured internal names), pushes it to a `<bot name>/<task id>/…` branch it chooses and opens the merge request. For a public repo, a person approves the diff before the push. A person merges it. A push or merge request whose outcome is unknown is looked up on the git host before anything is retried.
5. The runner kills the job's processes and deletes its directory, home and temporary files. Review feedback starts a new job from the merge request's branch, which updates that branch and merge request.

Rules:

- The host holds no git write credential, cluster credential or cloud role, and instance metadata is off. The model key, a short-lived, read-only git token and the runner's key belong to the runner's user; the harness gets only the address of a local model proxy and a token for this job.
- Each job gets its own home and temporary directory, and its user can schedule no task: the host's `cron.allow` and `at.allow` leave it out, and its commands see a read-only system without privilege. The runner clears none.
- The second user's egress is denied by default: its commands have no network interface but loopback, and the host's firewall refuses the user anything else. The only way out, for the harness and the checks alike, is a local proxy with an allowlist of hosts.
- The runner builds the `chat` and `execute_tool` spans from what the harness reports (021 §3). The model proxy emits none, so a request the agent sends it directly is in no trace; the proxy bounds such requests by number.
- A task has limits on cost, runs and age. A job to fix a failed CI run counts as started by the task's requester, and, like one started by review feedback, starts only while the branch head is the commit Moose published.
- A job's state is in PostgreSQL, so a Moose restart does not stop a running job.

**Accepted risk.** Two OS users are weaker isolation than 018's gVisor Pods: a job that escalates to root can read the runner's secrets and every repo mirrored on the host, and what a job manages to leave outside its own directories can reach later jobs. So only the operating team may start coding jobs, whether by request or by review feedback, only on its own repos, and hosts are rebuilt from a script on a schedule. Coding jobs are not offered to other teams until they run in a sandbox with gVisor or microVM isolation; [agent-sandbox](https://github.com/kubernetes-sigs/agent-sandbox) is the intended one (§6).

**Review jobs** read a merge request and change nothing:

- No code from the merge request runs: no install, build or test (CI does those).
- Its tools only read and search the checkout.
- The Pod holds a read-only git token for the allowed repos, a model key with a budget and the runner's key: no publish credential, service account token or cloud role. Egress is denied by default.
- In the first phase they cover the operating team's repos only, started by a person there or, later, by a new merge request.
- Its inputs are the merge request, the repo and text that passes the audience rule of §2.
- Moose posts the comments, each after redaction and the secret and internal-name check. (The internal-name check is not built yet: [code review](../code-review.md).)

## 5. What this means for 018

018 is still a draft; its affected sections carry a note.

| 018 | Now |
|---|---|
| Opening summary and decision table, §1, §2 (one workspace per task, pause and resume, claim numbers, continuing from the log) | **Replaced** as the rows below say |
| §3: brain, log and desk fail separately | **Kept** as a principle: the record lives outside the host that runs code |
| §3–§4: the loop that edits code runs in Moose, the workspace is its tool | **Replaced** by a harness on the host (§4 above) |
| §4–§6: task service, workspace manager, agent-sandbox, gVisor, git broker, `Workspace` interface, one paused workspace per task, checkpoints | **Replaced** for this first backend by the job queue, the runner and a fresh checkout per job |
| §7: no write credential with the code; egress allowlist; no internal data tools for a coding run beyond its brief; own branches only; no pipeline file changes; secret and internal-name check before publishing; short-lived tokens; no CI secrets for the bot's branches; a person approves the diff before publishing to a public repo | **Kept**. The control plane does the broker's checks |
| §7: nothing secret inside the workspace; gVisor; NetworkPolicy | **Replaced** by the rules and the accepted risk above |
| §8: who decides what, and whom Moose listens to | **Kept**, narrowed while this backend is in use: only the operating team starts a job, directly or by review feedback |
| §9: task record and event log in S3, claim numbers, resuming a run mid-way | **Replaced**: PostgreSQL, leases, and re-running a lost job from its commit |
| §9: Moose logs its own tool calls and publishes before they run (a harness runs its tools on the host, where Moose cannot); an interrupted publish is looked up on the git host; CI failures get two automatic fixes; a person can stop a task in any state; per-task cost, run and age limits | **Kept** |
| §9: a task becomes a kind of work object; its state machine | **Replaced**: a task belongs to a session (§2 above), and code derives its state |
| §10: what breaks | **Replaced** where it names S3 or a workspace; the time and attempt limits stay |
| §11 phases; §12 Q1 (which cluster) and Q5 (is S3 enough) | **Replaced**: EC2, and PostgreSQL now |
| §12 Q2, Q4, Q6, Q7 | **Open** |
| §12 Q3 (GitHub or GitLab first) | GitLab |

## 6. After EC2: a workspace per session

Decided 2026-12-29, not built. A fresh checkout per job is simple, but every follow-up and review round prepares the same environment again. The next backend gives a **session** its own workspace:

- **The session stays in Moose.** Events, evidence, approvals and timers are in PostgreSQL. A workspace is a cache of files and tools: it sleeps while idle, is deleted when it expires, and is rebuilt from the session's records and the commit.
- **At most one per session and kind of work** (triage, review, coding), never shared between sessions. The kind belongs to a run, a job and a workspace, not to the session. A read-only workspace is never made writable: a triage that leads to a fix gets a coding workspace as well.
- **A job stays one execution.** Queue, leases, retries and publishing do not change. Each job starts from its target commit, without uncommitted changes or processes of the last one.
- **agent-sandbox with gVisor** runs them, as 018 §5 proposed, one Pod and volume per workspace. Agent Substrate is not used: it packs many idle agents onto few machines, and Moose already waits without a process.
- **All connections go out** from the workspace's side to Moose, so a workspace can stand in a private network.

The service that creates and wakes these workspaces is not part of this repository. This repository keeps the registered runners of §4, with a fresh directory per job, and needs these first:

1. The session event log, written by every entry, and agent runs that continue from their last recorded step. Until then there is nothing to rebuild a workspace from.
2. The kind of work on runs and jobs, and a record per workspace: session, kind, template version, commit, state, audience, expiry.
3. The runner protocol as a versioned JSON Schema, with the workspace's id in a job.

Review moves first, because it runs no code of the merge request. Coding moves once isolation and recovery are proven, and only then opens to other teams.

### Whose runners, and where

Proposed 2026-12-30, not built. Today a runner is matched by the kind of job and the code host. With more than one team or network, a registered runner also gets:

| Field | Meaning |
|---|---|
| team | The one team whose sessions it serves. Jobs on one host share a system user, so a host is never shared between teams |
| location | The data center or region it stands in, for work that can only be done there |
| labels | What it can reach, such as a private network |

- An administrator sets these in Moose's configuration. A runner does not report its own, or one that was taken over could attract other teams' work.
- Code turns the session's context into conditions, and any free runner that meets them claims the job. The model does not choose a runner. With no match the job waits, with the reason shown; it never falls back to weaker isolation.
- A team's skills stay in Git, pinned by commit. Moose's agent reads their text; their scripts run in the workspace. A skill brings no tool, permission or credential.
