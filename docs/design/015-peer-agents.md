# neotags — Design 015: Team connectors: site runners and peer agents

Status: **Phase 1 built** (relay, peer module, triage consult); phases 2–5 as §12 · Date: 2026-12-16 · Used by: 014 (Connected Moose: peers as capabilities and tool providers, §7 there) · Amends: 004 (§5.4)

(v5, renumbered from the draft 013-peer-agents: the transport is a relay that peers dial out to, §5, after a survey of how products reach agents without inbound ports and a read of the team agents' source; the team side is a module of the skeleton they fork, §10. v6: site runners, §11. v7: triage consults a team's agent for code, configuration and docs, §3.3, because a triage comparison showed that is what the bot lacked on the alerts it lost most; site runners only where a data gap remains after that.)

The bot is meant to be the one entry point for every team: one alert triage for all teams' alerts, one place to ask. Teams' own systems and agents hold what it needs, in networks it cannot reach. Two connectors, on one relay that the team side dials out to:

- **Peer agents** (§3 to §10): a team's own AI agent (a networking team's: Q&A over its code, configuration and docs, path analysis between two addresses, topology, component versions; a storage team's: Q&A).
  - In **triage**, the bot asks it narrow questions about code, configuration and docs, and cites the answers next to its own observed evidence (§3.3).
  - In **Slack and DMs**, the bot routes requests to it, so people need not know which agent to ask.
- **Site runners** (§11), only where a triage gap remains after that: the bot's own executor, placed inside a team's network, runs the read-only commands of that team's skill pack where its databases, clusters and nodes are.

**Adding the next team must be quick and need no code in the bot**: a registry entry and one module in the team's agent, a triage knowledge pack, and a site runner only if needed.

014 owns how both are used inside the bot (the tool plane, a `peer:<name>` capability for delegation, `ask_peer` for consultation, work objects, bindings, the ledger, verification). This design owns the rest: the wire contract (§4), the transport (§5), the registry (§6), onboarding (§7), identity (§8), observability (§9), the peer-side module (§10) and site runners (§11).

## 1. Principles

0. **The bot triages; teams lend knowledge.** For work the bot owns (alert triage), the bot runs the investigation, with its own observed evidence. A team's agent answers what only the team knows (its code, configuration, docs) as cited peer evidence (§3.3), and a site runner (§11) gives the bot's runs a team's systems only where that is still not enough. The bot never hands its triage to a team's agent.
1. **A peer is a black box.** The bot does not copy a peer's tools, prompts, databases or credentials. The team keeps ownership, and keeps its own Slack bot.
2. **Peers dial out.** A team agent opens no inbound port for the bot: it connects out to one relay endpoint (§5). An agent that already serves A2A over HTTPS is called directly instead (§5.5).
3. **One contract, one module.** Payloads are A2A-shaped objects (`kind`-tagged parts, `messageId`, `contextId`, `artifactId`), not yet validated against the v1.0 schema. Teams on the shared agent skeleton get the client by porting one module (§10).
4. **The bot owns the conversation; the peer owns the answer.** The bot routes, picks the skill, enforces guardrails, keeps the thread, delivers and measures. A delegated answer reaches the user as the peer wrote it, with attribution.
5. **Read-only, and identity from day one.** Only skills a peer declares read-only are called, and every task carries a signed requester (§8). Skills that write (create tickets, commit, approve, merge) stay on the team's own bot until per-skill authorization on that identity is proven.

## 2. What others do

From a survey of vendor docs, engineering blogs, specs and papers (2025-2026):

