# Moose — Design 014: Connected Moose

Status: **Draft**; 015's phase 1 (relay, triage consult) is built · Date: 2026-12-14 · Builds on: 004 (shared state), 006 (alert triage), 015-peer-agents (the peer wire contract and relay) · Amended by: [019](019-state-store-and-coding-runners.md) (§4 storage, §15; an exception to §6 and §10's read-only rule, for coding jobs only), [033](033-session-log.md) (proposed: §4's shape, where §5's entries are, §12 P1, §13 Q1)

Moose should answer with **everything it can reach** and should **work with other teams' agents**, so that an alert triage, a question in a thread or a routine report is as complete as the people and systems behind it can make it. Today a request goes to one route, and each route has its own memory and tools: a triage cannot read the KB, a KB answer cannot reach a triage, and no route can ask another team's agent. This design changes the structure so that those things follow from it, and so that the next source, agent, entry or capability is an addition, not a rework.

## 1. Scenarios it must handle

| # | Scenario | What it needs |
|---|---|---|
| S1 | A person asks in Slack whether `10.0.1.5` can reach `10.0.2.9` on 443. The networking team's agent knows. | Route to a peer, post its answer with attribution, keep the conversation with that peer in the thread ("and port 80?"). |
| S2 | An alert fires. Triage should use the logs and metrics, the runbook and past incidents in the KB, recent Slack discussion, and ask the networking team's agent when the cause looks like a network path. | One run that can read every allowed source and consult a peer, with one place where what was learned is kept and cited. |
| S3 | The same alert is posted in two channels and opened in the O2 panel. | One investigation, shared by all of them. |
| S4 | On call asks in the alert thread: "why do you think it is a false positive?" | The answer rests on the triage's evidence, not a fresh start. |
| S5 | A question needs the KB and live data: "has this happened before, and what is it doing now?" | A run with several sources, not a route that owns one. |
| S6 | A peer is unavailable, slow, or wrong. | Triage still answers, says what it could not see, and does not present a peer's claim as established. |
| S7 | Another team registers their agent. | A config entry and a test set, no change to Moose's code. |
| S8 | Later: GitHub/GitLab events, other agents calling Moose, actions with approval, long-term incident memory. | Room in the structure, no rebuild. |
| S9 | A code review agent (its own team's, its own entry) reviews a PR/MR and should know the service's owner, runbook, past incidents and discussions; Moose's triage should use it to judge recent changes. | Moose both consumes it as a peer and offers it read-only context (§15). *(019: the review agent is Moose's own.)* |

## 2. Principles

1. **State follows the problem, not the route.** An investigation or conversation is one durable object. Slack threads, the alert, the O2 panel and routine periods are keys that point at it.
2. **Every source is a tool.** Observability, KB, Slack, Jira/Confluence and other agents are reached through one tool plane, allowlisted per capability. Adding a source is adding a provider.
3. **Evidence is typed and kept.** Everything a run learns is an entry with a source, a trust class and a stable id. Answers cite entries; code checks the citations.
4. **Text from outside the code is data.** Slack and peer-agent text never becomes an instruction and never alone decides an outcome. Code, not a prompt, enforces it.
5. **Code decides what code can decide.** Routing rules, identity, locks, budgets, confidence caps and the outcome label are code. The model composes and reasons inside them.
6. **Additive.** Each phase ships alone and keeps today's behavior until the change it names.

## 3. Architecture

