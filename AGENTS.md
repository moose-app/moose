# AGENTS.md

Guidance for AI coding agents (and humans) working in this repo.

## What this is

neotags is a self-hosted agent teammate for Slack (GitHub/GitLab later). Mention it (`@moose ...`, name is configurable) to delegate work. The first feature in progress is **knowledge collection**: summarize a Slack thread and store it in an Onyx knowledge base.

Read first: docs/design/*.md (architecture, decisions, open questions). `docs/architecture.html` is the current architecture diagram; update it (source: `docs/architecture.json`) when components or flows change. It is rendered by [archify](https://github.com/tt-a1i/archify) 3.2.0 (commit `a4065941f1` reproduces the committed HTML byte for byte): `node <archify>/archify/bin/archify.mjs finalize architecture architecture.json architecture.html --quality showcase --json`, run in a scratch directory on a copy whose `meta.output` is `architecture.html`, then copy the HTML back. Every gate must pass. `docs/how-it-works.html` is a hand-written explainer (flows, terms, how each part works, configuring the built-in flows, adding a skill pack); when a change makes it wrong, fix it in the same change, using the Vocabulary terms. Treat recorded "Decisions" as settled; don't re-litigate them. docs/plans/*.md are phased plans: pick a phase up when the work its "Pick up when" line names starts.

## Commands

```sh
npm ci
npm run typecheck      # tsc --noEmit
npm test               # vitest
npm run build          # tsc -> dist/ (bot), dist-runner/ (runner/)
npm run dev            # tsx watch; needs SLACK_BOT_TOKEN, SLACK_SIGNING_SECRET (see README)
helm lint deploy/helm/neotags --set image.repository=ghcr.io/neotags/neotags --set image.tag=lint
make hooks             # once per clone: enable gitleaks pre-commit
make secrets           # gitleaks scan of history
```

Before finishing a change: typecheck, test, build (and `helm lint` if `deploy/` changed) must pass. If `executor/` changed, also run `cd executor && python3 -m unittest discover -s tests -t .`; the sandbox tests need the test image (executor/README.md, "Build and test").

## Layout

```
src/index.ts            entrypoint: `migrate` (database migrations), `fire <routine>` (a routine's CronJob), `cluster-reader` (a cluster's read-only component), `catalog-check <path>` (CI of a service catalog) or the bot (src/server.ts)
src/routines/           schedule.ts: CronJob schedules, time zones, periods (cron-parser); fire.ts: the `fire` command (submit a period, poll to its outcome); period.ts: the fire endpoint's side (lease, run.json, the period in the background, status); lease.ts, records.ts (S3 records, conditional writes); delivery.ts (the Outbox contract: targets, contexts, DeliveryError); engine.ts: pipeline engine (step packs' steps in the sandbox around one classify run); triage-context.ts: the classify run's triage digest read from triage records (context: [triage]); types.ts: routine types and their startup checks (docs/design/003 §7)
src/replies/            the reply outbox (docs/design/019 §1): PostgreSQL store, delivery worker (each reply posted at most once, found by its marker after a lost outcome), Slack sender. Not src/outbox/
src/timers/             timers (019 §1): PostgreSQL store, the 5 min to 14 day rule, the worker that turns due timers into inbox events
src/outbox/             the Outbox (docs/design/003 §8): delivers one target of a period from its bundle, every step recorded in delivered.json (Slack: message then thread files; Confluence: parent check, month folder, page, attachments), owner failure notices, a `deliver <sink>` span per target
src/artifacts/          ArtifactStore (get, put/delete with If-Match / If-None-Match, list): S3 (default credential chain) and in-memory
src/config/             YAML (NEOTAGS_CONFIG) + env secrets, validated with zod; aws-secrets.ts: AWS Secrets Manager values merged under env vars at startup (src/index.ts, before loadConfig and `fire`); routines.ts: routines and outbox schema and cross-checks; catalog.ts: where the service catalog is
src/catalog/            service catalog (docs/design/022): schema.ts (its YAML format), match.ts (globs, specificity, overlap), catalog.ts (validation, conflicts, pure lookups by service, alert labels, repo path, cluster + namespace; the default owner on a miss), files.ts, store.ts (reload keeping the last good version; counts and logs gaps), metrics.ts, check.ts (`catalog-check`)
src/write-controls/     stop switch and change freezes (docs/write-controls.md): PostgreSQL records, the `stop` / `resume` command (handled by code before routing), `/api/v1/write-controls`, and the gates in front of Onyx, Jira and Confluence writes and of job claims
src/entries/            Slack Events entry (Bolt, HTTP), mention stripping, event dedupe; http.ts: the :3001 server, routed by path prefix; o2.ts: OpenObserve assistant entry (/o2_agent/, SSE, docs/design/002), o2-stream.ts: RunObserver -> panel events; gitlab.ts: merge request comments that mention the bot, read by gitlab-mention.ts in linear time (webhook on its own port, inbox handler, reconciliation of missed webhooks; the reply goes through the reply outbox, src/replies/gitlab.ts); internal.ts: internal API for routines (/internal/v1/runs, /internal/v1/routines/{name}/fire and /periods/{period}, Bearer keys per caller, docs/design/003; /internal/v1/admissions with its own key, 013); metrics.ts: GET /metrics (003 §9); peer-relay.ts: the relay port (:3002) peers dial out to (docs/design/015 §5); cluster-queue.ts: `/clusters/v1/` on the same port, for the clusters' readers (020)
src/llm/                the LLM layer: models.ts (LlmModels: the configured models on the LLM gateway, their chains and circuit breakers), client.ts (tool-less one-shot LlmClient, createLlm; FAST_CHAIN: intent routing and alert admission), json.ts, breaker.ts
src/agent/              pi Agent factory + tool guard, GenAI message helpers
src/runs/               RunManager (state machine, concurrency, per-session lock, budgets, rate limit, drain) + AgentRunner (pi-agent-core); the O2 entry submits to it; job.ts: runJob (routine runs: config checks, own concurrency slots); images.ts: attached images (type from bytes, caps, notes; docs/design/012); output.ts: submit_output (structured output, ajv)
src/router/             routing over one registry (registry.ts): routes.ts (code skills, triage and triage-followup, fixed triggers), agent.ts (config agent routes: an agent run with the route's packs and MCP servers); fixed triggers, then one tool-less LLM call that sees the thread; also dispatches button actions
src/skills/             CodeSkill interface; kb-collect/ (thread -> redact -> summarize -> Onyx upsert, Undo); kb-files/ (Slack files -> extract -> redact -> Onyx); kb-ask/ (Onyx search -> grounded, cited answer); ticket-create/ (thread -> redact -> one LLM draft -> checked against jira.* config -> Create/Cancel buttons -> Jira issue on click); service-owner/ (who owns a service, from the service catalog; no LLM)
src/integrations/       clients and helpers code calls (not agent tools): slack (thread reader, file download), gitlab (REST client), onyx (ingestion + search client), jira (open-ticket search, create issue; Cloud v3 / Data Center v2), extract (PDF/DOCX/XLSX/PPTX/text -> sections), redact (secret scrubbing)
src/skillpacks/         allowlisted Agent Skills loader + read_skill tools; step packs' pipeline specs (agent runs, routines and the sandbox guard use it)
src/telemetry/          OpenTelemetry setup (OTLP via OTEL_* env) and GenAI spans: invoke_agent per task / run -> chat per LLM request, execute_tool per tool call; content redacted
src/state/              Redis shared state across replicas (docs/design/004): client (500 ms timeouts, no offline queue), RedisDedupe, RedisSessionLock (renewal, Lua release); falls back to the Pod's own state and counts it. The peer task store under `src/peers/` and the cluster query store (`src/cluster-reader/store.ts`) are the exceptions: no memory fallback when Redis is set and failing (015 §5.4, 020 §4)
src/inbox/              the event inbox and its worker (docs/design/019 §1, docs/database.md): PostgreSQL inbox and session leases, one run per session's waiting events, retries then dead letters; the GitLab entry (`gitlab_note`) and the job queue (`job_done`, which has no handler) store to it
src/triage/             alert triage in O2 alert threads (docs/design/006): event.ts (`o2_alert` message metadata, exact identity), text.ts (other bots' O2 alert posts without it, read from their text and O2 link), service.ts (one triage per firing, its reply in every thread of the firing: first look, then the full run; an alert's burst of firings as one triage; `@bot triage` on request; follow-up questions in a triaged thread, answered with the triage's memory; run records and ratings under triage/), followup.ts (a follow-up's memory, history and notes), state.ts (TriageState, shared across Pods: a firing's threads, replies, latest state and claim, bursts, exact marks, text alerts' first posts; Redis across Pods, else the Pod), ledger.ts (numbered evidence, O2 logs links built from what ran), output.ts (submit_output schema), render.ts (Slack blocks, rating buttons), slack.ts (Web API adapter, posts paced per channel)
src/peers/             peer agents reached over the relay (docs/design/015, used by 014): store.ts (peer task store interface, state machine, in-memory store), redis-store.ts (Redis scripts, keys under the peer hash tag), sweeper.ts (expired leases, deadlines), jwt.ts (EdDSA requester signer + JWKS), metrics.ts (peer task and liveness gauges), delegator.ts (submits tasks), ask-peer.ts (the `ask_peer` tool for triage full runs: questions and checks, params validated against the card's JSON Schema, sequential calls)
src/cluster-reader/     read-only access to Kubernetes clusters (docs/design/020). schema.ts: the fixed queries and results, limits and redaction, shared by both halves. In the cluster: reader.ts (the `cluster-reader` command: polls Moose, never loads the bot's config), kube.ts (API client on Node built-ins), queries.ts (queries to API paths, picked fields only). In Moose: store.ts (queries and results: memory, Redis without fallback), tool.ts (`k8s_read` and its guard)
src/db/                PostgreSQL (docs/design/019 §1, docs/database.md): pool and transactions (index.ts, tx.ts), the startup schema check, migrations (migrate.ts, run by node-pg-migrate; files in migrations/, one per change, never edit another's)
src/store/             contracts of the process state: inbox and session lease, sessions, reply outbox (not src/outbox/), timers, workspace jobs, write controls. Every method takes the caller's Tx. No implementation here yet: each feature adds its tables and PostgreSQL one, and runs test/contracts/store.ts on it; test/doubles/store.ts has the in-memory ones. Change a contract in its own change
src/tasks/             the task center: store.ts (tasks, at most one per session; states derived from the records; audited writes), api.ts (/api/v1/, docs/api/tasks.openapi.yaml, its SSE stream), commands.ts (Slack `tasks`), schedules.ts (routines' next firing)
src/admission/         alert admission (docs/design/013): schema.ts (zod schemas of the request and response), handler.ts (`POST /internal/v1/admissions`: pool, scope, answers), fingerprint.ts, cache.ts (verdict cache: memory, Redis), resolve.ts (cache, single-flight, deadline around `decide`), decide.ts (the `decide` seam: known case, checks, model, then policy), checks/, cases.ts, history.ts (triggers queries over MCP), live.ts (the live check's and the recovered check's data queries over MCP), prompts.ts (its system prompts), route.ts (each alert's owner from the service catalog, recorded only), policy.ts (pure), state.ts (markers, windows), model.ts (the optional budgeted model call, via LlmClient), metrics.ts
src/guardrails/         channel/user allowlist policy; MCP tool guard (tools.ts: allowlists, tools_call inner names, argAllow, query limits, output redaction); sandbox guard (sandbox.ts: only a pack's declared `sandbox` tools, its declaration as the constraints); enforced in code, not prompts
src/sandbox/            Sandbox interface; backend local (executor sidecar over a unix socket, FIFO slots so calls queue instead of getting 429 busy) or none (refuse all); SkillExecutor = sandbox guard + audit; run_skill_command tool
src/mcp/                MCP clients (Streamable HTTP): allowlisted tools as pi AgentTools named <server>__<tool>, background reconnect, unavailable servers named in the system prompt; forRun: per-run clients that call as the O2 user (o2Gateway.auth user) or, with auth: requester, sign a fresh EdDSA JWT per request naming the Slack asker (requester.ts, docs/design/017)
src/identity/           one person's accounts by company email (PostgreSQL): store.ts (links, one-time codes), commands.ts (Slack `identity whoami|link|unlink`)
src/sessions/           sessions in PostgreSQL (docs/design/019 §2): pg.ts (keys, confirmed and undoable merges, content filtered by audience, 180-day retention), attach.ts (one session for an alert and its threads), visibility.ts (who may be quoted what); the GitLab entry keys a session per merge request, and no entry records content yet
src/task.ts             Task / Notifier: origin-agnostic interfaces; skills never see the transport
src/lang.ts             answer language rule (D13), shared by every entry: answerLang() for code-written text, LANGUAGE_RULE for prompts
src/version.ts          neotags' version (package.json): the agent version of an entry without skill packs
src/job-queue/          coding and review job queue (docs/design/019 §2): protocol.ts (the /runners/v1/ shapes, shared with runner/), pg-store.ts (WorkspaceJobs on PostgreSQL), queue.ts (the routes on the relay port, lost-job sweep, grace after an outage); on with jobQueue.runners, nothing enqueues yet
runner/                 coding harness runs (docs/design/021), the only TypeScript that may spawn a process and not part of the bot: run.ts (runHarness: limits, events, spans, checks), pi.ts (the Pi adapter), process.ts, patch.ts (git, never the checkout's config), queue-client.ts (claims jobs from Moose; no spawning, no bot config), and the coding host's programs: main.ts, coding-host.ts (a `code` job: mirror, checkout, report, cleanup), isolation.ts (commands as a second user), proxies.ts (egress allowlist, model proxy), with units in deploy/coding-runner/; `npm run build` emits it to dist-runner/
test/                   vitest; database.test.ts needs NEOTAGS_TEST_DATABASE_URL (a PostgreSQL superuser; skipped without)
deploy/postgres/        roles.sql: the migration and runtime accounts
deploy/helm/neotags/    Helm chart; deploy/helm/cluster-reader/: chart of a cluster's reader (its RBAC is pinned by test/cluster-reader-chart.test.ts); deploy/slack-app-manifest.yaml
executor/               executor sidecar image (Python stdlib + bubblewrap): sandboxed /v1/exec over a unix socket, own unittest suite; see executor/README.md
.github/workflows/      ci.yml, build-image.yml (GHCR, multi-arch); executor-check.yml (reusable: Trivy + sandbox tests per arch), build-executor-image.yml (GHCR neotags-executor)
```

Planned (don't pre-build): triage's incident grouping across alerts, memory and helper runs (docs/design/006 §3, §6, §4); peer agent delegation in Slack and DMs (the relay, peer task store and triage consult are built; delegation is 015 §12 phase 2); the other entries recording into sessions, and tasks in PostgreSQL (the pool, migrations, the contracts in `src/store/`, the session store and the job queue are built), and publishing a coding job's patch and the review runner (docs/design/019).

## Vocabulary

Requests are meant to go entry -> route -> code skill or agent run -> delivery; today only Slack mentions route (see Conventions). Use these words the same way in code, docs and config comments; renames toward them are phased in docs/plans/naming-and-structure.md.

| Term | Means | Not |
|---|---|---|
| **entry** | A way in: Slack (`src/entries/slack.ts`), the O2 panel (`o2.ts`), the internal API for routines (`internal.ts`), GitLab webhooks (`gitlab.ts`); later GitHub | "gateway" |
| **route** | What handles a request, chosen by the router from one registry (`src/router/`): a code skill, triage, or a config agent route | |
| **code skill** | Code drives: it fetches, makes one-shot LLM calls through `LlmClient` with no tools, and does the writes (`src/skills/`: kb-collect, kb-files, kb-ask, ticket-create, service-owner) | "skill" alone; "scripted skill" (a skill pack's `scripts/` are pack files) |
| **skill pack** | An Agent Skills bundle (`src/skillpacks/`): one an agent run may read and run commands from, or a step pack (front matter `pipeline`) whose commands only the routine pipeline engine runs | "skill" alone |
| **agent run** | The model drives: it picks tools in a loop, behind the tool and sandbox guards (`src/runs/`: `RunManager`, `PiAgentRunner`) | "agent runtime" |
| **delivery** | Posting the result: the Notifier (replies), the Outbox (routine reports), triage's replies, the O2 panel's SSE stream (`src/entries/o2-stream.ts`) | |
| **harness** | A coding agent neotags runs as a subprocess on a checkout (`runner/`, docs/design/021): Pi, behind an adapter. Its output is its claim; the patch and check results are the runner's | "agent run" (that is pi-agent-core in the bot), "runtime" |
| **LLM gateway** | The remote OpenAI-compatible endpoint only. `LlmModels` in `src/llm/models.ts` is the local model set, chains and breakers, not the gateway | |
| **peer agent** | Another team's AI agent reached over the relay (`src/peers/`, docs/design/015): a team's `qa`, `path`, `topology`, `versions` skills, consulted from triage through `ask_peer`. Not a route in phase 1 (delegation in Slack is phase 2) | "agent route", "MCP server" |
| **requester** | The Slack user an agent run acts for: identified from the Slack event's user via `users.info` (never from model text) and named per call in a signed JWT to MCP servers with `auth: requester` (`src/mcp/requester.ts`, docs/design/017) | "user" (the run's Slack actor can be a service caller), "peer" |
| **ephemeral reply** | A route reply visible only to the asker in a channel thread (`postEphemeral`); a DM replies normally (`ephemeral: true` on a route, docs/design/017) | |
| **session** | One durable investigation or conversation, the work object of docs/design/014 §4: its keys (Slack threads, alerts, merge requests), runs and evidence (docs/design/019; keys and content in `src/sessions/`; only the GitLab entry uses keys yet) | the RunManager's `sessionId` string, which will map to one of its keys |
| **task** | Something followed to completion, with a state, owner and next step; at most one per session, its state derived by code (019; `src/tasks/`) | `Task` in `src/task.ts`, which is one incoming request |
| **job** | One coding or review execution, queued in PostgreSQL and claimed by a runner outside the bot's process (019; the queue and the coding runner are built; no review runner, and nothing enqueues) | a routine's run (`runJob`, `src/runs/job.ts`, `POST /internal/v1/runs`) |

Config keys are public API and keep their names (`o2Gateway`, `llm.routerModel`, `llm.chains.gate`, `agent.entries`) even where the vocabulary differs.

## Conventions

- TypeScript, ESM (`"type": "module"`), NodeNext resolution: import local files with the `.js` extension. Node >= 24, strict mode, `noUncheckedIndexedAccess` on.
- Match the surrounding code's style and comment density; comments explain *why*, not what.
- Slack mentions and DMs flow through `Task` -> router -> route (code skill, triage, or agent run) -> delivery. The other entries don't route yet: the O2 panel and routines start agent runs directly, and alert posts go to triage, which starts its own agent runs. A new Slack capability is a route: a config agent route with skill packs, or a code skill in the registry. Only the Notifier posts to Slack/GitHub, except the reply outbox's delivery (`src/replies/`, which records a receipt) and two that need the message's `ts`: routines' Outbox (`src/outbox/`) posts their reports and owner notices itself, to record each step and upload to the thread; alert triage (`src/triage/`) posts one reply per thread of a firing and edits it as the runs finish. GitLab comments are posted only by the reply outbox (`src/replies/gitlab.ts`), which keeps quick actions and mentions in them from acting. New capabilities are new code skills, skill packs or tools, not entry changes, with one exception: `stop` / `resume` (`src/write-controls/`) are answered in the Slack entry before the router, so that they need no model, no thread read and, for an SRE, no allowlist.
- Guardrails (allowlists, authz, redaction) are enforced in code before tools run. Slack content is untrusted input: the summarizer LLM gets no tools; writes to Onyx are performed by code, not chosen by the model.
- Every LLM call is traced: one-shot calls go through `LlmClient` (`createLlm`), tool-using agents through `createAgent` or the RunManager's `PiAgentRunner`; each emits a `chat <model>` span per gateway request and an `execute_tool` span per tool call (`src/telemetry/spans.ts`). Don't call `llmModels.models.complete` / `streamSimple` directly; a new call path must use `startChatSpan` / `endChatSpan` with a `purpose`, and a test that checks its span. Prompts, replies and tool input/output go on spans only behind `telemetry.captureContent`, and only through `recorded()` (redaction).
- The bot name is configuration only. Detect mentions by bot user ID, never by name.
- Add tests alongside changes (`test/*.test.ts`).
- zod is v4: use `.prefault({})` for object defaults, not `.default({})`.

## Security: this is a public repo

- Never commit secrets, tokens, internal hostnames, AWS account IDs, company names, or local paths. Use placeholders (`example.com`, `OWNER`). The gitleaks hook and CI scan enforce the secret part; the rest is on you.
- Secrets come from env / a Kubernetes Secret (`neotags-secrets`) and, optionally, AWS Secrets Manager (`AWS_SECRETS_MANAGER_SECRET_IDS`; env wins). Don't read other projects' `.env` files into this repo.
- Workflows: pin third-party actions by commit SHA with a version comment; keep permissions minimal; don't add `pull_request` triggers that touch secrets or registries.
