# Moose — Design 027: Private network connector

Status: **proposed**, nothing built · Date: 2026-12-28 · Builds on: 019 (job queue, reply outbox), 020 (cluster reader), 023 §6 (executors) · Amends: 024 §4, §10 (proposed)

One Moose instance runs in a public cloud. It should review merge requests on a GitLab that only a private network reaches, next to pull requests on github.com, and later use admin APIs in private networks. No inbound port may be opened there, and no VPN or peering is assumed.

Moose's service itself calls GitLab, not only the runner: the comment entry and its reconciliation (`src/entries/gitlab.ts`), review (`src/review/`), comments (`src/replies/gitlab.ts`). So a small **connector** runs inside the private network, dials out to Moose, and makes those calls for it.

Where a network path from the cloud to GitLab is allowed, it may still be the better choice: it needs none of this. A second Moose instance inside was rejected: it splits state, sessions and approvals.

## 1. Decisions

| # | Decision |
|---|---|
| C1 | `node dist/index.js connector`, from the bot's image. It opens no port, never loads the bot's configuration, and dials out to the relay port, as the cluster reader does (020). |
| C2 | It is not an HTTP proxy. It makes only the calls of a route table in its code, on projects in its own configuration, and builds each URL itself. |
| C3 | It holds the GitLab token. Moose holds none for that GitLab. |
| C4 | The seam is `GitlabApi`'s existing `fetch` option (`src/integrations/gitlab.ts`). Review, the entry and the reply outbox do not change how they call GitLab. |
| C5 | Jobs go to a runner that declares it serves their code host. The review and coding runners for the private GitLab run inside the network and use git and GitLab directly. |
| C6 | Private code reaches the cloud instance (§8). Where that is not allowed, this design does not fit. |

The token stays with the connector (C3) for the reason an executor keeps its write credential (023 §6): the limits are enforced next to the credential, by configuration Moose cannot change, and a copy of Moose's Secret or database gives no access to GitLab.

## 2. Shape

```mermaid
flowchart LR
  subgraph P["Private network: no inbound port"]
    GL["GitLab"]
    C["connector (GitLab token)"]
    R["review runner"]
  end
  subgraph M["Moose (public cloud)"]
    S["review, entry, reply outbox"]
    Q["relay port: /connectors/v1/ and /runners/v1/"]
    ST[("query store: Redis, or memory with one replica")]
  end
  C -- "listed calls only" --> GL
  C -- "poll, results (HTTPS, connector key)" --> Q
  R -- "clone, read" --> GL
  R -- "claim, result (built)" --> Q
  S --- ST --- Q
  GL -. "webhook, if GitLab may send outbound" .-> M
```

A connector is not:

- a tunnel, a proxy for git, or a way for a model to reach the network: only code calls it;
- the sandbox's or a skill pack's way inside (015 §11 keeps that for site runners);
- a receiver of webhooks, or a runner of code.

## 3. What it allows

The connector's own file, deployed by whoever owns the private network:

```yaml
moose: { url: https://relay.example.com }
gitlab:
  url: https://gitlab.example.com          # https only
  projects: [group/app]                    # no other project exists for Moose
  allow: [read, comment]                   # publish: phase 3
# Env: MOOSE_CONNECTOR_KEY, GITLAB_TOKEN (read_api for read alone, api for comment)
```

| Level | Calls (under `/api/v4`; `{p}` is a listed project) |
|---|---|
| `read` | GET `/user`, `/projects/{p}`, `…/members/all/{user}`, `…/merge_requests`, `…/merge_requests/{iid}`, `…/{iid}/diffs`, `…/{iid}/discussions`, `…/pipelines/{id}/jobs`, `…/jobs/{id}/trace`, `…/repository/files/{file}`, `…/repository/commits/{sha}` |
| `comment` | POST `…/{iid}/discussions`, `…/{iid}/notes`, `…/discussions/{id}/notes`; PUT `…/{iid}/notes/{note}` (`body`), `…/{iid}/discussions/{id}` (`resolved`) |
| `publish` (phase 3) | GET `…/repository/branches/{name}`, `…/repository/tree`; POST `…/repository/commits`, `…/merge_requests`; PUT `…/merge_requests/{iid}` (`description`) |

No level has a route that approves, merges, deletes, or changes members, settings, variables or webhooks.

Checks, in code, deny by default:

- The method and path match one row. Each path segment is decoded, validated for its kind (number, sha, listed project) and encoded again; `.` and `..` segments are refused. The URL is the configured `gitlab.url` plus that result, so no request names a host.
- Only the query and body fields of the row are accepted, with strict schemas. Headers from Moose are ignored.
- **No quick action.** GitLab runs a line such as `/merge` or `/approve` in a comment or description with the token's permissions. A text with a line starting `/` and a letter is refused. Moose already escapes such lines (`inert` in `src/replies/gitlab.ts`); the connector does not rely on that.
- At most 600 calls a minute. One local log line per call: method, row, project, merge request, status. Never bodies or the token.
- No redirect is followed.