```mermaid
flowchart TB
  subgraph EN["Entries"]
    direction LR
    S["Slack: mention, DM, alert post, buttons"]
    O["O2 panel (SSE)"]
    I["internal API, CronJob"]
    F["later: GitHub, GitLab, A2A in"]
  end
  EN --> PR["Principal: a user, or a system actor"]
  PR --> DI["Dispatcher<br/>1 command or button<br/>2 thread bound to a work object<br/>3 fixed trigger or event<br/>4 LLM router, unbound free text only"]
  DI --> CAP["Capabilities<br/>ask · triage · code skills · peer delegate · agent routes"]
  CAP --> WO[("Work object<br/>keys · runs · ledger · findings · peer sessions")]
  WO --> RUN["Run: RunManager + PiAgentRunner<br/>modes: first_look · full · ask · job"]
  RUN --> TP["Tool plane (allowlist per capability)"]
  TP --> SRC["Sources<br/>O2 MCP · KB · Slack · Jira/Confluence · catalog"]
  TP --> PEER["Peers: Delegator, relay (A2A payloads)"]
  RUN --> LED["Ledger entries E-n"]
  LED --> WO
  RUN --> VER["Verifier (code)"]
  VER --> DEL["Delivery: send returns a receipt"]
  DEL -. "receipt binds the thread" .-> WO
```

