# neotags — Design 018: Tasks and workspaces

Status: **Draft**, nothing built · Date: 2026-12-22 · Builds on: 003 (S3 records), 004 (shared state), 014 (work objects) · Changes: 014's read-only rule, for coding tasks only (§8)

Moose should work like a teammate: take a task, do it, show the result, and handle the feedback. Today it can answer and investigate, but it has nowhere to work and forgets a run when its Pod restarts.

This design gives each task **its own computer** (a workspace) and **a durable record** of what was done. In short:

- The agent stays in Moose. The workspace is a tool it uses, and can be thrown away.
- [agent-sandbox](https://github.com/kubernetes-sigs/agent-sandbox) creates and manages workspaces as Pods.
- [gVisor](https://gvisor.dev/) keeps the code in a workspace away from the node's kernel.
- Credentials never enter a workspace. A pull or merge request (PR below) is how work leaves it, and a person merges it.

## 1. What changes

| A teammate can... | Moose today | With this design |
|---|---|---|
| Have a desk to work at | Runs one declared command, then its files are deleted | A workspace per task: repo, shell, tools, disk |
| Remember where they stopped | A restart ends the run | The task continues from its log |
| Work for hours, or wait for a reply | Minutes per run | Many short runs on one task, with pauses between them |
| Do several things at once | Shared process and sandbox slots | Separate workspaces that cannot affect each other |
| Pick up work | Only answers when called | Takes tasks assigned to it, later from a labeled backlog |
| Hand work over for review | Posts text | Opens a PR and responds to review comments |

## 2. One task, start to finish

> **Mei, in Slack:** `@moose` the export job drops the last row when the file ends without a newline. Can you fix it?

1. **Task.** Moose creates a task tied to the thread and replies that it has started.
2. **Workspace.** Reading the thread needs no computer. The first time Moose wants to look at code, a workspace is created and the repo is cloned.
3. **Work.** Moose finds the bug, writes a failing test, fixes the code and runs the tests. Every step goes in the task's log.
4. **A deploy restarts Moose.** The new Pod reads the log and continues. The workspace never stopped.
5. **PR.** Moose pushes its branch, opens a PR and posts the link in the thread. The workspace is paused.
6. **Review.** The next day a reviewer asks for a clearer name. The comment belongs to the same task, so the same workspace resumes, with its files in place.
7. **Done.** A person merges the PR. The workspace is deleted; the log stays.

## 3. The main idea: keep the brain, the notebook and the desk apart

| Part | What it is | If it is lost |
|---|---|---|
| **Brain** | The agent run in Moose: calls the model, chooses tools | Another Pod starts a new run from the notebook |
| **Notebook** | The task and its event log, in S3 | It must not be lost, so it lives outside the other two |
| **Desk** | The workspace: a Pod with the repo and tools | A new one is created from the last pushed commit |

Anthropic describes the same split for its [Managed Agents](https://www.anthropic.com/engineering/managed-agents). They began with all three in one container: losing the container lost the session, and generated code ran next to credentials.

The alternative is to run a complete coding agent inside the Pod. It is quicker to build, but puts the model credentials and the task's history beside untrusted code, and the task dies with the Pod.

## 4. How it fits together

```mermaid
flowchart TB
  IN["Slack, alerts; later issues and PR comments"] --> T
  subgraph BOT["Moose: trusted"]
    T["Task service"] --> R["Agent run<br/>(brain)"]
    R --> G["Tool guard"]
  end
  T <--> L[("Task + event log<br/>(notebook)")]
  R --> L
  G -->|"create, pause, delete"| M["Workspace manager"]
  M --> A["agent-sandbox"]
  A --> W
  G -->|"run command, read, write"| W
  subgraph WS["Workspace namespace: untrusted"]
    W["Workspace Pod on gVisor<br/>(desk)<br/>repo, tools, no credentials"]
  end
  W -->|"packages, allowlisted"| X["Egress proxy"]
  W -->|"clone, push"| B["Git broker<br/>holds the credentials"]
  B --> H["Git host"]
  G -->|"open PR"| B
```

| Component | New? | Does |
|---|---|---|
| Task service | new | Creates and claims tasks, starts runs, applies limits |
| Agent run | exists (`src/runs/`) | Gets workspace tools, and can start from a log |
| Workspace manager | new, small | The only part with Kubernetes rights: creates workspaces from approved templates, in one namespace. Moose's own Pod keeps having no service account token |
| agent-sandbox | adopted | Creates, pauses, resumes and deletes Pods and their disks |
| Git broker | new, small | Adds credentials and decides which repos and branches may be reached (§7) |
| Egress proxy | from the executor's | Allows only listed hosts |

The executor sidecar stays for skill packs. Its commands are short, declared in advance and keep nothing, so they need no workspace.

## 5. Why agent-sandbox and gVisor

They solve different problems. agent-sandbox **manages** the computer; gVisor **isolates** it.

**agent-sandbox** is a Kubernetes SIG Apps project (v1.0.15, API `v1beta1`). It has most of what we would otherwise write: a Pod with a stable identity and a disk, pause and resume, expiry, warm pools, `sandboxd` (runs commands and transfers files) and a TypeScript SDK.

**gVisor** answers most system calls from its own kernel, so workspace code does not talk to the node's kernel directly. A workspace runs install scripts, tests and commands written by a model that has read untrusted text, so a plain container is a weak boundary. gVisor needs no special nodes, and a Pod selects it with one field:

```yaml
spec:
  podTemplate:
    spec:
      runtimeClassName: gvisor
      automountServiceAccountToken: false
```

| Alternative | Why not first |
|---|---|
| Git worktrees in Moose's Pod | Repo code would run beside Moose's secrets |
| Plain container | Shares the node's kernel. Acceptable for a prototype on our own repos |
| Kata (microVM) | Stronger, but needs nodes with virtualization. **The fallback** for repos that fail under gVisor |
| [Agent Substrate](https://github.com/agent-substrate/substrate) | Can also save memory, packs idle workspaces densely and injects credentials. Needs Kubernetes 1.36 or later with extra features on, its own control plane and PostgreSQL, and has no official AWS install. **Worth revisiting** if it becomes a shared platform or idle workspaces become a real cost |
| Hosted sandbox service | Source code leaves our network |

The rest of Moose sees only the `Workspace` interface (§6), so either choice can change later.

## 6. The workspace

One per **task**, not per conversation: the Slack thread, the issue and the PR comments all lead to the same files.

```ts
interface Workspaces {
  /** Returns the task's workspace: existing, resumed, or new from its last pushed commit. */
  open(taskId: string, spec: { repo: string; ref: string; template: string }): Promise<Workspace>;
  suspend(taskId: string): Promise<void>;
  delete(taskId: string): Promise<void>;
}

interface Workspace {
  exec(cmd: { callId: string; command: string; cwd?: string; timeoutSec: number }): Promise<ExecResult>;
  readFile(path: string): Promise<Uint8Array>;
  writeFile(path: string, data: Uint8Array): Promise<void>;
}
```

This is separate from `Sandbox` (`src/sandbox/`), which runs only commands a skill pack declares. In a workspace any command may run; the limits are on what the workspace can reach.

```mermaid
stateDiagram-v2
  [*] --> Running: first tool call that needs it
  Running --> Paused: idle 30 min, or waiting for a person
  Paused --> Running: next tool call
  Running --> Deleted: task closed
  Paused --> Deleted: task closed, or 7 days idle
  Deleted --> Running: reopened, from the last pushed commit
  Deleted --> [*]
```

- **On demand.** A task that never needs code never gets a Pod.
- **Pause keeps the disk, not memory.** The repo and installed packages stay; running processes stop.
- **The disk is a cache.** Moose pushes work-in-progress commits to its own branch at checkpoints and before a pause. That branch is what survives losing a workspace.
- **Limits** on CPU, memory, disk and lifetime come from the template. Workspaces run in their own namespace, preferably on their own nodes.

## 7. Network and credentials

gVisor protects the node. It does not stop code from sending data to a host it can reach, so the network is controlled separately.

- **Deny by default.** A workspace reaches only the egress proxy and the git broker; only Moose reaches the workspace. We must set this policy ourselves: agent-sandbox's default allows the whole public internet.
- **No credentials inside.** No model key, git token, cloud role or Kubernetes token. The workspace's git remote points at the broker.
- **The git broker decides.** It knows which task a workspace belongs to, and allows reads of that task's repo and pushes only to `<bot name>/<task id>/*`. It uses short-lived tokens; on GitHub, an App token lasts one hour and can be [limited to one repo and a few permissions](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app).
- **CI is a way out too.** A pushed branch may start CI, where changed tests or pipeline files could read CI secrets. Before a repo is enabled, its CI must give the bot's branches no secrets, and the broker refuses changes to pipeline files.

## 8. What Moose may do alone

014 allows only reads until there is an approval step. This design adds one narrow case, where the PR is that step:

| Action | Rule |
|---|---|
| Read an enabled repo; edit and run anything in the workspace | Alone |
| Push its own branch; open or update its own PR | Alone, in enabled repos |
| Create a follow-up task | Proposes it; a person accepts |
| Merge, deploy, change production, change CI pipelines | Never, in this design |

The broker and the git host's branch protection enforce this, not the prompt. A PR may have more readers than the thread or alert it came from, so its text follows 014's `visibility` rule and is redacted like any other post.

## 9. Tasks and the event log

A task is a new `kind` of 014's work object, so threads, alerts and PRs attach to it by key, as they do for the other kinds.

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> running: claimed
  running --> waiting: needs an answer
  waiting --> running: answered
  running --> in_review: PR opened
  in_review --> running: changes requested
  in_review --> done: merged or closed
  running --> failed: limit reached, or gave up
  failed --> queued: retried by a person
  done --> [*]
```

- **People keep their tracker.** Issues and tickets stay where people plan. The task holds only Moose's progress and links to them.
- **One worker at a time.** A claim is a lease that is renewed and expires. Each new claim raises a number, and writes with an older number are refused, so a Pod that wakes up late cannot interfere.
- **Storage** is what we have: records and events in S3 with conditional writes (as in 003), the hot lease in Redis. S3 decides if they disagree.
- **A task is many runs.** Each run keeps a step and time limit. The task has its own limits on cost, runs and age.

**The log** records messages, tool calls, results, pushes and state changes, in order. The model sees a shortened view of it; shortening never changes the log. Outputs are redacted before they are stored.

**A call is logged before it runs, and its result after.** A call without a result was interrupted, and Moose does not guess:

| Interrupted | On restart |
|---|---|
| Read or search | Run it again |
| Shell command | Tell the model the outcome is unknown, so it checks the files first |
| Push, open PR | Ask the git host whether it happened, then act |

## 10. When something breaks

| What happens | What Moose does |
|---|---|
| Moose restarts or crashes | Another Pod takes the expired lease and continues from the log |
| The workspace dies | The model gets a tool error; the next call opens a new workspace from the last push. Unpushed edits are lost, and the model is told |
| A command hangs | It is stopped at its time limit |
| No room for a workspace | The task waits in `queued` and says so |
| The same failure repeats, or a limit is reached | Stops, and posts what it tried and what it needs |
| A malicious instruction in an issue or repo | It can damage only its own workspace and branch. No credentials are there, and a person reviews the PR |

## 11. Getting there

Each phase is useful alone and brings Moose one step closer to a teammate.

| Phase | Moose can now... | Build | Done when |
|---|---|---|---|
| **0. Prove it** | | agent-sandbox and gVisor on a non-production cluster; 3 to 5 real repos, including this one | We know which builds pass, and how long create, clone, install and resume take, compared with a plain container |
| **1. Read code** | Check the code during a triage or question | Workspace manager, proxy, broker (read only), search and read tools | A triage cites code it read; its time limit still holds; network tests show nothing else is reachable |
| **2. Remember** | Survive a restart | Task record, event log, lease, resume | Killing the Pod at each step of a test task neither loses it nor repeats a push |
| **3. Do assigned work** | Turn a request into a PR and handle review | Write tools, pushes, PRs, review comments; one enabled repo first | People merge most of its PRs in that repo with small changes |
| **4. Pick up work** | Take tasks labeled for it, within limits | Tracker polling, limits per repo and per day, task proposals | It works through a labeled backlog without someone starting each task |

Phase 1 comes before 2 because triage runs are short and gain at once: in 015's comparison, code and configuration came up in 26 cases of the alert type Moose did worst on. Phase 3 needs both.

**Measure from phase 3:** share of PRs merged, how much people changed them, time from request to PR, cost per merged PR, and how often Moose asked for help. The number of PRs opened is not a goal.

## 12. Risks and open questions

| Risk | Handling |
|---|---|
| Some tools fail or are slow under gVisor, mostly those with many small files or nested sandboxes. This repo's executor tests start their own sandbox and may fail | Phase 0 measures it; Kata for those repos |
| agent-sandbox's API is still `v1beta1` | Pin the version; only the workspace manager and the workspace client use it |
| Many PRs that nobody wants to review | One repo first, a limit on open PRs, and the measures above |
| More to run: a controller, a runtime on nodes, two small services | Each phase must show its value before the next |

| # | Open question | Proposal |
|---|---|---|
| Q1 | Which cluster runs workspaces, and can gVisor be installed on its nodes? | Decide first; phase 0 depends on it |
| Q2 | Which repo is first? | One with good tests, active reviewers and no secrets in CI |
| Q3 | GitHub or GitLab first? | The one that hosts the first repo; the broker hides the difference |
| Q4 | Build images per repo, or one shared image? | One shared image, until setup time is a measured problem |
| Q5 | Is S3 with Redis enough once Moose picks its own tasks? | Yes until phase 4; then consider PostgreSQL if listing and claiming tasks becomes awkward |
| Q6 | Can Moose review its own PR? | It may check its work, but its approval never counts |