A refusal answers 403, which `ForgeError` (`src/integrations/forge-error.ts`) treats as permanent.

## 4. Protocol

Like the cluster queue (`src/entries/cluster-queue.ts`), with its store (`src/cluster-reader/store.ts`) made generic over query and result, so both use it. The reader's poll loop (`src/cluster-reader/reader.ts`) is shared the same way.

| Operation | Does |
|---|---|
| `POST /connectors/v1/poll` `{slots}` | long poll; `{queries: [{id, query: {method, path, search, body?}, timeoutMs}]}`, at most 4 |
| `POST /connectors/v1/results/{id}` | `{status, nextPage?, retryAfterSec?, body}`, once; 404 when nobody waits |

The Bearer key names the connector; it can take and answer only its own queries.

In Moose, a `fetch` for the connector submits the request, waits for the result and returns it as a `Response`. `GitlabApi` pages as before, one query per page, so the reply worker still renews its lease between pages.

| Limit | Value |
|---|---|
| Time for one call, end to end | 10 s, as `GitlabApi` allows now; the connector's own GitLab request gets 1 s less than what is left |
| Response body | 8 MB; a job trace is cut to its last 2 MB; more answers 422 for a GET, 502 for a write (it may have happened) |
| Request body | 512 KB (8 MB from phase 3) |
| Queries waiting per connector | 20 |

The connector never repeats a call, and drops a query whose poll it sent more than 30 s ago, so no write starts after the reply's 60 s lease (`src/replies/delivery.ts`).

**Replicas.** With several Moose replicas the query store is Redis, with no memory fallback, as for clusters (020 §4): the Pod that waits need not be the Pod polled. Two connectors may run at once; a query is handed out once.

## 5. Failures and writes

The fetch tells "not sent" from "maybe sent", which the reply outbox already handles differently:

| What happened | Moose's fetch gives | Existing effect |
|---|---|---|
| Connector has not polled for 60 s, queue full, store down, or the query was still queued at timeout | a 429 with `Retry-After: 30` | not sent: `rate_limited`, no attempt counted, given up after a day |
| Handed out, no result in time | a network error | `unsure`: search for the marker, post only if absent |
| GitLab answered | that status | as today |

`forget` in the store must report whether the query was still queued.

**Exactly once.** If the result of a post is lost, the lease lapses, the next claim searches the discussions for the reply's marker through the connector, and finds the note. The search matches the bot's own user id, so someone else's marker does not count. Editing a summary and resolving a discussion are safe to repeat. So phases 1 and 2 need no new delivery logic.

While the connector is down, inbox events and `job_done` handlers retry for about two hours and then give up, as when GitLab is down today. Metrics: `moose_connector_up{connector}` and `moose_connector_calls_total{connector,outcome}`.

## 6. Webhooks and polling

The webhook is GitLab calling out, so it opens nothing in the private network. If GitLab may reach Moose's public `/gitlab/webhook`, use it unchanged.

If not, the built reconciliation finds the same comments (`startReconciling`): set `reconcileSec: 60`, and a comment is picked up within about two minutes, since notes younger than 60 s are left to their webhook. It looks back at most 24 hours. New commits are already found by polling (`review.pollSec`). The `reconcile` metric then counts all comments, not missed webhooks. The connector receives no webhooks.

## 7. Runners

**Routing.** The queue hands out jobs by kind only (`src/job-queue/queue.ts`), and a review runner fails a project it is not configured for (`runner/review.ts`), which is final. So each runner's entry gains `hosts`:

```yaml
jobQueue:
  runners:
    review-cloud: { keyFromEnv: KEY_A, kinds: [review], hosts: [github] }
    review-site:  { keyFromEnv: KEY_B, kinds: [review], hosts: [gitlab] }
```

The claim filters on the job's spec (`provider`, absent meaning GitLab; a `code` job is GitLab's), so no migration is needed. `hosts` defaults to both. With `gitlab.via` set, every runner must state it, so that no runner outside gets a private job and its context by default. `WorkspaceJobs.claim` (`src/store/jobs.ts`) is a contract and changes on its own, with its contract test.

This assumes one private GitLab, which `config.gitlab` already does. One runner inside that can also reach github.com may instead serve both, with no routing.

**Reaching Moose.** A runner already dials out (`runner/queue-client.ts`). The relay's edge must allow the site's egress address, take 16 MB on `/runners/v1/` and `/connectors/v1/results/`, and hold a poll for 30 s. Behind an outbound HTTP proxy, set `NODE_USE_ENV_PROXY=1` and `HTTPS_PROXY`.

## 8. What leaves the private network