| Block | Does | Code today |
|---|---|---|
| **Principal** | The identity of a request, made by code at each entry: a user (`id`, email, source, language) or a system actor (`alert`, `routine`). It is the audit, rate-limit and peer-requester identity. It is never a data-access credential: data is still read with the agent's read-only identity or the credential O2 issues for the user (`RunInput.mcp.asUser`). | `task.actor`, `RunInput.user` / `userLabel` |
| **Dispatcher** | Code rules first: a command or button, then a thread bound to a work object (goes to that work object's capability), then fixed triggers and event types. The router LLM only sees unbound free text. | `src/router/` (`boundTriage` generalized) |
| **Capability** | What handles a request: `ask` (an agent run over the tool plane), `triage`, code skills (kb-collect, kb-files, kb-ask), `peer delegate`, configured agent routes. Each declares its tool groups, the modes it runs and whether the router may pick it. | `Route` |
| **Work object** | The durable investigation or conversation (§4). | `TriageState`, `TriageMemory`, run record, session strings |
| **Run** | One agent execution on a work object, with a mode, a principal and a trace. | `RunManager`, `PiAgentRunner` (kept) |
| **Tool plane** | The catalog of tools a run may call, from providers (§6). One allowlist per capability; deferred loading when a capability lists many tools. | `src/mcp/`, `mcp.only`, `RunInput.tools` |
| **Ledger** | Typed evidence on the work object (§5). | `src/triage/ledger.ts` |
| **Verifier** | Deterministic checks on a run's output before delivery (§8). | new |
| **Delivery** | Posting the result and recording the receipt (`ts`, permalink); the receipt binds the thread to the work object. | `Notifier`, `TriageSlack`, Outbox |

## 4. Work object

> **Amended by [019](019-state-store-and-coding-runners.md):** the storage bullet below is replaced. The work object is 019's session; its keys and binding rules stay.
>
> **Amended by [033](033-session-log.md) (proposed):** the interface below is replaced. A session has no `kind` and stores no state: runs are rows, and the ledger and the findings are entries of the session's log.

```ts
interface WorkObject {
  id: string;                          // wo_<ulid>
  kind: "investigation" | "conversation" | "routine";
  keys: string[];                      // every key bound to it
  runs: { id: string; mode: Mode; principal: string; traceId: string; outcome: string }[];
  ledger: EvidenceRef[];               // §5
  findings?: { version: number; output: unknown; supersedes?: number };
  peers: Record<string, { contextId: string; taskId?: string; state: string; expiresAt: number }>;
  links: { kind: "parent" | "handoff" | "promoted_from" | "suspected_cause" | "caused_by"; to: string }[];
}
```

One function derives a key from an entry; the key is the only coupling between an entry and a work object.

| Source | Key |
|---|---|
| Slack thread | `slack:{team}:{channel}:{thread_ts or ts}` |
| Alert firing | `alert:{org}:{firing key}` (today's `firingKey`) |
| O2 panel | `o2:{org}:{user}:{panel session}` |
| Routine period | `routine:{name}:{period}` |
| Later entries | one more line here |

- **Binding:** the first key creates the work object; a later key joins it (an alert's second channel, a panel opened on it). A reply Moose posts binds its thread (the receipt), so a mention in that thread goes straight back to the work object. A routine report that mentions it only adds a link.
- **Storage** follows 004: hot state (key to id, bindings, lock) in Redis with the Pod's own state as fallback; the record (ledger entries, findings versions, run records) in S3 with the conditional writes `ArtifactStore` already has. No new datastore. *(Replaced by 019: PostgreSQL holds the work object.)*
- **Triage moves onto it:** `join` becomes bind, `threads` the bindings, `snapshot` the latest findings, `remember` / `memory` the ledger and findings, `claim` / `reported` the run state. Burst grouping and exact marks stay triage's own.
- **Peer sessions** live on the work object (`peers[name]`): the A2A `contextId` is the peer's key, kept separate from Moose's own ids and trace id.

## 5. Evidence ledger

> **019:** kept; the entries are also indexed in PostgreSQL. **033 (proposed):** they are the tool results in the session's log, which has the output as the model saw it; `ref` is for what is too large for a row.

One list per work object; entries are written by code, never by the model.

| Field | Meaning |
|---|---|
| `id` | `E<n>`, allocated before the result is shown to the model so it can cite it; never reused; a later run numbers after the last id |
| `source` | `o2`, `kb`, `slack`, `jira`, `confluence`, `peer:<name>`, `mcp:<server>`, ... |
| `trust` | `observed` (a tool measured the system), `curated` (KB, docs), `chat` (Slack), `agent` (a peer's claim) |
| `tool`, `args`, `window` | what ran and over which time range |
| `digest` | code-made summary (counts, min/max/last, first rows; at most 2 KB) |
| `ref` | S3 key of the full output |
| `untrusted` | raw Slack- or peer-derived text, kept apart and fenced when a model sees it |
| `visibility` | who may see it again: the audience of the place it came from (a private channel, a restricted KB space, a public repo); copied from the source, narrowed by code, never widened. Gates what leaves Moose (§15.3) |
| `superseded_by` | a later entry that replaces it |

`trust` is the field the verifier and the renderer read. It also answers "can we believe this": an `observed` entry can carry a conclusion, a `chat` or `agent` entry can only support one.

## 6. Tool plane

A **provider** gives a run tools. The plane is the only way a run reaches anything.

```ts
interface ToolProvider {
  name: string;                                   // "o2", "kb", "slack", "peer", ...
  trust: "observed" | "curated" | "chat" | "agent";
  tools(ctx: RunContext): AgentTool[];            // may depend on the Principal and the work object
  effect: "read" | "write";                       // only "read" is enabled in this design
}
```

| Provider | Tools | Notes |
|---|---|---|
| MCP servers (O2, Atlassian, others) | as today, behind the tool guard | `mcp.only` becomes the capability's allowlist |
| KB | `kb_search` over the Onyx client the code skills use | `kb-ask` stays as the cheap, deterministic, cited answer |
| Slack | thread read, and search where the Slack API allows, respecting the asker's access | |
| Team sites (only if needed) | `run_skill_command` on a team pack whose commands run on a site runner (015 §11): read-only SQL, cluster reads, node commands where the team's systems are | `trust: observed`; per channel through `triage.channelPacks`; built only where consulting the team's agent leaves a gap |
| Peers | `ask_peer { peer, skill, question, params? }` (§7; 015 §4) | the only provider with `trust: agent` |
| Catalog (when it exists) | `search`, `get`: owner, on-call, runbook, dependencies, last deploy | an MCP server owned elsewhere |

Rules: a capability lists provider groups, not tools; the guard, argument allowlists, query limits and output redaction apply to every provider as they do to MCP now; a capability that lists many tools gets deferred loading so the prompt stays small; a `write` provider is not enabled in this design and needs the approval step in §10 first (one exception, decided in 019: for a coding job, code pushes its own branch and opens a PR, which a person reviews; in a public repo a person approves the diff before the push).

## 7. Peers

A peer is another team's agent, reached through one client (`src/peers/`, the Delegator) and one registry. The wire contract is 015-peer-agents §4 and §5 (A2A-shaped objects over a relay that peers dial out to, a key per peer, a signed requester in the envelope, `COMPLETED` / `FAILED` / `REJECTED` / `INPUT_REQUIRED`, files, `traceparent`).

| Use | When | Path | Result |
|---|---|---|---|
| **Delegate** (S1) | the request is entirely the peer's business | a `peer:<name>` capability; one tool-less call picks the peer's skill and parameters (015 §3.2), no Moose model writes the answer; the peer's markdown and files are posted as the peer wrote them with an attribution line | recorded on the work object as an `agent` entry; a follow-up in the thread resumes the peer's `contextId` |
| **Consult** (S2) | a run needs the peer's knowledge as one input | `ask_peer` inside a run | the peer's structured fields enter the ledger as `agent` entries; the run composes and cites; the peer's prose is never copied into the thread |

Registry (`peers.yaml`, reviewed): the shape is 015 §6; `description` and `notFor` are the text the router reads, written by people, never taken from the card; `mode` is `delegate`, `consult` or both.

Trust rules, all in code:

1. A peer's text is data: fenced, redacted, capped (128 KiB), never promoted to instructions.
2. One hop: a peer gets no Moose tools and no other peers; the request carries a hop count so a later multi-hop design can be added without changing the contract.
3. At most 4 peer calls per request, at most 2 of them Q&A runs (a team's self-service checks take seconds and no model); a cost cap per session; a loop guard on `(peer, normalized question)`.
4. A peer's claim can support a conclusion but never be its only basis (§8).
5. Link unfurls are off on every post that carries peer- or Slack-derived URLs.
6. Admission of a peer is a reviewed change with a routing test set and a shadow period; the weakest peer sets the injection resistance of the whole pool.

## 8. Verification and outcomes

The verifier runs on a run's output before delivery:

- every `[E<n>]` resolves to an entry on the work object;
- confidence is computed, not written by the model: `high` needs two distinct `observed` sources that agree; entries of `chat` or `agent` trust alone cap it at `low`;
- a peer-only basis cannot produce a top outcome;
- the output names what it could not see.

Triage's outcome set widens from `real | false_positive | duplicate | unconfirmed` to add `inconclusive` and `partial`, and the output gains `blind_spots[]` (a source that failed or was not allowed is a different statement from "found nothing"). The renderer draws the reply from entries by code, as it does today.

## 9. How the scenarios run

| # | Path |
|---|---|
| S1 | Mention, bound-thread rule no, trigger or router picks `peer:net`; Delegator calls the peer; posts its answer with attribution; the receipt binds the thread; "and port 80?" is bound, so it resumes the peer session, not the router. |
| S2 | Alert event, work object created by the alert key, `first_look` then `full` (system principal) with providers `[o2, kb, slack, peer]`; a network-shaped hypothesis calls `ask_peer`; entries go to the ledger; the verifier caps and checks; the reply goes to every bound thread. |
| S3 | Second channel's post and the panel session join the same alert's work object by key; one ledger, one set of findings, replies updated in each thread. |
| S4 | The thread is bound, so an `ask` run on the work object starts with its ledger and findings; its new queries append entries after the last id and the answer cites old and new alike. |
| S5 | Unbound free text that needs several sources goes to `ask`, an agent run with `[kb, o2, slack]`; a question the KB alone answers can stay with `kb-ask`. |
| S6 | A peer call that fails or times out is a `blind_spot`, not a missing line; triage still reports from what it observed, at the confidence the verifier allows. |
| S7 | A `peers.yaml` entry, a routing test set, `state: shadow`, then `on`. |
| S8 | See §10. |

## 10. Room to grow

| Later need | The seam that already exists | Added then |
|---|---|---|
| New entry (GitHub, GitLab, A2A in, other chat) | a key derivation and a Principal producer | the entry and its capabilities |
| New source | a `ToolProvider` | the provider and its entry on a capability's allowlist |
| New kind of peer (MCP-only, Slack-bot-only) | `transport` in the registry | an adapter behind the Delegator |
| Other agents calling Moose | the work object and run API are what 003's internal API already exposes; Principal covers a calling agent | first a read-only context server (§15), later an A2A server over runs *(019: no context server for code review.)* |
| Actions and remediation | `effect: write` on providers | an approval step: a Principal with the right to approve, a recorded decision on the work object, per-tool risk class; none enabled before it |
| Multi-hop agents | a hop count in the request and the one-hop rule as a configured limit | trust propagation rules per hop |
| Long-term memory | work-object records are structured and searchable by alert and service | an index over past records as a `curated` provider; poisoning rules (only code writes, entries carry provenance) |
| Parallel hypothesis investigators | a run may start bounded children that share its budget and write entries only | the children and a hypothesis planner |
| More peers | registry plus routing sets | embedding shortlist past about 20 peers; registry in a config repo with live reload |
| Human steering ("add context: it was the 14:02 deploy") | `mode: steer` on a work object | revision of findings as a new version |

## 11. Evaluation

Built first, because every later step is judged by it.

- **Replay**: frozen cases with the answer stripped from the inputs (a fix PR, a post-mortem or a responder's message would give it away), graded by distance from the known cause rather than pass/fail. Committed fixtures are synthetic, because this repo is public; a corpus built from real runs stays outside it.
- **Routing sets** for every route and peer: at least 20 requests that should reach it and 20 near misses; a new entry may not lower another's score.
- **Paired runs** with and without a new source or peer on the same cases, with a negative control where the answer lies outside it.
- **Shadow** for a new peer: decisions logged and reviewed by its owner; promotion is judged against a baseline, not by the absence of errors.
- **Spans**: the work-object id is `gen_ai.conversation.id` on every span of every run; one `invoke_agent <peer>` client span per peer call with `traceparent` propagated.

Measures: routing precision per route and peer, distance-from-cause distribution, share of cited claims that resolve to entries, peer failure rate, blind-spot rate, tokens and cost and latency to first useful reply per investigation.

## 12. Phases

Each phase ships alone; behavior is unchanged until the change it names.

| Phase | Scope | Pick up when / exit |
|---|---|---|
| **P0 Foundations** | Replay harness and routing-set format (synthetic fixtures). `Principal` produced at every entry. Ledger entries widened with `source`, `trust`, `digest`; triage is the only writer. `gen_ai.conversation.id` carries a stable investigation id. | Now. Exit: the harness grades existing triage; every entry makes a Principal; triage output unchanged. |
| **P1 Work object** | `src/work/` grown from `TriageState`; keys and bindings; `Notifier.send()` receipts; triage, its follow-up and the panel run as modes on the work object. | After P0. Exit: an alert in two channels and the panel share one ledger; a follow-up cites the first run's `E#`; no regression on the harness. *(019: the work object is stored in PostgreSQL. 033: in `src/sessions/`, in the steps of its §10.)* |
| **P2 Tool plane** | Providers for KB and Slack; per-capability allowlists in place of `mcp.only [server]`; `ask` capability; verifier; `inconclusive` and `partial` outcomes with blind spots. Code skills stay. | After P1. Exit: a synthetic incident cites KB, O2 and Slack in one `E#` namespace; a failed source appears as a blind spot. |
| **P3 Peers** | Delegator, `peers.yaml`, delegate capability, `ask_peer`, signed requester, budgets, unfurls off; the networking team's agent in shadow, then on. Tests against a fake relay peer (015 §12). | The **delegate** half can start beside P0 and P1 for the networking team; **consult** from triage runs on triage's own ledger (015 §3.3) and starts with it; consult from other runs needs P1. Exit: owner reviews a week of shadow decisions; peer routing beats the baseline; no peer answer posted without provenance. |
| **P4 Grow** | Children investigators, catalog provider, `steer`, shortlist, registry in a config repo, A2A server. | When the earlier phases show the need. |

## 13. Risks and open questions

| Risk | Handling |
|---|---|
| Two stores (old triage state and the work object) living side by side | P1 moves triage onto the work object and removes the old paths |
| Routing quality drops as routes and peers multiply | binding and fixed triggers before the LLM; routing sets from P0; shortlist later |
| One run mixes KB text, logs, chat and peer answers | trust classes, fencing, structured peer fields, one hop, no unfurls |
| Verifier that a model could talk around | deterministic code only |
| A peer promoted because nothing went wrong in shadow | gate on win/tie/loss against a baseline |
| Public repo | synthetic fixtures; no real hosts, channels or incident data |

| # | Open question |
|---|---|
| Q1 | Do `ask` runs queue behind a long `full` triage (today's lock), or run read-only beside it? Decide from P1 latency. *(033: beside it.)* |
| Q2 | Is the asserted requester enough for the first peer, or does the signed token come with P3? Proposal: any peer that can return tenant data needs the token from the first enabled day. |
| Q3 | Who approves a peer going `on`: Moose owners and the peer's team, with SRE/L1 when its answers reach alerts? |
| Q4 | Is `ask` the default for unbound questions with `kb-ask` kept for documentation questions, or the reverse? Decide from the routing set. |
| Q5 | Language of forwarded answers: peers answer in the requester's language; Moose does not translate. |

## 15. Worked extension: a code review agent

> **Replaced by [019](019-state-store-and-coding-runners.md):** code review is Moose's own capability, not another team's peer agent. §15.3's visibility rule for review comments stays.

A team runs its own agent that reviews pull and merge requests. It has its own entry (the VCS webhook), its own prompts and its own comments on the PR. It should stay that way: Moose does not take over its entry. Two directions are added, and both are additions on the structure above.

### 15.1 Two directions

| Direction | What it gives | Mechanism |
|---|---|---|
| **Moose to the review agent** (a peer) | Triage and questions can judge recent changes; people can ask "is MR 789 safe to merge?" in Slack | a `peers.yaml` entry (`code-review`, skills such as `assess_change` and `review_pr`, mode `delegate` and `consult`), plus a VCS provider for facts |
| **The review agent to Moose** (a context caller) | The review sees the service's owner, runbook, dependencies, past incidents touching these paths, relevant KB pages and recent discussion | a **read-only context server** that exposes Moose's providers and work-object history as tools |

### 15.2 Moose uses the review agent

1. **Facts and opinions stay apart.** A VCS provider (GitHub/GitLab MCP, `trust: observed`) gives what is checkable: merged changes for a service in a window, the files and size, who merged, when it deployed. The review agent gives an assessment (`trust: agent`): risk, what the change could break, whether it matches the symptom. Triage may use the facts as a basis; it uses the assessment as support.
2. **Where it enters a triage.** The "what changed" hypothesis (every full triage asks it) lists recent changes for the service from the VCS provider, then calls `ask_peer(code-review, assess_change, change)` for the few that fit the onset time. The answer is an `agent` entry; the verifier will not let it be the only basis, so the report needs the observed side: onset in O2 next to the deploy time.
3. **Delegate in Slack.** "Is MR 789 safe to merge before the freeze?" goes to `peer:code-review`, posted verbatim with attribution; the thread binds the review agent's session, so follow-ups resume it.
4. **A suspected change is linked.** When a finding names a change, the alert's work object records a `suspected_cause` link to a work object keyed `change:{host}:{repo}:{number}`, created from the VCS provider's data. This is the bridge to §15.3.

### 15.3 The review agent uses Moose

The context server is read-only and non-agentic: it returns entries, it does not start Moose runs. That keeps the loop `review agent → Moose → review agent` from existing, and costs Moose nothing but retrieval.

| Tool | Returns |
|---|---|
| `service_context { repo, paths }` | owner and on-call, runbook, dependencies, the alert selectors and O2 streams for it, from the catalog provider |
| `incident_history { repo, paths, days }` | past work objects linked to these paths or services: what failed, the cause if established, the change that caused it (`caused_by`), the verifier's confidence |
| `knowledge { query }` | KB and Confluence entries, with sources |
| `recent_discussion { service, days }` | Slack discussion and triage threads about the service the caller may see |
| `open_alerts { service }` | alerts firing now for it |

Every result is ledger-shaped entries (`source`, `trust`, `digest`, `visibility`), so the review agent can cite them and mark what is established and what is opinion.

Rules, all in code:

- **Caller identity.** A Bearer key per caller, as 003 does; the caller is a `Principal` of kind `agent:<name>` carrying the requester (the PR author or reviewer) as a claim. A caller key names the tools, sources and repos it may use.
- **Visibility is the main risk.** A review comment may be read by more people than the Slack channel an incident was discussed in. An entry is returned only if its `visibility` covers the repo's audience; private-channel text and restricted KB spaces are never returned to a caller whose repo is wider; results are redacted the same way posts are. When unsure, return a pointer ("an incident touched this file, see the owner") rather than the content.
- **Untrusted both ways.** PR text and code are untrusted input to the review agent and to anything Moose reads from it; the review agent's output is an `agent` entry; what Moose returns that came from Slack is `chat`.
- **Budgets.** Per-caller rate and size limits; each call logs the caller, the requester and, when made during a Moose consult, the originating work-object id and a hop count; an over-limit caller is refused, never queued without bound.

### 15.4 The loop that makes both sides smarter

```mermaid
sequenceDiagram
  participant V as VCS webhook
  participant R as Review agent
  participant C as Moose context server
  participant W as Work objects
  participant T as Moose triage
  V->>R: PR opened
  R->>C: service_context, incident_history, knowledge (paths of the PR)
  C->>W: read linked work objects and KB, filter by visibility
  C-->>R: entries with trust and visibility
  R->>V: review comment citing "incident wo_..: cache TTL change caused it"
  Note over R,T: later
  T->>T: alert fires, "what changed" hypothesis
  T->>V: VCS provider: recent changes for the service (observed)
  T->>R: ask_peer assess_change for the one that fits the onset time
  R-->>T: assessment (agent trust)
  T->>W: finding with suspected_cause link to change:...
  Note over W,R: the next review of those paths sees the incident
```

Reviews get history that Moose learned from alerts; triage gets a reviewer's reading of changes; each incident that names a change makes later reviews of the same paths better.

### 15.5 What it needs

- **Service map.** repo and path globs to a service, its alert selectors, O2 org and streams, owner and on-call. Nothing in Moose has this today; start as a reviewed YAML read by the catalog provider (`service_context`), replaceable by a catalog server later. Without it, `incident_history` can only match on text.
- **VCS provider.** A read-only GitHub/GitLab MCP server behind the tool guard; deploy markers where the VCS or the CI exposes them.
- **Visibility on entries** (§5) and the filter (§15.3), built with the ledger in P0/P1 so entries are never created without it.
- **No webhook entry in Moose** at first. Moose fetches change facts on demand; a Moose entry for PR events (keys `change:...`, reacting to merges, linking regressions) is a later addition of the same kind as any new entry (§10).
- **Phases.** The peer half is P3 (a registry entry and the VCS provider). The context server needs P1 (work objects) and P2 (providers and the ledger); the first tools to ship are `service_context` and `knowledge`, then `incident_history` once triage findings carry links.

If the review agent were a skill pack inside Moose instead of a separate team's agent, none of §15.1 to §15.4 would apply: it would be an agent route with the VCS and context providers on its allowlist and the same work object.

## 16. Split with 015-peer-agents

015 owns the wire contract (§4), the relay transport (§5), the registry shape (§6), the onboarding lifecycle (§7), identity and security (§8), observability (§9), the team-side module (§10), triage consult (§3.3) and site runners (§11, only if needed). This design owns how a peer is used: a capability and a tool provider, not a `kind: "peer"` route; the peer session and thread stickiness are the work object's `peers[name]` and bindings; consult from other runs depends on the work-object ledger (P1); consult from triage uses triage's own ledger and comes first (015 §12, phase 1). 015's phases sit inside P3 (§12).