| Finding | Source |
|---|---|
| One front door over many specialist agents: orchestrator + registry + identity gateway (Copilot Studio, Gemini Enterprise, AWS AgentCore and Agent Registry, MuleSoft Agent Fabric) | [AWS Agent Registry](https://aws.amazon.com/blogs/machine-learning/manage-agents-tools-and-skills-at-scale-with-aws-agent-registry/), [MuleSoft](https://blogs.mulesoft.com/dev-guides/how-salesforce-tames-agent-sprawl-with-agent-fabric) |
| Closest product: Azure SRE Agent asks the networking team's agent; the receiving team approves each caller; one hop; "agents share findings, not access" | [Azure](https://sre.azure.com/docs/capabilities/agent-to-agent) |
| A2A v1.0's bindings (JSON-RPC, gRPC, HTTP+JSON) all make the peer the listening server; push notifications go agent → client. No standard binding serves a peer that cannot listen; a WebSocket binding is only proposed | [A2A spec](https://a2a-protocol.org/latest/specification/), [A2A custom bindings](https://a2a-protocol.org/latest/topics/custom-protocol-bindings/) |
| Products that reach private agents and runners have them **dial out and pull**: Rootly private agent (outbound stream, leases, heartbeats, cooperative cancel), Datadog private action runner (HTTPS dequeue, heartbeat), PagerDuty/Rundeck runners, GitHub Actions and GitLab runners (long poll), Temporal workers (task-queue poll), Slack Socket Mode | [Rootly](https://docs.rootly.com/private-agent), [Datadog](https://docs.datadoghq.com/actions/private_actions/), [GitLab long polling](https://docs.gitlab.com/ci/runners/long_polling/), [Temporal task queues](https://docs.temporal.io/task-queue) |
| Long poll over held streams behind load balancers: an ALB ignores HTTP/2 PING and cuts idle streams at 60 s; a stream pins to one replica | [ALB attributes](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/edit-load-balancer-attributes.html) |
| Every pull system is at-least-once; exactly-once effects come from an idempotency key checked by the worker; results are completed by id from any replica (Temporal async completion), with pub/sub only as a wake-up | [Temporal activity execution](https://docs.temporal.io/activity-execution), [Rootly HTTP provider](https://docs.rootly.com/private-agent-http) |
| Redis replication is asynchronous: a failover can lose acknowledged writes | [Redis Sentinel](https://redis.io/docs/latest/operate/oss_and_stack/management/sentinel/) |
| Zero trust: network location is not authorization; one enforcement point beats many exposed endpoints | [NIST SP 800-207](https://nvlpubs.nist.gov/nistpubs/SpecialPublications/NIST.SP.800-207.pdf) |
| Set aside for now: NATS leaf nodes (clean, but a second HA system and a TCP listener at the edge), Temporal Nexus (external endpoints experimental), AGNTCY SLIM (A2A binding experimental), tunnels and overlays (reachability, not authorization; a stolen enrollment key is network membership) | [NATS leaf nodes](https://docs.nats.io/learn/topologies/leaf-nodes), [Temporal Nexus](https://docs.temporal.io/nexus), [SLIM](https://blogs.agntcy.org/technical/2026/02/03/slim-v1.html), [HF intrusion](https://huggingface.co/blog/agent-intrusion-technical-timeline) |
| Don't paraphrase a specialist; routing degrades with look-alike agents, not count | [LangChain](https://blog.langchain.com/benchmarking-multi-agent-architectures/), [arXiv 2606.17519](https://arxiv.org/html/2606.17519) |

## 3. Architecture

### 3.1 Constraints from the team agents

From the team agents' source:

- **No listener.** Each is one long-running process connected to Slack over Socket Mode (outbound). None accepts inbound connections, and they run in other networks than the bot.
- **A shared skeleton.** Team agents are forks of one Python skeleton: a Slack runtime, a dispatcher, skills written against a duck-typed `reply` object, a pool per kind of work with a few slots, a job table re-run after a restart. Forks diverge, so the module of §10 is ported per fork.
- **Two kinds of skill.** Deterministic skills (seconds; structured inputs; text with a PNG or a table) and an LLM Q&A skill (a CLI agent over local docs and code, up to about 20 minutes, its own session per thread).
- **Regex dispatch** inside the agent, with Q&A as the fallthrough, and Slack-only interaction (modals, dropdowns, in-place edits) for the deterministic skills.
- **Writes exist**, some reachable from text alone (a ticket from a keyword, a review from any MR link).

So the bot names the skill and its parameters (the team's dispatcher never sees bot traffic), only read-only skills are reachable, and the transport cannot need the team to accept connections.

### 3.2 Shape

```mermaid
flowchart LR
  U[Slack, O2 panel, triage] --> C["peer:name capability / ask_peer (014)"]
  C --> D[Delegator]
  D --> S[("Peer task store: Redis; files in S3")]
  E[Relay port] --> S
  P1[Networking team agent] -->|"dial out: pull, events, files"| E
  P2[Storage team agent] -->|dial out| E
  S --> N[Slack delivery: the Pod that ends the task]
  S --> W[ask_peer and O2: the waiting run polls]
```

- **Delegator** (`src/peers/`): puts a task in the store. For a Slack delegation it returns at once (no run slot, no connection held); `ask_peer` and the O2 panel wait for the result (§5.2). In phase 1 only `ask_peer` is built.
- **Relay** (`src/entries/peer-relay.ts`): a separate port and Service where peers pull tasks and post events and files (§5.3).
- **Slack delivery**: whichever Pod makes a task terminal posts the answer from the reply target stored with it (§5.2).

**Skill and parameters are picked by the bot.** After the router picks `peer:<name>` (014), one tool-less `LlmClient` call (`purpose: peer_params`, its `chat` span) picks a skill from the peer's card and fills its parameters against the skill's JSON Schema; the card's text is untrusted in that prompt, as in the router's. For a follow-up ("and port 443?") the call also sees the context's last skill and parameters (`lastSkill`, `lastParams` on the work object's `peers[name]`, 014). A missing required parameter is asked in the thread by the bot; free-form questions go to the peer's Q&A skill as text. No bot model writes the answer.

**Thread binding until 014's bindings exist.** A peer's reply carries message metadata (`neotags_peer: {peer, contextId}`). A mention in a thread whose latest bot reply has it, within 30 minutes, makes that peer's capability the default for the mention (as `triage-followup` is for triaged threads, `src/router/routes.ts`); the router still sees the other routes. 014's bindings replace this when they land.

### 3.3 Consulting a peer from triage

The bot's triage stays one investigation in one reply (006). A team's agent is asked what the bot's own sources cannot tell:

```mermaid
sequenceDiagram
  participant A as Alert post
  participant T as Bot triage (full run)
  participant O as O2 tools
  participant P as Team agent (qa, path, topology, versions)
  A->>T: alert in a team's alert channel
  T->>O: requests in the alert's scope and window, callers via pod metadata
  O-->>T: observed: 28 admin requests without a service token, from two services
  T->>P: ask_peer qa: which callers does the admin allowlist hold on this cluster, at version v3.1? cite files
  P-->>T: agent: one of the two is not listed (policy file, lines 28-34)
  T->>A: one reply: observed requests [E3], the team agent's finding [E4, attributed], verdict and next step
```

- **What to ask.** Code, configuration and docs through `qa`: what a component does, why a counter or log line fires, what a policy or allowlist file holds, what a release changed. The team's self-service checks, which run in seconds without a model: `path` for reachability alerts; `topology` for alerts that name a tenant or VPC (its networks, gateways and the agent's configuration checks; configuration from the team's databases, not live device state, and the reply keeps that caveat); `versions` for the orchestrator, controller and network-element builds of the alert's environment (an element on a non-CI build, or a cluster on mixed builds, is itself a finding). The team's triage pack (below) says, per alert type, which questions help. Data the bot can query itself (logs, metrics, traces) is never asked for.
- **Asked well.** Narrow, with the scope (cluster, route group), the window and the deployed version from the bot's own evidence or from `versions`; the answer cites files and lines. A peer reads its own mirrors (default branches), so it says when its copy differs from the version asked about.
- **Budget.** In the full run only (the first look stays within its minutes); at most 4 peer calls per triage, at most 2 of them `qa` (014 §7). The peer `qa` gets `total = remaining − 10` s of the run's wall clock, `wrap = min(300, max(30, 0.2·total))`, its run `timeout = total − wrap`, and needs at least 120 s; the checks get at most 120 s, within the remaining wall clock. A late or failed answer is a blind spot in the reply, never a delay of it.
- **Evidence.** Each answer is a ledger entry of triage's own ledger (`src/triage/ledger.ts`; 014's work-object ledger later) with trust `agent` and the peer it came from (`Ledger.addPeer`; rendered `[n] <agent>: <label>`), rendered as the team agent's finding with its name. A verdict needs an observed entry too: the peer explains, the bot's data shows (014 §7). Code enforces it: if every cited entry that resolves is `agent` trust, the verdict drops to `confidence: "low"`, logged and added as a triage span event.
- **Know-how: the team's triage pack.** A skill pack with no commands, given only to triage runs of that team's channels (`triage.channelPacks`: channel → packs): which environment and cluster to query for which alert, staying inside the alert's own scope and firing time, how to find the caller from logs and pod metadata, runbooks per alert type, known false positives, and which questions to put to the team's agent. Triage runs (first look, full run, follow-ups) get `agent.entries.triage` plus their channel's packs; `run.json` records the packs used. Written with the team; a team that runs its own alert bot has most of it in that bot's prompts.
- **Requester.** The triage's system actor (§8), signed like any other.

**One open task per peer and context.** A mention while the context's task is queued or running gets "still working on the previous one" (as the team agents do for their own threads); the answer to an `INPUT_REQUIRED` question is not such a mention. `ask_peer` runs with `executionMode: "sequential"` (Pi may call tools in parallel), its `contextId` is one per (run, peer), rotated after a timeout or cancel, and the store serialises tasks per context.

## 4. The wire contract

A2A-shaped objects in a relay envelope (`kind`-tagged parts, `messageId`, `contextId`, `artifactId`; not validated against the v1.0 schema until `transport: a2a`). A peer that serves A2A over HTTPS is reached with the standard binding instead (§5.5); the objects are the same.

**`ask_peer` parameters** (014 §6, §7): `{peer, skill, question, params?}`. `params` is validated in code with ajv against the skill's `params` JSON Schema from the card; an invalid call is a tool error, never sent.

**Card** (sent by the peer on `hello`): an A2A agent card, plus per skill `kind` (the peer's pool it runs in), `params` (JSON Schema, optional), `readOnly` (extension field; must be true), `deadlineSec`, `artifacts` (kinds it may return).

**Task envelope** (what a pull returns):

| Field | Meaning |
|---|---|
| `taskId` | UUIDv7; the idempotency key for everything about this task |
| `contextId` | the conversation with this peer, generated by the bot: 014's `peers[name].contextId` once work objects exist, until then one per thread and peer; never the Slack ts, so it never collides with the peer's own sessions |
| `message` | A2A `Message`: a text part (the user's request, redacted) and, for skills with params, a data part with them |
| `skill` | always set; a skill of the card |
| `requester` | §8, including the signed token |
| `deadlineSec` | seconds left when the task is handed out (relative, no clock comparison across hosts); `deadlineAt` for logs only. The requester JWT's `exp` is the only cross-host clock comparison, with 60 s of leeway each way |
| `attempt`, `leaseId` | delivery attempt and the lease it holds |
| `hops` | 1; a peer never delegates a relay task further (014 §7) |
| `traceparent` | W3C trace context |

**Events** (`POST /peers/v1/tasks/{taskId}/events`, body ≤ 256 KiB): `{seq, leaseId, kind, payload}`, `seq` from 1 without gaps; duplicates by `(taskId, seq)` are accepted and ignored, a gap gets the last contiguous `seq` back. Kinds: `accepted` (in the peer's pool, with its queue position), `status` (`WORKING`, logged and on the span; not posted), `artifact`, `final` with one of `COMPLETED`, `FAILED` (a readable reason), `REJECTED`, `INPUT_REQUIRED` (the question; choices as data), `CANCELED`.

Enforced caps: at most 256 non-final events on one task (a further non-final event gets 413 `too_many_events`, and its `seq` is not recorded; a `final` is always accepted, so a task's list holds at most 257 events); a `status` message and an `answer` are ≤ 4000 characters; a final reason ≤ 500; a question ≤ 1000; choices ≤ 20; a table ≤ 100 rows and 20 columns; slots per kind on `hello` and `pull` 0–16. Over a table's rows or columns, a `status` message, a final reason, a question, or choices gets 400 `bad_event`; slots out of range get 400 `bad_card` on `hello` and 400 `bad_request` on `pull`; an `answer` over 4000 characters, cumulative text artifacts over 128 KiB, a single artifact or file over its size cap, or a request body over its cap gets 413 `too_large`.

`INPUT_REQUIRED` ends the relay task; the user's answer is a new task in the same context, which the peer reads with the context's earlier parameters. (In A2A the same task continues; `transport: a2a` follows the spec.)

**Answer**, at most 128 KiB of text in all (014 §7):
- one markdown text artifact, ≤ 4000 characters (Slack mrkdwn accepted);
- optional `detail` text (≤ 64 KiB; posted as a file);
- optional `data` (≤ 64 KiB; the structured result, for `ask_peer`);
- optional `table` (rows and columns; the bot renders it);
- optional images: PNG or JPEG only (fewer types than 012 §4), by magic bytes, ≤ 4, 5 MiB each, 12 MiB in all.

Never Slack blocks: interactive elements belong to the team's own bot.

## 5. Transport: the relay

The relay carries two kinds of work with the same pull, leases, store and keys: agent **tasks** for peers (this section) and **exec** requests for site runners (§11.3).

### 5.0 Overview

**Where everything runs.** Arrows point the way connections are opened: nothing enters the team's network, and the bot's only new inbound path is the relay port behind the public edge. Every Pod runs the same code; any of them can create a task, serve a pull, take an event, sweep or deliver.

```mermaid
flowchart TB
  subgraph SL["Slack"]
    USER["User in a thread"]
    TBOT["Team's own Slack bot"]
  end

  subgraph DC["Team network: no inbound connections"]
    subgraph AG["Team agent: one process"]
      SRT["Slack runtime (Socket Mode)"]
      DISP["Slack dispatcher (regex)"]
      subgraph RM["Relay module (§10)"]
        LOOP["Pull loop + heartbeats"]
        LED[("Ledger: taskId, lease, state")]
        PSK["Peer skills: path, topology, versions, qa → CollectingReply"]
      end
      POOL["Pool per kind: path n slots, ask m slots"]
      LIB["Team libraries, Q&A CLI agent"]
    end
    TDATA[("Team databases, docs, code")]
  end

  subgraph AWS["Bot's network"]
    EDGE["Public edge: TLS, source allowlist, rate limit per key"]
    subgraph K8S["Bot namespace: default deny"]
      subgraph POD["Each bot Pod (2 or more, same code)"]
        SLE["Slack entry (Socket Mode)"]
        RT["Router + peer_params call"]
        DEL["Delegator"]
        REL["Relay handlers :3002"]
        SWP["Sweeper, every 10 s"]
        DLV["Slack delivery (recorded steps)"]
        RUN["Runs: ask_peer, O2 panel"]
      end
      subgraph RD["Redis: peer task store"]
        Q[("Queues per peer and kind")]
        REC[("Task records: state, lease, deadline, delivery steps")]
        EVS[("Event lists per task")]
        CARD[("Cards + liveness per peer")]
      end
    end
    S3[("S3: peers/peer/taskId files, 7 days")]
    LLM["LLM gateway"]
  end

  USER -->|"1 @bot request"| SLE
  SLE --> RT
  RT -.-> LLM
  RT --> DEL
  DEL -->|"2 create task + enqueue"| RD
  LOOP ==>|"3 HTTPS out: hello, pull, events, heartbeat, files"| EDGE
  EDGE ==> REL
  REL <-->|"compare-and-set"| RD
  REL -->|files| S3
  SWP <-->|"leases, deadlines"| RD
  RUN -.->|"poll 500 ms"| RD
  REL -->|"4 final: claims delivery"| DLV
  SWP -->|"timeout: claims delivery"| DLV
  S3 --> DLV
  DLV -->|"5 text, then files"| USER
  LOOP --> LED
  LOOP --> POOL
  POOL --> PSK
  PSK --> LIB
  LIB --> TDATA
  TBOT <-->|"people using it directly"| SRT
  SRT --> DISP
  DISP --> POOL
```

**One request, end to end.** The Pod that takes the request, the Pod that serves the pull and the Pod that receives the answer are usually different; nothing waits in one Pod's memory.

```mermaid
sequenceDiagram
  autonumber
  actor U as User
  participant A as Bot Pod A
  participant B as Bot Pod B
  participant C as Bot Pod C
  participant R as Redis
  participant F as S3
  participant M as Relay module
  participant K as Peer skill

  M->>B: hello (card, slots per kind)
  B->>R: store card, mark peer up
  M->>B: pull {path: 2, ask: 3}, held up to 20 s
  loop every 500 ms while held
    B->>R: take from queues (short commands)
  end
  U->>A: @bot is 192.0.2.10 to 198.51.100.7:443 reachable in stage?
  A->>A: router picks peer:net
  A->>A: peer_params: skill path, params from the card's schema
  A->>R: create task (state queued, reply target, deadline) and enqueue
  A->>U: hourglass reaction
  B->>R: compare-and-set queued to leased (leaseId, 30 s)
  B-->>M: task envelope (taskId, contextId, skill, params, requester token, deadlineSec)
  M->>M: ledger: taskId new, record lease
  M->>C: event seq 1 accepted (queue position)
  C->>R: compare-and-set leased to running, lease 90 s
  M->>K: run in the path pool
  loop every 15 s
    M->>C: heartbeat
    C->>R: extend lease, read cancel flag
    C-->>M: ok (or cancel: true)
  end
  K-->>M: text, PNG, detail via CollectingReply
  M->>C: upload PNG
  C->>F: put peers/net/taskId/path.png
  M->>C: event seq 2 artifact (text, file reference, detail)
  M->>C: event seq 3 final COMPLETED
  C->>R: compare-and-set running to delivering (claim)
  C->>U: post "via Networking agent" + text, record ts
  C->>F: read PNG
  C->>U: upload PNG in the thread, record step
  C->>R: delivering to delivered
  M->>M: ledger: taskId done
```

**Task states.** Every arrow is one compare-and-set on `(state, leaseId)` in Redis; whoever moves a task into a terminal state also claims its delivery. Self-loops: a heartbeat extends the lease; a peer that pulls a task again (its `accepted` was lost) adopts it under the new lease; a Pod that died mid-post leaves `delivering`, and the sweeper resumes at the next unrecorded step.

```mermaid
stateDiagram-v2
  [*] --> queued: Delegator creates (peer up, queue not full)
  queued --> leased: pull (lease 30 s)
  leased --> queued: lease expires before accepted (attempt < 3)
  leased --> failed: third attempt not accepted
  leased --> running: accepted (lease 90 s)
  leased --> leased: pulled again, adopted
  leased --> completed: final COMPLETED (finished before accepted)
  leased --> needs_input: final INPUT_REQUIRED
  leased --> failed: final FAILED
  leased --> rejected: final REJECTED
  leased --> canceled: final CANCELED
  queued --> canceled: cancel (ends canceled at once)
  leased --> canceled: cancel (ends canceled at once)
  queued --> failed: queueWaitSec passed (busy)
  running --> running: heartbeat
  running --> failed: heartbeats stop for one lease
  running --> canceling: deadline passed, or the waiting run ended
  canceling --> canceled: peer reports CANCELED, a late final (output dropped), or one more lease
  running --> completed: final COMPLETED
  running --> needs_input: final INPUT_REQUIRED
  running --> failed: final FAILED
  running --> rejected: final REJECTED
  running --> canceled: final CANCELED
  completed --> delivering
  needs_input --> delivering
  failed --> delivering
  rejected --> delivering
  canceled --> delivering
  delivering --> delivering: sweeper resumes
  delivering --> delivered: all steps done
  delivered --> [*]: record expires a day after the deadline
```

Phase 1 tasks are `mode: "wait"` only (`ask_peer`): the waiting run reads the terminal state and the artifacts itself, and cancels the task if it ends first. `delivering` and `delivered` are reserved for phase 2's Slack tasks, where the Pod that makes a task terminal claims delivery. A Slack task canceled at its deadline is posted as "timed out". `needs_input` posts the peer's question; the user's answer is a new task in the same context.

`final` is accepted from `leased` as well as `running` (a module may reject before accepting); from `canceling` its output is dropped and the task ends `canceled`. A cancel of a `queued` or `leased` task ends it `canceled` at once; only a `running` task goes to `canceling`, keeping its lease until a final or one more lease.

### 5.1 Operations

On the relay port, `Authorization: Bearer <peer key>`; the key names the peer, and every task operation checks the task belongs to it.

| Operation | Does |
|---|---|
| `POST /peers/v1/hello` | card, agent version, slots per kind; stored for every Pod (§5.2) |
| `POST /peers/v1/pull` `{slots: {kind: n}}` | long poll, held up to 20 s; returns up to `n` tasks per kind with free slots, from one queue per peer and kind, each with a lease of 30 s |
| `POST /peers/v1/tasks/{id}/events` | §4; `accepted` must come within the lease, which then becomes a heartbeat lease |
| `POST /peers/v1/tasks/{id}/heartbeat` | every 15 s while running; extends the lease to 90 s; `cancel: true` in the response when the bot wants it stopped |
| `POST /peers/v1/tasks/{id}/files` | one file per request as a raw body, with `Content-Type`, `X-Lease-Id` and `X-File-Name` headers; type and size checked, sha256 returned; the `artifact` event that references it follows. Without `artifacts.s3` it answers 501 `files_unavailable` and the module carries on without the image |

A peer pulls only for kinds with free slots, so its pool is the back-pressure; it reconnects with jittered backoff (1 s doubling to 30 s) and honours `Retry-After`. Any operation on a task that has ended gets 410, which means stop; an event or heartbeat with a superseded `leaseId` gets 409 `lease_superseded`.

Errors are `{detail: {code, message, ...}}`:

| Status | `detail.code` | When |
|---|---|---|
| 400 | `bad_request`, `bad_event`, `bad_card` | malformed body, event, or card |
| 401 | `unauthorized` | missing or wrong Bearer key |
| 404 | `unknown_task`, `not_found` | no such task (or another peer's), unknown path |
| 405 | `method_not_allowed` | wrong HTTP method |
| 409 | `seq_gap`, `lease_superseded`, `bad_state`, `too_many`, `hello_required` | out-of-order event (with `lastSeq`), stale lease, wrong state, file count cap, pull before hello |
| 410 | `task_ended` | the task has ended |
| 413 | `too_large`, `too_many_events` | body, file, or text/artifact cap; more than 256 non-final events on a task |
| 415 | `unsupported_media` | file type or magic bytes not PNG/JPEG |
| 429 | `too_many_pulls` | more than 2 pulls at once for one peer |
| 500 | `internal_error` | unhandled relay error |
| 501 | `files_unavailable` | no artifact store configured |
| 503 | `store_unavailable`, `shutting_down` | Redis unavailable (`Retry-After: 5`); draining relay |

### 5.2 Semantics

- **State changes are atomic.** Every transition is one compare-and-set on the task's `(state, leaseId)` (a Lua script on Redis): leasing, `accepted`, heartbeats, re-queueing, ending. ioredis `keyPrefix` applies only to the keys passed in `KEYS`; the queue and context keys are derived from prefixes passed in `KEYS` (`q:` and `ctx:` under the peer's `{<peer>}` hash tag) by appending the kind or context id read from the task hash, so every key stays under the prefix and hash tag. All timers use Redis `TIME` inside Lua, so lease timing never depends on a Pod's clock. Whoever makes a task terminal (a `final` event, the sweeper, a cancel) also claims its delivery in the same step (phase 1: none does; see G9 note under **Waiting runs**).
- **Delivery to the peer.** A pulled task not `accepted` within its lease goes back to its queue; after 3 attempts it ends `FAILED` ("the networking agent did not take the request"). A requeued task keeps its original queue window, so one past that window ends `FAILED` as `not_accepted`. An `accepted` task is never handed to another worker. If the same peer pulls a task again (its `accepted` was lost), the module adopts it under the new lease (§10).
- **A peer that is down.** A peer is up while it has pulled within the last 60 s. A request for a peer that is down is answered at once ("unavailable; ask in <owner channel>"). A queued task waits at most `queueWaitSec` (default 60 s for deterministic skills, 300 s for Q&A) before it ends `FAILED` as busy, and a queue holds at most `maxQueued` tasks per peer and kind (default 20); past that the request is refused as busy. An accepted task whose heartbeats stop ends `FAILED` after one more lease.
- **Store.** Per task, keyed by `taskId`: the envelope, state, lease, attempt, last contiguous `seq`, deadline, reply target (channel, thread, the triggering message), the span's start time and trace context, and the Slack delivery steps done. Applied events go in a Redis LIST per task (pulled with `LRANGE`, then one lease script per id that `LREM`s it), capped at 256 non-final events: a new non-final event past the cap gets 413 `too_many_events` and changes no state or `seq`; a `final` is always accepted, so the list holds at most 257 events. Cards and liveness per peer. A peer's keys share the hash tag `{<peer>}` for Redis cluster. Records and their event lists expire together, a day after the deadline. Files in the artifact store under `peers/<peer>/<taskId>/` (S3, a lifecycle rule of 7 days; `ArtifactStore.put` takes a binary body); an upload the task rejects with a deterministic code (`unknown_task`, `task_ended`, `too_large`, `too_many`) is deleted again (best effort) so no orphan is left; a racy rejection (`lease_superseded`, `bad_state`) leaves the object, since a concurrent upload of the same sha may be about to accept it.
- **Pull from any Pod.** A Pod serves a pull by polling the peer's queues with short, non-blocking commands every 500 ms within the long poll: the shared client's limits (500 ms timeout, no offline queue) hold, with no blocking command and no dedicated connection. A draining Pod answers pulls with 503 at once; a task leased by a response that could not be written comes back after its 30 s lease.
- **Slack delivery from any Pod.** The Pod that ends a task posts the answer: the attribution line and text (its `ts` recorded at once), then each file, each recorded, as the Outbox does (`src/outbox/`); a retry skips the recorded steps, so a Pod dying mid-post never posts twice. The hourglass reaction on the triggering message marks a task in progress, as for agent routes; there are no placeholder edits.
- **Waiting runs.** `ask_peer` (a run's tool call) and the O2 panel wait for the task in the run: they poll only the task's state every 500 ms with short commands until it ends, then read the record once for the outcome and artifacts; they keep their slot and the run's remaining wall clock (the task's deadline is cut to it, from `RunInput.runTools`' `softDeadline`), and cancel the task when the run is cancelled or its stream closes. They do not use Slack delivery. Phase 1 tasks are `mode: "wait"` only: no code moves a task into `delivering`, and the states stay in the type, reserved. The phase-1 backstop is the waiter's own timer: past deadline + 2 s the result is `timeout` and the task is cancelled, whatever the store says.
- **Sweeper.** On every Pod, every 10 s, each task changed by a compare-and-set (a short lock only avoids duplicate work): expired leases, overdue queue waits and deadlines, stuck deliveries. For two lease periods after Redis comes back from an outage, heartbeat lapses do not fail tasks (the peers' heartbeats got 503).
- **Backstop.** The Pod that created a Slack task keeps a timer for its deadline plus a minute; if the record is gone or not delivered then, it posts that the peer did not answer. A task lost with its Pod and its record (a failover during a restart) leaves only the hourglass reaction. Phase 1 has no Slack tasks; the waiter's own timer above is the backstop.
- **Cancel.** Past the deadline, or when the waiting run ends: `cancel` on the next heartbeat. Skills that cannot stop mid-way finish, and their output is dropped.
- **Deadlines.** The skill's `deadlineSec` from the card, capped by the entry's `timeoutSec`: deterministic skills 120 s, Q&A 1200 s by default; `ask_peer` gets the run's remaining wall clock through `RunInput.runTools` (`run.softDeadline`; 006 §4 for triage).
- **Without Redis** (one replica, as the chart enforces): the same store in memory (`MemoryPeerTaskStore`). On SIGTERM the relay answers pulls with 503 while events, heartbeats and files keep being accepted until the port closes; tasks are not cancelled.

### 5.3 Network

- **A separate port** (`peerRelay.port`, default 3002) with its own Service and its own entry on the public edge; port 3001 (O2 entry, internal API, `/metrics`) stays in-cluster only. The relay starts whenever a peer's `state` is not `off`, independently of agent runs (`o2Gateway`/`jobsApi`), so the transport and conformance can be tested without triage. Chart: the container and Service port, `networkPolicy.peerRelay` (who may reach it), and an Ingress or gateway route of its own.
- **At the edge**: TLS, the client's real address preserved, an allowlist of the peers' source addresses (defence in depth, never identity), a rate limit per peer key.
- **Peer side**: egress to the relay's host on 443; nothing inbound.
- **Startup checks**: the artifact store (S3) when more than one replica; Redis when more than one replica (already enforced).
- **Keys**: one per peer (`keyFromEnv`, and `nextKeyFromEnv` during a rotation), each at least 32 characters and distinct from every other peer key (including next keys), from `o2AgentKey`, the job keys and the admission key (003 §1). Short-lived client credentials or mTLS can replace them without contract changes.

### 5.4 Amendment to 004 (in effect)

004 keeps shared state out of the decision whether a question is answered, and builds no cross-Pod queue (004 §3, §4; `src/state/redis.ts`; AGENTS.md). Peer tasks are the exception: 004 and the comment in `redis.ts` carry this amendment; AGENTS.md names the peer task store under `src/peers/`.
- The task store decides delivery, and its queues span Pods.
- The peer task store (`op="peer_task"` in `SharedStateOp`) has **no memory fallback** when Redis is configured and failing: a task in one Pod's memory would never be pulled from another. Store methods throw `PeerStoreUnavailable` and count `neotags_shared_state_errors_total{op="peer_task"}`. `ask_peer` answers "unavailable" without submitting; the relay answers 503 `store_unavailable` (`Retry-After: 5`); waiters keep polling until their deadline and report a blind spot (`timeout`), trying a cancel; the sweeper skips the tick.
- When the store is unavailable at full-run start, the peer is not offered, the failure is not cached as absence (the next run or call tries again), and the run gets a blind-spot note naming the unreachable peer(s).
- Without Redis configured: an in-memory store (`MemoryPeerTaskStore`) and one replica, as the chart enforces.
- A failover can lose a queued or running task: the waiter reports a blind spot, and the peer's ledger (§10) keeps a redelivered task from running twice.
- Everything else in 004 stands.

### 5.5 Other transports

- `transport: a2a`: for an agent that serves A2A over HTTPS. The Delegator calls `SendMessage`/`GetTask`/`CancelTask`, version pinned to 1.0, the card's interface URL on the registered host; the store, delivery and everything else are as above.
- `transport: slack-handoff`: a stopgap for a team that has not ported §10. The bot mentions the team's bot (`handoffBotUser` in the entry) in the thread with a complete one-line request built from the entry's `handoffTemplates` (one per skill); the team's bot answers in the thread with its own UI. Only read-only skills without per-user gates (the team's bot sees the bot as the requester); the team's bot must be in the channel and allow it; it reads the whole thread, so `shareThread` does not apply; the bot ignores mentions from registered peers' bot users; no `ask_peer`, no O2.

## 6. Registry

Adding a peer is one entry. Entries and routing test sets live in the deployment's private configuration, not in this repo (they name internal teams, channels and requests).

```yaml
peers:
  net:
    displayName: Networking agent
    owner: { team: networking, slack: "#example-owner-channel" }
    transport: relay                  # relay | a2a | slack-handoff
    keyFromEnv: PEER_NET_KEY
    description: >-                   # what the router reads; reviewed text, never the card's
      Whether traffic between two addresses gets through and where it is dropped, tenant or VPC
      topology, network component versions, networking design and code questions.
    notFor: "Kubernetes networking, DNS, logs or metrics of a service, storage"
    skills: [qa, path, topology, versions]   # each readOnly in the card
    mode: [delegate, consult]         # 014 §7; phase 1 consult only (delegate is a warning)
    state: "shadow"                   # quote it: off | shadow | on (§7); phase 1 offers consult only when on
    allowedChannels: []               # where it is offered; empty: everywhere. Phase 1 checks the triage channel only; allowedDmUsers is phase 2
    shareThread: false                # send the thread excerpt with Q&A requests
    timeoutSec: 1200
    queueWaitSec: { default: 60, qa: 300 }
peerRelay:
  maxQueued: 20                       # queued tasks per peer and kind; beyond it submit answers busy
```

A read-only skill a team adds later (a new self-service check) is a function in its module (§10), a line in its `PEER_SKILLS` and card, its name in `skills`, and routing cases for it (§7); the bot's code does not change.

Startup checks as for `routes` and `mcp`: strict keys, names, keys present, ≥ 32 characters and distinct. A peer name matches `^[a-z][a-z0-9-]*$` and may equal neither a built-in route nor a configured route (they share the router namespace later). `notFor` is rendered into the router's prompt next to the description (a change to the prompt, which renders only `name: description` today).

## 7. Onboarding

1. **Module**: the team ports §10 to its agent, lists its read-only skills with kinds and parameter schemas, and passes the conformance script: hello; one task per skill; a write skill refused; an `INPUT_REQUIRED` round trip; a lost `accepted` (the task adopted, not run twice); the agent killed mid-task (reported `FAILED` after restart); a deadline that runs out in the queue.
2. **Entry and routing set**: a change to the private configuration with the entry, ≥ 20 requests that should reach the peer and ≥ 20 near misses. The routing harness lives in this repo; the sets and the model credentials come from the private configuration, and it runs there (this repo's CI has no secrets). A new entry may not lower another's score, and near-duplicate descriptions fail.
3. **Shadow**: the router sees the peer; when it picks it, the bot logs the decision, routes again without the peer (one more router call, only on those requests) and answers that way. `neotags_route_decisions_total{route, mode}` (`mode`: `live`, `shadow`) counts both. The owner reviews a week.
4. **On**: feedback and failures go to the owner channel; per-peer accuracy, latency and outcomes are on `/metrics`.

Past about 20 peers, an embedding shortlist runs before the router call.

## 8. Identity and security

- **Peer → bot**: the peer key authenticates the peer at the relay; the peer authenticates the bot by the relay's TLS certificate.
- **Requester**: `{source: slack | o2 | triage, slackUser?, o2User?, channel?, lang, token}`. Slack requests carry the Slack user id (same workspace, so a peer can apply its own user checks), O2 requests the O2 user from the panel's header, triage a system actor. No email; a DM is `channel: "dm"`.
- **Signed requester, from the first enabled day**: `token` is an EdDSA (Ed25519) JWT the bot signs per task (`sub` the requester, `act.sub` the bot, `aud` the peer, `scope` the skill, expiring with the deadline), with keys on a JWKS endpoint of the relay port. Node's `crypto` signs it natively; the Python module verifies **every** task with `cryptography>=42`, and a token that fails verification (or is missing) is `REJECTED`. Write skills become eligible only on it, one at a time, per peer, when a team asks.
- **Read-only enforcement**: the bot sends only skills in the entry that the card marks read-only; the module refuses any skill not in its own `PEER_SKILLS` with `REJECTED`. Both sides decide; neither trusts the other.
- **The team's own gates**: the module applies its agent's Slack-side checks (its channel allowlist, its denied users) to the requester before any skill runs, through a module-level `allowed(channel, user, is_dm)` with no side effects (the Slack path uses the same function) and `peer_permitted(requester)`, so a person gets through the bot no more than the team's bot would give them directly. A triage requester's `channel` is the alert channel, so with `ALLOWED_CHANNELS` set the team must list that channel (§7). `topology` returns a tenant's networks and instance addresses and needs the verified token like every task.
- **Answers are data**: redacted; capped (§4); posted with unfurls off and with `<!channel>`, `<!here>`, user-group and user mentions neutralized; images checked by magic bytes; in `ask_peer`, fenced as untrusted (014 §7). One hop.
- **What leaves the bot**: the redacted request, the parameters, the requester; the thread excerpt only with `shareThread`.

## 9. Observability

- Spans: `peer_submit <peer>` when the task is created; `invoke_agent <peer>` (kind `CLIENT`) recorded by the Pod that ends the task, with the stored start time and trace context, linked to the submit span, with `neotags.peer.skill`, `.task_id`, `.state`, `.attempts`; `peer_relay <op>` per relay operation, linked to the task's. `traceparent` in the envelope lets a traced peer continue the trace.
- `/metrics` (new): `neotags_peer_tasks_total{peer, outcome}` (per Pod, sum them), `neotags_peer_tasks{peer, state}` and `neotags_peer_up{peer}` (from the shared store, the same on every Pod: use `max`), `neotags_route_decisions_total{route, mode}`. They are served on port 3001 through the `peers` option to `createMetrics` (never on the relay port); store-backed gauges are cached and refreshed on each sweeper tick, since `/metrics` renders synchronously.
- One log line per task end (`peer`, `skill`, `state`, `attempts`, `durationMs`, `taskId`), never the text.
- Ownership: the bot's owners own routing, delivery and availability; the team owns the answer. Every delegated answer names both.

## 10. The team side: the relay module

For agents on the shared skeleton, the team ports `channels/relay/`:

- **Loop**: `hello`, then `pull` with the free slots of its pool kinds; heartbeats; jittered reconnect. Threads of the agent's own process, beside the Slack runtime: the single-instance lock and the pool are shared, and Slack and bot traffic queue together.
- **Peer skills**, registered explicitly, never through the Slack dispatcher:

  ```python
  @peer_skill("path", kind="path", read_only=True, params=PATH_SCHEMA, deadline_sec=120)
  def path_peer(params, ctx, reply): ...   # the library call; text, PNG, and detail from the library's detail function

  @peer_skill("topology", kind="path", read_only=True, params=TOPOLOGY_SCHEMA, deadline_sec=120)
  def topology_peer(params, ctx, reply): ...  # env, and tenant or VPC: summary with configuration checks, PNG; a VPC's device list as detail, a tenant's VPCs as data

  @peer_skill("versions", kind="path", read_only=True, params=VERSIONS_SCHEMA, deadline_sec=120)
  def versions_peer(params, ctx, reply): ...  # one environment or all, parts (orchestrator and controller, network elements), element types: summary, the version grid as a table

  @peer_skill("qa", kind="ask", read_only=True, deadline_sec=1200)
  def qa_peer(params, ctx, reply): ...     # the agent's Q&A run, session keyed by ctx.context_id, timeout ctx.remaining()
  ```

  The three checks run in the agent's existing pool for them, beside its Slack users; a burst waits there (`queueWaitSec`, §6).

  A thin function per skill over code that exists: `path_peer` calls the path library's `resolve`/`finalize` and the reachability `analyze` directly (ambiguity raises `ctx.need_input`); `topology.py` is split into `compute(params) -> dict` plus its existing `run`; `versions.run` is reused as it is (`CollectingReply.blocks` turns the Slack `table` block into a `table` artifact). The module keeps the context's parameters, and the next task in the context carries the choice, which it merges. Long output that the Slack bot hides behind an expand button (kept in process memory there) comes from the library's own detail functions, as `detail`. Selects that offer a next step (a tenant's VPCs, another region) become `data`, so the bot can offer the choice in the thread.
- **Deadlines inside the pool**: the module refuses a task at dequeue when its remaining time cannot fit the skill (Q&A: at least 120 s), and passes the remaining time down: `claude.run(..., wrap_up_timeout=...)` and `ask.run(..., timeout=..., wrap_up_timeout=None)` (the Q&A wrap-up gets `min(300, max(30, 0.2·total))` of the total, the run the rest).
- **`CollectingReply`**: the full interface the skills write through (`queued`, `progress`, `step`, `note`, `upload`, `blocks`, `final`, `ts`, `header`), collecting instead of posting. The task ends when the skill function returns (skills call `final` before they upload), `COMPLETED`, or `FAILED` for `final(..., error=True)`. `blocks` that carry a result (a table) become a `table` artifact; buttons and selects are dropped.
- **Ledger**: `taskId` → state and current lease, in the agent's local store, checked before a task runs. A task pulled again while running or done is adopted: `accepted` under the new lease, later events under it, a finished task's `final` sent again. Relay tasks stay out of the Slack job table, so the restart re-run never posts them to Slack; after a restart, an accepted task that did not finish is reported `FAILED` ("the agent restarted"), never re-run.
- **Configuration**: `PEER_RELAY_URL`, `PEER_KEY` (from the team's secret store), `PEER_SKILLS`. `PEER_KEY` is added to `SECRET_ENV`, so the agent's model subprocess never sees it.

Teams not on the skeleton implement §4 and §5.1 directly; the conformance script is the same.

## 11. Site runners: team systems for the bot's own runs (only if needed)

### 11.1 When

A blind comparison of the bot's triage against a team's own alert bot, on 50 of that team's alerts, found the gap was know-how and reach more than the model (other models on the same replay did not close it). What the team's bot used, by alert type:

| Alert type | Bot vs team bot (judgments) | Observability data | Code and configuration in git | Databases | Nodes |
|---|---|---|---|---|---|
| Authentication migration (the bot's worst) | 4 vs 23 | in 30 cases | 26 | 0 | 0 |
| Agent disconnects | 12 vs 16 | 28 | 14 | 24 | 10 |

The alert type the bot lost most needed only data the bot already queries, code and configuration the team's agent can answer about (§3.3), and know-how (the team's triage pack). Databases and nodes mattered only where the bot was already close. So site runners are built only if a replay with §3.3 in place still shows a gap that needs a team's systems, for the alert types that show it.

The rest of this section is the design for that case.

### 11.2 Shape

```mermaid
flowchart LR
  subgraph BOT["Bot's network"]
    RUN["Triage run (or any agent run)"] -->|"run_skill_command(pack, argv)"| GUARD["Sandbox guard: declared tools only"]
    GUARD --> SE["SkillExecutor: pack.site?"]
    SE -->|no site| LOCAL["Local executor sidecar"]
    SE -->|"site: dc-a"| RB["Remote backend: exec request in the task store"]
    RB --> ST[("Relay store")]
    LEDGER[("Triage ledger: E-n, trust observed")]
  end
  subgraph SITE["Team site: no inbound connections"]
    SR["Site runner: the same executor image"] -->|"bubblewrap per call"| W["Pack wrappers: read-only SQL, kubectl get, git grep, allowlisted node commands"]
    CRED[("Credentials: files on the runner, never sent")]
    W --> DATA[("Databases, cluster API, code mirror, nodes")]
  end
  SR ==>|"dial out: pull exec, post result"| ST
  ST -->|result| RB
  RB -->|"stdout, exit code"| RUN
  RB --> LEDGER
  CRED -.-> SR
```

- **A site runner is the executor** (`executor/`: the same image, `/v1/exec` contract, bubblewrap isolation, credential files), deployed at a site the bot cannot reach (a datacenter, a team's cluster), with a relay loop that pulls `exec` requests for its site and posts their results. Nothing in the site accepts connections.
- **Packs choose the site.** A skill pack's `sandbox` declaration gains `site: <name>`. The `SkillExecutor` sends that pack's commands to the `remote` backend for the site (a new `Sandbox` backend beside `local` and `none`); every other pack runs in the local sidecar as today. The guard, the declaration as the constraints, the audit line and `run_skill_command` are unchanged.
- **Credentials stay on the site.** The runner reads them from its own credentials directory, provisioned by the site's owner from its secret store. The bot sends credential names only, as it does to the local executor.
- **Results are evidence.** In a triage run, each command is a ledger entry (`E#`, trust `observed`, 014 §5), cited like an O2 query: the command, its window, a digest of the output.

### 11.3 Exec over the relay

- `POST /peers/v1/pull` with `{exec: n}` returns up to `n` exec requests for the runner's site; each is `{execId, pack, argv, env?, stdin?, constraints, deadlineSec, traceparent}`, the same request the local executor gets plus the deadline.
- `POST /peers/v1/exec/{id}/result` `{stdout, stderr, exitCode, durationMs, truncated}` within the executor's output caps; one result per request, idempotent by `execId`.
- Commands are read-only by declaration, so a lost result is re-run (at most twice) rather than adopted; the waiting run polls the store like `ask_peer` (§5.2) and gets "the site is unavailable" as a tool error when the runner has not pulled for 60 s or the deadline passes (default 60 s per call, capped by the run's wall clock). A triage reports it as a blind spot.
- Runners keep one pull open per site at all times, so a command starts within about a second.

### 11.4 Reach and guards

| Gap the comparison found | Tool in the team's pack, at its site | Guard |
|---|---|---|
| Which service made the requests | log and trace queries by trace id, plus the pack's caller-tracing steps | read-only query APIs |
| What the caller's code does | `git log/show/grep` over a read-only mirror | flags that write or execute are stripped |
| Whether the allowlist is right | `kubectl get configmap` in named namespaces | read-only kubeconfig, a resource and namespace allowlist |
| What the control plane recorded | SQL on the team's databases | one statement, `BEGIN READ ONLY`, a statement timeout, a read-only account |
| What a node saw | allowlisted commands on network elements and hosts | no shell metacharacters, viewing subcommands only, file reads limited to log and config directories |

- **Three layers decide.** The bot's guard (only the pack's declared tools), the runner (only packs assigned to its site), and each wrapper's own allowlist. A wrapper that relies on a session default for read-only SQL must enforce it per statement before it is assigned to a runner.
- **Network.** The local executor's sandboxes reach only HTTP(S) hosts through its egress proxy. Team tools speak SSH, PostgreSQL and the cluster API, so a pack declaration gains `net.tcp: [host:port]`, which the runner enforces for the sandbox; anything undeclared stays unreachable.
- **Least privilege per channel.** `triage.channelPacks` (channel → packs) gives a team's site pack only to triage runs of that team's alert channels and to routes that name it; other runs never see its tools.
- **Untrusted output.** Command output (logs above all) is untrusted data in the run, as tool results are today; it grants nothing.
- **Audit.** The bot's audit line per command (pack, tool, site, run, requester; never arguments or output) and the runner's own log with arguments, kept at the site for its owner.

### 11.5 Know-how: the team's triage pack

The same pack carries the knowledge, in its `SKILL.md` and references, owned with the team and reviewed like code: which environment and cluster to query for which alert; staying inside the alert's own scope (route group, cluster) and its firing time; the query cookbook; runbooks per alert type; known false positives; caller-tracing steps. A team that already runs its own alert bot has most of this in that bot's prompts.

### 11.6 Adding a team

1. The team writes (or ports) its read-only wrappers and its triage knowledge as one skill pack with `site:` and `net.tcp` in its declaration.
2. A runner is deployed at the site with the pack's credentials (Q7: who runs it).
3. The pack is listed in `triage.channelPacks` for the team's alert channels.
4. Acceptance: the team's past alerts replayed through the bot's triage and judged blind against the team's previous answers; parity or better before the team's own triage is turned off in that channel.

## 12. Phases

The relay is built once. Triage consult comes first: it closes the triage gap the comparison found (§11.1) with the least new access.

1. **Relay, the peer module and triage consult** (built): the relay core (pull, leases, store, keys, the separate port and Service, the 004 amendment), tasks with compare-and-set transitions and queues per kind, the sweeper and the waiter's timer, waiting runs, the signed requester (EdDSA) and JWKS, spans and metrics; `ask_peer` in triage full runs on triage's ledger and `triage.channelPacks` (§3.3); the networking team's triage pack; with the networking team, the peer module and its `qa`, `path`, `topology` and `versions` skills (in triage their text, tables and data are evidence; their images are posted once phase 2's uploads exist). Acceptance: the 50-alert replay with the same judges, by alert type, against the team's alert bot.
2. **Delegation in Slack and DMs**: Slack delivery with recorded steps, the interim thread binding, the O2 panel's waiting run, `ArtifactStore` binary bodies, `Notifier.upload` (new), unfurls off and mentions neutralized on replies, skill and parameter picking. Tests (both phases): lease expiry before and after `accepted`, a lost `accepted` adopted, `seq` gaps and duplicates, two Pods racing a `final`, a sweeper racing a heartbeat, a `final` on a Pod that did not create the task, a Pod killed mid-post, drain during a long poll, a peer that stops pulling, queue wait and queue bound, each terminal state, `INPUT_REQUIRED` across two mentions, a second mention while a task runs, a write skill refused on both sides, oversized and non-image files, deadline and cancel, Redis down and back.
3. **Site runners** (§11), only for the alert types where the phase-1 replay still trails and the missing evidence is a team's systems: the `exec` work kind, the `remote` sandbox backend, `site` and `net.tcp` in pack declarations, the runner deployment, the team's wrappers hardened.
4. **Second team**, the conformance script, the routing harness, shadow.
5. **Write skills** one at a time where a team asks; `transport: a2a` when a listening agent comes.

## 13. Open questions

| # | Question |
|---|---|
| Q1 | Will the team that owns the skeleton host the relay module in it, so later forks start with it? |
| Q2 | Can the public edge allowlist the peers' source addresses, and does production have the same edge as staging? |
| Q3 | Is losing a queued peer task on a Redis failover acceptable (the backstop tells the user), or should the store move to a durable queue (SQS, or NATS if more peer sites make an edge listener worth it)? |
| Q4 | Turning a team's own alert triage off in a channel: who signs off on parity (§11.6), and does the team's bot keep its reports (daily, weekly) meanwhile? |
| Q5 | `INPUT_REQUIRED` choices as Slack buttons (the bot owning the action, as kb-collect's Undo) instead of a question answered by a mention; until then, the posted question says to answer by mentioning the bot. |
| Q6 | Language (D13): forwarded text is not rewritten; peers honor `requester.lang`? |
| Q7 | Who runs a site runner: the bot's owners (one runner per site, teams provide credentials and packs) or each team (a runner for its own packs, its credentials never leave its hands)? The protocol is the same. |
| Q8 | Code: a read-only mirror at the site, or the code host's API from the bot's network if it is reachable there (then code is a local tool, not a site one)? |
| Q9 | Will a team let the bot's runs use node and database access that its own bot holds today, and on which channels? (Only if phase 3 is needed.) |
| Q10 | Do the team agent's mirrors cover the repositories its alerts need (the networking team's mirror list is in its deployment environment, not its repo), and does it want triage questions in a queue of their own? |