| Data | Goes to | Kept |
|---|---|---|
| Comments that mention Moose, authors, access levels | Moose | the inbox stores only which note |
| Diffs and files of reviewed merge requests | Moose's memory; Redis in transit | seconds |
| CI plan logs (`review.planJobs`) | Moose, then the job's spec in PostgreSQL, then the runner | with the job; redacted |
| Findings, with the code lines they are about | Moose's PostgreSQL (job result, `review_findings`, reply outbox) | findings 180 days; redacted |
| Diff, code the engine reads, CI logs | the model gateway the runner is configured with | the gateway's policy |
| Patches (phase 3) | Moose's PostgreSQL | with the job |

The review engine makes the model calls, from inside the network, so its gateway can be an internal one. Traces carry content only with `captureContent`.

The connector does not redact: review compares exact file content (`src/review/index.ts`), and publishing needs it. Moose redacts before storing and posting, as now.

## 9. What can go wrong

**A compromised Moose** can, on listed projects only:

| It can | Limit |
|---|---|
| Read merge requests, files at any ref and CI logs, unredacted. This is the main loss | the project list; the rate limit; the local log; stop the connector |
| Post and edit comments as the bot, resolve discussions | no approve, merge or push route; quick actions refused; GitLab's own permissions on the bot's account |
| Queue jobs for the inside runners with text of its choice | a review runs no code of the repository; a code job runs an agent on a configured repo behind the host's egress allowlist (019 §4). Its result returns to Moose |
| From phase 3, commit to a branch, so that CI runs it | §11, phase 3 |

**A stolen connector key** lets its holder answer for the private GitLab: read the comments Moose means to post, and feed it false merge requests, notes and access levels. It gives no access to GitLab. Each connector has its own key, at least 32 characters, rotated with `nextKeyFromEnv`, and the relay's edge allows only the site's addresses.

**A malicious project** changes nothing: its text reaches Moose as GitLab text does today.

## 10. Configuration in Moose

```yaml
config:
  connectors:
    site1: { keyFromEnv: MOOSE_CONNECTOR_SITE1_KEY }     # nextKeyFromEnv while rotating
  gitlab:
    baseUrl: https://gitlab.example.com                  # for links and session keys; Moose does not connect
    projects: [group/app]
    via: site1                                           # new
    reconcileSec: 60                                     # without a webhook
```

With `via`, `GITLAB_TOKEN` and `GITLAB_PUBLISH_TOKEN` in Moose are refused at startup, the relay port starts, and Moose's egress needs no route to GitLab. `GITLAB_WEBHOOK_SECRET` stays. `codeChanges` is refused until phase 3. The connector is a plain container; it needs egress to GitLab and the relay, and no Kubernetes.

## 11. Phases

| Phase | Adds | Tests | Done when |
|---|---|---|---|
| 1 | `connector` command, `read` and `comment`, `/connectors/v1/`, `gitlab.via` | every `GitlabApi` call of these levels matches one row; an unlisted project, method, field, `..` segment or quick action reaches no GitLab; a lost POST result posts once; a query never handed out gives 429; two replicas with Redis; wrong key | a mention in a private project is answered, with and without a webhook |
| 2 | `hosts` on runners; a review runner inside | a runner never claims another host's job; startup refuses a runner without `hosts` | reviews of a private merge request and a public pull request run side by side |
| 3 | `publish`, with `GITLAB_PUBLISH_TOKEN` in the connector as a second token | the connector itself refuses a branch outside its `branchPrefix`, a commit that forces or starts anywhere but a new such branch, and CI files (`DENIED_PATHS`, `src/code-changes/patch.ts`) | one `fix` ends in a draft merge request |
| 4 | admin API reads for 024 | an operation the connector's rules refuse, or a credential field, never leaves it | one private API is read from Slack |

Before phase 3: the connector cannot follow every file a CI configuration includes, so CI secrets must be limited to protected branches.

**Admin APIs (phase 4).** 024 §10 leaves open that the bot needs a network path to each API. Changes are already covered: 024's `api-executor` dials out. For reads, an API gets `via: site1` and the connector gains `api_document` and `api_read {operation, path, query, header}`. It loads the API's rules file, holds the read-only credential, and applies 024 §4 itself, removing credential fields before the result leaves. The base URL and credential are only in the connector's configuration. It offers no free URL, so C2 holds.

## 12. Open questions

1. May source code and CI logs of the private projects be processed and stored by the cloud instance, and sent to which model gateway? If not, C6 fails.
2. Is a network path from the cloud to GitLab allowed after all? Then use it instead.
3. May GitLab send webhooks to the internet, and may hosts inside reach the relay and github.com?
4. Who runs and updates the connector? It must not be newer than Moose: the route table is shared code, and a call an older connector does not know is refused.
5. MCP servers inside private networks are not covered. Are any needed, or do 024's APIs suffice?
