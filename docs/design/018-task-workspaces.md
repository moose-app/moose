# Moose — Design 018: Tasks and workspaces

Status: **Draft**, nothing built, partly replaced by [019](019-state-store-and-coding-runners.md) (§5 there lists what stays; §6 there returns to agent-sandbox and gVisor, with a workspace per session instead of per task) · Date: 2026-12-22 · Builds on: 003 (S3 records and leases), 017 (requester identity) · Changes: 014's read-only rule, for coding tasks only (§8)

Moose should work like a teammate: take a task, do it, show the result, and handle the feedback. Today it can answer and investigate, but it has nowhere to work and forgets a run when its Pod restarts.

This design gives each task **its own computer** (a workspace) and **a durable record** of what was done. In short:

- The agent stays in Moose. The workspace is a tool it uses, and can be thrown away.
- [agent-sandbox](https://github.com/kubernetes-sigs/agent-sandbox) creates and manages workspaces as Pods, and [gVisor](https://gvisor.dev/) keeps the code in them away from the node's kernel.
- Credentials never enter a workspace. A pull or merge request (PR below) is how work leaves it, and a person merges it.

> **019:** this summary, the decisions below and §1–§2 are partly replaced: coding runs in a harness on a runner's host, with a fresh checkout per job. The later backend is 019 §6: a workspace per session.

**What this document asks for:**

| | Decision | Proposal |
|---|---|---|
| Agree | Where the agent runs | In Moose, not in the workspace (§3) |
| Agree | What runs and isolates workspaces | agent-sandbox and gVisor, with Kata as the fallback (§5) |
| Agree | A first write action without 014's approval step | Moose may push its own branch and open a PR in enabled repos (§8) |
| Agree | What a coding run may read | The repo and the task's own thread; no logs, KB or Slack search (§7) |
| **Open, blocks phase 0** | Which cluster runs workspaces | Q1 in §12 |
| **Open, blocks phase 3** | Which repo goes first | Q2 in §12 |

**Two words.** A **task** here is a durable piece of work that can take days. It is not the `Task` in `src/task.ts`, which is one Slack request; that type is renamed when phase 1 is built. A **workspace** is a task's computer. It is not the `Sandbox` in `src/sandbox/`, which runs one declared command of a skill pack.

## 1. What changes

> **019:** replaced where it says a workspace per task, and that a task continues from its log.

| A teammate can... | Moose today | With this design |
|---|---|---|
| Have a desk to work at | Runs one declared command, then its files are deleted | A workspace per task: repo, shell, tools, disk |
| Remember where they stopped | A restart ends the run | The task continues from its log |
| Work for hours, or wait for a reply | Minutes per run | Many short runs on one task, with pauses between them |
| Do several things at once | Shared process and sandbox slots | Separate workspaces that cannot affect each other |
| Pick up work | Only answers when called | Takes tasks assigned to it, later from a labeled backlog |
| Hand work over for review | Posts text | Opens a PR and responds to CI failures and review comments |

## 2. One task, start to finish

> **019:** replaced: no workspace to create, pause or resume, and no claim numbers. A lost job re-runs from its commit.

> **Mei, in Slack:** `@moose` the export job drops the last row when the file ends without a newline. Can you fix it?

1. **Task.** Mei may start tasks for this repo, so Moose creates one tied to the thread and replies that it has started.
2. **Workspace.** Reading the thread needs no computer. The first time Moose wants to look at code, a workspace is created and the repo is cloned.
3. **Work.** Moose finds the bug, writes a failing test, fixes the code and runs the tests. Every step goes in the task's log.
4. **A deploy restarts Moose.** The new Pod reads the log and continues. The workspace never stopped.
5. **PR.** Moose publishes its branch, opens a PR and posts the link in the thread. CI passes, and the workspace is paused.
6. **Review.** The next day a reviewer with write access asks for a clearer name. The comment belongs to the same task, so the same workspace resumes, with its files in place.
7. **Done.** Someone other than Mei approves the PR, and a person merges it. The workspace is deleted; the log stays.

Step 4 is the least familiar one. This is the log around it, simplified:

```text
41  claim 1  call    exec  "npm test -- export"
42  claim 1  result  exit 1: "expected 3 rows, got 2"
43  claim 1  call    writeFile src/export.ts
44  claim 1  result  ok
45  claim 1  call    exec  "npm test"
                                              <- Moose restarts here
46  claim 2  claimed by another Pod
47  claim 2  note    call 45 has no result: it was stopped, outcome unknown
48  claim 2  call    exec  "git status && npm test"
```

## 3. The main idea: three parts that can fail separately

> **019:** the principle is kept; the loop that edits code is replaced by a harness on the runner's host.

| Part | Think of it as | What it is | If it is lost |
|---|---|---|---|
| **Agent run** | the brain | The loop in Moose that calls the model and chooses tools | Another Pod starts a new run from the log |
| **Task and event log** | the notebook | Records in S3 | It must not be lost, so it lives outside the other two |
| **Workspace** | the desk | A Pod with the repo and tools | A new one is created from the last checkpoint |

Anthropic describes the same split for its [Managed Agents](https://www.anthropic.com/engineering/managed-agents). They began with all three in one container: losing the container lost the session, and generated code ran next to credentials.

The alternative is to run a complete coding agent inside the Pod. It is quicker to build, but puts the model credentials and the task's history beside untrusted code, and the task dies with the Pod.

## 4. How it fits together

> **019:** replaced by a job queue, an external runner and a harness. The control plane does the git broker's checks.

```mermaid
flowchart TB
  IN["Slack; later issues and PR comments"] --> T
  subgraph BOT["Moose: trusted"]
    T["Task service"] --> R["Agent run"]
    R --> G["Tool guard"]
  end
  T <--> L[("Task + event log<br/>+ checkpoints, S3")]
  R --> L
  G -->|"open, run command, read, write"| M["Workspace manager"]
  M -->|"create, pause, delete"| A["agent-sandbox"]
  A --> W
  M -->|"commands and files"| W
  subgraph WS["Workspace namespace: untrusted"]
    W["Workspace Pod on gVisor<br/>repo, tools, no credentials"]
  end
  W -->|"packages, allowlisted"| X["Egress proxy"]
  W -->|"clone, hand over commits"| B["Git broker<br/>holds the credentials"]
  G -->|"publish commit, open PR"| B
  B --> H["Git host"]
```

| Component | New? | Does |
|---|---|---|
| Task service | new | Creates and claims tasks, starts runs, applies limits |
| Agent run | exists (`src/runs/`), needs work | Gets workspace tools and starts from a log. Today a run takes only earlier turns as text, so rebuilding tool calls and results is new |
| Workspace manager | new | The only part with Kubernetes rights: creates workspaces from approved templates, in one namespace. Every command passes through it, so it can refuse a Pod that lost the task (§9). Moose's own Pod keeps having no service account token |
| agent-sandbox | adopted | Creates, pauses, resumes and deletes Pods and their disks |
| Git broker | new | Adds credentials, decides which repos and branches may be reached, and checks commits before they leave (§7) |
| Egress proxy | from the executor's | Allows only listed hosts |

The executor sidecar stays for skill packs. Its commands are short, declared in advance and keep nothing, so they need no workspace.

## 5. Why these building blocks

> **019:** replaced for the first backend, which runs on EC2 without agent-sandbox or gVisor. Both are the choice for the next one (019 §6).

agent-sandbox and gVisor solve different problems. agent-sandbox **manages** the computer; gVisor **isolates** it.

**agent-sandbox** is a Kubernetes SIG Apps project (v1.0.15, API `v1beta1`). It has most of what we would otherwise write: a Pod with a stable identity and a disk, pause and resume, expiry, warm pools, and `sandboxd`, which runs commands and transfers files. Two things to plan for:

- `sandboxd` does not check who calls it by default. We give each workspace its own token, held by the workspace manager.
- Its TypeScript SDK is not published as a package. We build it from the pinned release, or call the API directly.

**gVisor** answers most system calls from its own kernel, so workspace code does not talk to the node's kernel directly. A workspace runs install scripts, tests and commands written by a model that has read untrusted text, so a plain container is a weak boundary. gVisor needs no virtualization, but its runtime must be installed on the nodes (Q1). A Pod then selects it with one field:

```yaml
spec:
  podTemplate:
    spec:
      runtimeClassName: gvisor
      automountServiceAccountToken: false
```

| Alternative to agent-sandbox or gVisor | Why not first |
|---|---|
| Git worktrees in Moose's Pod | Repo code would run beside Moose's secrets |
| Plain container | Shares the node's kernel. Acceptable for a prototype on our own repos |
| Kata (microVM) | Stronger, but needs nodes with virtualization. **The fallback** for repos that fail under gVisor |
| [Agent Substrate](https://github.com/agent-substrate/substrate) | Can also save memory, packs idle workspaces densely and injects credentials. Needs Kubernetes 1.36 or later with extra features on, its own control plane and PostgreSQL, and has no official AWS install. **Worth revisiting** if it becomes a shared platform or idle workspaces become a real cost |
| Hosted sandbox service | Source code leaves our network |

The rest of Moose sees only the `Workspace` interface (§6), so either choice can change later.

**The log is our own code**, not a workflow engine such as [Temporal](https://docs.temporal.io/). An engine would give us replay and timers, but also a service and a database to run, and we would still have to decide what to do about an interrupted shell command (§9). A task is one loop with a few states, and 003 already has the leases and conditional writes it needs. Q5 says when to look again.

## 6. The workspace

> **019:** replaced by a fresh checkout per job: no `Workspace` interface, pause or checkpoints.

One per **task**, not per conversation: the Slack thread, the issue and the PR comments all lead to the same files. A task works on one repo; a change across two repos is two tasks.

```ts
/** Raised each time a Pod takes over the task; a call with an older number is refused (§9). */
type Claim = { taskId: string; number: number };

interface Workspaces {
  /** Returns the task's workspace: existing, resumed, or new from its last checkpoint. */
  open(claim: Claim, spec: { repo: string; ref: string; template: string }): Promise<Workspace>;
  suspend(claim: Claim): Promise<void>;
  delete(claim: Claim): Promise<void>;
}

interface Workspace {
  exec(cmd: { callId: string; command: string; cwd?: string; timeoutSec: number }): Promise<ExecResult>;
  readFile(path: string): Promise<Uint8Array>;
  writeFile(path: string, data: Uint8Array): Promise<void>;
}
```

In a workspace any command may run; the limits are on what the workspace can reach.

```mermaid
stateDiagram-v2
  [*] --> Running: first tool call that needs it
  Running --> Paused: idle 30 min, or waiting for a person
  Paused --> Running: next tool call
  Running --> Deleted: task closed
  Paused --> Deleted: task closed, or 7 days idle
  Deleted --> Running: needed again, from the last checkpoint
  Deleted --> [*]
```

- **On demand.** A task that never needs code never gets a Pod.
- **Pause keeps the disk, not memory.** The repo and installed packages stay; running processes stop.
- **The disk is a cache; checkpoints are the backup.** Before a pause, and at intervals while working, Moose saves the branch and uncommitted edits as a git bundle in S3, next to the log. Files git ignores, such as installed packages, are not saved.
- **Checkpoints are never pushed.** A push is visible to everyone who can read the repo and may start CI, so unfinished work stays private until Moose publishes it (§7).
- **Limits** on CPU, memory, disk and lifetime come from the template. Workspaces run in their own namespace, preferably on their own nodes.

## 7. Security

> **019:** kept: no write credential with the code, the egress allowlist, no internal data beyond the brief, own branches only, no pipeline changes, the secret and internal-name check, short-lived tokens, no CI secrets, approval before a public publish. Replaced: nothing secret inside the workspace (the host holds a model key and a read-only git token, apart from the harness's user), gVisor and NetworkPolicy.

A workspace runs code nobody has reviewed, chosen by a model that has read text from strangers. We assume both can turn hostile. This table is the whole security story; the notes below explain the less obvious rows.

| Threat | Control | Enforced by |
|---|---|---|
| Workspace code attacks the node | gVisor; no service account token; separate namespace | Pod template |
| It attacks other services or workspaces | Deny by default: it reaches only the egress proxy and the git broker, and only the workspace manager reaches it | NetworkPolicy |
| It steals credentials | None are inside: no model key, git token, cloud role or Kubernetes token | Git broker, Pod template |
| It sends the source code out | Only listed hosts, preferably a read-only package mirror | Egress proxy |
| Repo text makes the **agent** leak internal data | A coding run has no tools that read internal data; commits are checked before they are published | Tool guard, git broker |
| It pushes to someone else's branch | Pushes only to `<bot name>/<task id>/*`, in the task's repo | Git broker, branch protection |
| Changed tests or pipeline files read CI secrets | CI gives the bot's branches no secrets; pipeline files cannot change | CI settings, git broker |
| A stranger gives Moose instructions | Only people with write access to the repo are heard (§8) | Task service |
| Bad code reaches production | A person reviews and merges; Moose cannot | Branch protection |

- **The agent is the way around the workspace's walls.** It runs in Moose, so it is not limited by the workspace's network. An instruction hidden in a repo could ask it to look up something internal and write it into a commit. So a coding run gets only the workspace, the task's own thread, and the tools to publish and ask questions. When a triage leads to a fix, the task starts from a short brief, not with triage's tools.
- **Publishing is a separate step.** `git push` in a workspace only hands commits to the broker. They reach the git host when Moose asks for one exact commit to be published. The broker first checks the diff for secrets and configured internal names, and refuses changes to pipeline files.
- **The check cannot catch everything.** In a **public** repo, a person therefore approves the diff in the thread before each publish.
- **The network default is not enough.** agent-sandbox's own policy allows the whole public internet, so we set ours. An allowed host can still carry data out if it accepts uploads, which is why a read-only mirror is preferred.
- **CI is a way out too.** Hiding secrets from the bot's branches is the control that matters, because a changed test runs in CI without touching a pipeline file. That includes cloud roles CI can assume and internal hosts its runners can reach. A repo is enabled only after this is checked.
- **Tokens are short-lived.** On GitHub, an App token lasts one hour and can be [limited to one repo and a few permissions](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app), but not to a branch, so the broker does that. Leaving out the `workflows` permission makes GitHub itself refuse workflow changes.

## 8. Who decides what

> **019:** kept, narrowed for the first backend: only the operating team starts a job, directly or by review feedback.

014 allows only reads until there is an approval step. This design adds one narrow case, where the PR is that step:

| Action | Rule |
|---|---|
| Edit and run anything in the workspace | Alone |
| Publish its own branch; open or update its own PR | Alone in enabled private repos; in public repos after a person approves the diff |
| Create a follow-up task | Proposes it; a person accepts |
| Merge, deploy, change production, change CI pipelines | Never, in this design |

**Who Moose listens to:**

| Who | Can |
|---|---|
| People listed for the repo, all of whom have write access to it | Start, answer, stop and retry its tasks, in the channels listed for that repo |
| PR reviewers with write access | Ask for changes |
| Anyone else | Nothing. Their comments are not shown to the model |

- The person who asked is named in the PR and as co-author of its commits. **Their approval alone is not enough to merge.** Otherwise one person could get code in through Moose that nobody else has seen. A required check stays red until someone else approves.
- [GitHub's own coding agent](https://docs.github.com/en/copilot/concepts/agents/coding-agent/risks-and-mitigations) has the same rules: one branch, only people with write access, and no approval by the requester.
- A PR may have more readers than the thread it came from, so its text is redacted like any other post and does not quote the thread.

## 9. Tasks and the event log

> **019:** replaced: the record is in PostgreSQL, claims are leases, and a lost job re-runs from its commit. A task belongs to a session rather than becoming a kind of work object, and code derives its state. Kept: Moose logs its own calls before they run; an interrupted publish is looked up on the git host; two automatic CI fixes; a person can stop a task; its cost, run and age limits.

A task has its own record. Threads, issues and PRs attach to it by key, in the format 014 §4 defines. 014's work object is not built yet, and this design does not wait for it: when it is, a task becomes one of its kinds.

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> running: claimed
  running --> queued: no room for a workspace
  running --> waiting: needs an answer
  waiting --> running: answered
  running --> in_review: PR opened or updated
  in_review --> running: CI failed, or changes requested
  in_review --> done: merged or closed
  running --> done: finished without a PR
  running --> failed: limit reached, or gave up
  failed --> queued: retried by a person
  done --> [*]
```

- **A person can stop a task in any state.** It ends as `cancelled`, and its workspace is deleted.
- **`done` records how it ended:** merged, closed unmerged, or answered without a PR.
- **CI failures get two automatic fixes.** After that the task moves to `waiting` and asks for help. [Stripe](https://stripe.dev/blog/minions-stripes-one-shot-end-to-end-coding-agents) uses the same limit. CI output is untrusted, like any repo text.
- **People keep their tracker.** Issues and tickets stay where people plan. The task holds only Moose's progress and links to them.
- **A task is many runs.** Each run keeps a step and time limit. The task has its own limits on cost, runs and age.

### One worker at a time

A Pod claims a task with 003's S3 lease, which is renewed and expires. Each claim raises the task's **claim number**. The danger is a Pod that stalls, loses its lease, then wakes up and carries on. So everything that acts checks the number:

| Where | What an old claim cannot do |
|---|---|
| Event log | Write. Each event is its own numbered S3 object, created only if that number is free, so two Pods cannot both write event 46 |
| Workspace manager | Run a command or change a file |
| Git broker | Publish a commit or open a PR |

A new claimant first gives its number to the manager and the broker, and only then continues. The manager also stops commands left over from the old claim.

The lease is in S3 only. 004's Redis lock lets a run go ahead when Redis fails, which is right for answering a question and wrong here. The cost is speed: a normal shutdown releases the lease at once, but after a crash another Pod waits up to five minutes.

### Continuing from the log

The log records messages, tool calls, results, publishes and state changes, in order. The model sees a shortened view of it; shortening never changes the log. Outputs are redacted before they are stored.

**A call is logged before it runs, and its result after.** A call without a result was interrupted, and Moose does not guess:

| Interrupted | On restart |
|---|---|
| Read or search | Run it again |
| Shell command | Stop it if it still runs, and tell the model the outcome is unknown, so it checks the files first |
| Publish, open PR | Ask the git host whether it happened, then act |

## 10. When something breaks

> **019:** replaced where it names S3, a workspace or continuing from the log; time and attempt limits stay.

| What happens | What Moose does |
|---|---|
| Moose restarts or crashes | Another Pod claims the task and continues from the log |
| The workspace dies | The model gets a tool error; the next call opens a new workspace from the last checkpoint. Later edits are lost, and the model is told |
| A command hangs | It is stopped at its time limit |
| No room for a workspace | The task goes back to `queued` and says so |
| S3 is unavailable | The task stops before its next step, because a step that cannot be logged must not run |
| The same failure repeats, or a limit is reached | Stops, and posts what it tried and what it needs |

## 11. Getting there

> **019:** replaced.

Each phase is useful alone and brings Moose one step closer to a teammate.

| Phase | Moose can now... | Build | Done when |
|---|---|---|---|
| **0. Prove it** | Nothing new; this is a test | agent-sandbox and gVisor on a non-production cluster; 3 to 5 real repos, including this one | We know which builds pass, and how long create, clone, install and resume take, compared with a plain container |
| **1. Remember** | Finish a long question despite a restart | Task record, event log, lease, resume; existing read-only tools only | Killing the Pod at each step of a test task never loses it, and a stalled Pod cannot write |
| **2. Work at a desk** | Reproduce a bug, run the tests and reply with a proposed patch | Workspace manager, proxy, broker (read only), checkpoints | It reproduces real bugs in one repo; network tests show nothing else is reachable |
| **3. Do assigned work** | Turn a request into a PR and handle CI and review | Publishing, PRs, review comments, the rules in §8; one enabled repo first | People merge most of its PRs in that repo with small changes |
| **4. Pick up work** | Take tasks labeled for it, within limits | Tracker polling, limits per repo and per day, task proposals | It works through a labeled backlog without someone starting each task |

Phases 0 and 1 do not depend on each other and can run side by side.

**Reading code during a triage is not a phase here.** Triage lacked code and configuration in many of the cases it did worst on (015 §11.1), but 015's `ask_peer` now answers those questions. If a gap remains, a read-only git tool closes it more cheaply: reading code does not run it, so it needs no workspace.

**Measure from phase 3:** share of PRs merged, how much people changed them, time from request to PR, cost per merged PR, and how often Moose asked for help. The number of PRs opened is not a goal.

## 12. Risks and open questions

> **019:** Q1 and Q5 are answered (EC2; PostgreSQL), and Q3 is GitLab. Q2, Q4, Q6 and Q7 stay open.

| Risk | Handling |
|---|---|
| Some tools fail or are slow under gVisor, mostly those with many small files or nested sandboxes. This repo's executor tests start their own sandbox and may fail | Phase 0 measures it; Kata for those repos |
| agent-sandbox's API is still `v1beta1` | Pin the version; only the workspace manager uses it |
| The broker grows: it must read commits, not just pass them on | Use git itself for that; keep rules to branch, paths and secrets |
| Many PRs that nobody wants to review | One repo first, a limit on open PRs, and the measures above |
| More to run: a controller, a runtime on nodes, a manager, a broker and a proxy | Each phase must show its value before the next |

| # | Open question | Proposal |
|---|---|---|
| Q1 | Which cluster runs workspaces, and can gVisor be installed on its nodes? | Decide first; phase 0 depends on it. If it is not Moose's own cluster, the manager and broker need a protected way in |
| Q2 | Which repo is first? | A private one with good tests, active reviewers and no secrets in CI |
| Q3 | GitHub or GitLab first? | The one that hosts the first repo; the broker hides the difference |
| Q4 | Build images per repo, or one shared image? | One shared image, until setup time is a measured problem |
| Q5 | Is S3 enough once Moose picks its own tasks? | Yes until phase 4; then consider PostgreSQL or a workflow engine if listing, claiming or timers become awkward |
| Q6 | Can Moose review its own PR? | It may check its work, but its approval never counts |
| Q7 | How does Moose know a Slack user's git account? | A reviewed list per repo first; a lookup later if the list becomes a burden |
