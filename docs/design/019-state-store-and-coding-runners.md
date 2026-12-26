# neotags — Design 019: PostgreSQL for workflow state, coding on EC2

Status: **Decided** 2026-12-26, nothing built · Builds on: 003, 015 · Replaces parts of: 004 (§1 below), 014 (§3 below), 018 (§5 below)

Events must not be lost, an approval must survive a restart, and a job must outlive the Pod that queued it. This design records two decisions: Moose keeps its workflow state in PostgreSQL, and coding jobs run a harness on EC2.

## 1. PostgreSQL

PostgreSQL is the source of truth for process state: the event inbox, sessions and their keys, runs, the evidence index, action proposals and approvals, the reply outbox and its receipts, timers, identities, workspace jobs, tasks, write controls (stops and freezes) and the audit log of actions. Routines' Outbox, leases and period records stay in S3 as 003 describes them. These need transactions across records: a finished job and the event that wakes its session are written together, or neither is. Each feature's change defines its own tables.

| Store | Holds | When it fails |
|---|---|---|
| **PostgreSQL** | Process state (above) | Asynchronous entries answer with an error, and the sender retries or a reconciliation picks the event up; no job is created, claimed or completed; every production action that needs approval stops |
| **Redis** | Caches and hot state: admission verdicts, triage's hot state, peer tasks, dedupe and locks of paths that do not go through the inbox | 004's rules |
| **S3** | Large or append-only content: full evidence output, run records, patches, report attachments, routine leases and period records (003) | No new finding that cannot be backed by evidence; admission still lets alerts through |
| **Onyx** | Searchable knowledge | The answer says the knowledge base is unavailable |

- Without a configured database, what runs today runs unchanged, and the features that need it stay off.
- Alert admission and the O2 panel are synchronous and do not go through the inbox. Admission keeps failing open.
- The database URL comes from the environment only. Migrations and the running bot use separate accounts.
- For events that do go through the inbox, dedupe and one-worker-per-session are PostgreSQL's (a unique key, a lease with a rising number), not 004's Redis keys, which let a run go ahead when Redis fails.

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

A **job** is one coding or review execution, queued in PostgreSQL and claimed by an external runner. A session has at most one active job of each kind.

## 3. What this replaces in 014

| 014 | Now |
|---|---|
| §4, Storage: hot state in Redis with the Pod's own state as fallback, the record in S3, **"No new datastore"** | **Replaced.** The work object, its keys, runs, findings versions and locks are in PostgreSQL. Redis keeps caches and triage's hot state; S3 keeps full output and run records |
| §5: a ledger entry's `ref` is the S3 key of the full output | **Kept.** The entries themselves are indexed in PostgreSQL |
| §4: the work object, its keys and binding rules | **Kept**; this is the session |
| §6 and §10: a `write` provider needs an approval step first | **Kept**, with one exception, adopted from 018 §8: for coding jobs, code pushes the job's own branch and opens a merge request without that step, and the person who merges is the approval |
| §15: code review is another team's peer agent with its own entry, a read-only context server serves it, and changes are keyed `change:{host}:{repo}:{number}` | **Replaced.** Code review is Moose's own capability: review jobs in the queue of §4, a GitLab entry, the merge request key of §2. No peer registration or context server is needed for it |
| 015's peer task store in Redis | **Kept** |

## 4. Coding jobs

The main agent stays in Moose. It reads, collects evidence, and delegates a job with a goal and that evidence; it does not edit code itself. The job runs a **coding harness** on one or two long-lived EC2 hosts, one job at a time each. A harness is replaceable behind an adapter; the default is Pi. Review jobs run in their own Pod and use the same queue.

1. A **runner** on the host claims a job and holds a lease. It dials out; Moose opens no connection to the host.
2. The runner checks out the job's base commit into a fresh directory and runs the harness there as a second OS user, with limits on time, turns and cost.
3. The runner takes the patch with `git diff` and re-runs the checks itself. It does not take the agent's word for either. The checks run the repository's code, so they run as the second user, and the runner's own git never reads configuration from the job's directory.
4. The control plane checks the patch (paths, size, secrets), pushes it to a `<bot name>/*` branch and opens the merge request. A person merges it.
5. The runner kills the job's processes and deletes its directory. Review feedback starts a new job from the merge request's branch.

Rules:

- The host holds no git write credential, cluster credential or cloud role, and instance metadata is off. The model key and a read-only git token belong to the runner's user; the harness gets only the address of a local model proxy and a token for this job.
- The harness reaches only an allowlist of hosts, through a local proxy.
- A job's state is in PostgreSQL, so a Moose restart does not stop a running job. A lost runner's job is queued again from the same commit, at most 2 attempts; only the current lease holder's result is accepted.

**Accepted risk.** Two OS users are weaker isolation than 018's gVisor Pods: a job that escalates to root can read the runner's secrets and every repo mirrored on the host. So only the operating team may start coding jobs, only on its own repos, and hosts are rebuilt from a script on a schedule. Coding jobs are not offered to other teams until they run in a sandbox with gVisor or microVM isolation; [Agent Substrate](https://github.com/agent-substrate/substrate) is the intended one.

## 5. What this means for 018

018 is still a draft; its affected sections carry a note.

| 018 | Now |
|---|---|
| Opening summary and decision table, §1, §2 (one workspace per task, pause and resume, claim numbers, continuing from the log) | **Replaced** as the rows below say |
| §3: brain, log and desk fail separately | **Kept** as a principle: the record lives outside the host that runs code |
| §3–§4: the loop that edits code runs in Moose, the workspace is its tool | **Replaced** by a harness on the host (§4 above) |
| §4–§6: task service, workspace manager, agent-sandbox, gVisor, git broker, `Workspace` interface, one paused workspace per task, checkpoints | **Replaced** for this first backend by the job queue, the runner and a fresh checkout per job |
| §7: no write credential with the code; egress allowlist; no internal data tools for a coding run beyond its brief; own branches only; no pipeline file changes; secret check before publishing; no CI secrets for the bot's branches; a person approves the diff before publishing to a public repo | **Kept**. The control plane does the broker's checks |
| §7: nothing secret inside the workspace; gVisor; NetworkPolicy | **Replaced** by the rules and the accepted risk above |
| §8: who decides what, and whom Moose listens to | **Kept** |
| §9: task record and event log in S3, claim numbers, resuming a run mid-way | **Replaced**: PostgreSQL, leases, and re-running a lost job from its commit |
| §9: Moose logs its own tool calls and publishes before they run (a harness runs its tools on the host, where Moose cannot); CI failures get two automatic fixes | **Kept** |
| §9: a task becomes a kind of work object; its state machine | **Replaced**: a task belongs to a session (§2 above), and code derives its state |
| §10: what breaks | **Replaced** where it names S3 or a workspace; the time and attempt limits stay |
| §11 phases; §12 Q1 (which cluster) and Q5 (is S3 enough) | **Replaced**: EC2, and PostgreSQL now |
| §12 Q2, Q4, Q6, Q7 | **Open** |
| §12 Q3 (GitHub or GitLab first) | GitLab |
