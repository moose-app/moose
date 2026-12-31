# Moose — Design 027: Private network connector

Status: **phases 1 to 3 built** (§11), 4 proposed · Date: 2026-12-28 · Builds on: 019 (job queue, reply outbox), 020 (cluster reader), 023 §6 (executors) · Amends: 024 §4, §10 (proposed)

A Moose instance may run where it cannot reach a GitLab that serves only a private network. It should still review that GitLab's merge requests, next to pull requests on github.com, and later use admin APIs in private networks. The design opens no inbound port there and assumes no VPN or peering.

Moose's service itself calls GitLab, not only the runner: the comment entry and its reconciliation (`src/entries/gitlab.ts`), review (`src/review/`), comments (`src/replies/gitlab.ts`). So a small **connector** runs inside the private network and dials out to Moose. It makes those calls for Moose, and receives GitLab's webhook on Moose's behalf.

Where a network path from Moose to GitLab is allowed, it is the better choice: it needs none of this. A second Moose instance inside was rejected: it splits state, sessions and approvals.

## 1. Decisions

| # | Decision |
|---|---|
| C1 | `node dist/index.js connector`, from the bot's image. It never loads the bot's configuration and dials out to the relay port, as the cluster reader does (020). Its one port takes GitLab's webhook and is reachable only inside the private network (§6). |
| C2 | It is not an HTTP proxy. It makes only the calls of a route table in its code, on projects and groups in its own configuration, and builds each URL itself. |
| C3 | It holds the GitLab tokens. Moose holds none for that GitLab. |
| C4 | The seam is `GitlabApi`'s existing `fetch` option (`src/integrations/gitlab.ts`). Review, the entry and the reply outbox do not change how they call GitLab. |
| C5 | Jobs go to a runner that declares it serves their code host. The review and coding runners for the private GitLab run inside the network and use git and GitLab directly. |
| C6 | Private code reaches the Moose instance (§8). Where that is not allowed, this design does not fit. |

The token stays with the connector (C3) for the reason an executor keeps its write credential (023 §6): the limits are enforced next to the credential, by configuration Moose cannot change, and a copy of Moose's Secret or database gives no access to GitLab.

## 2. Shape

The connector and the review runner run inside the private network; a cluster there is enough for both.

```mermaid
flowchart LR
  subgraph P["Private network: no inbound from outside"]
    GL["GitLab"]
    G["internal model gateway"]
    subgraph K["workloads"]
      C["connector (GitLab token, webhook secret)"]
      R["review runner"]
    end
  end
  subgraph M["Moose (outside)"]
    S["review, entry, reply outbox"]
    Q["relay port: /connectors/v1/ and /runners/v1/"]
    ST[("query store: Redis, or memory with one replica")]
  end
  GL -- "webhook (internal ingress)" --> C
  C -- "listed calls only" --> GL
  C -- "note refs, poll, results (HTTPS, connector key)" --> Q
  R -- "clone, read" --> GL
  R -- "model calls" --> G
  R -- "claim, result (built)" --> Q
  S --- ST --- Q
```

A connector is not:

- a tunnel, a proxy for git, or a way for a model to reach the network: only code calls it;
- the sandbox's or a skill pack's way inside (015 §11 keeps that for site runners);
- a forwarder of webhook payloads, or a runner of code.

## 3. What it allows

The connector's own file, deployed by whoever owns the private network:

```yaml
moose: { url: https://relay.example.com }
gitlab:
  url: https://gitlab.example.com          # https only
  projects: [group/app, team/*]            # no other project exists for Moose
  allow: [read, comment]                   # publish: branches and draft merge requests
  # branchPrefix: moose/                   # required with publish: the only branches it writes to
  webhook: { port: 3003 }                  # /gitlab/webhook; absent: polling only
# moose.allowHttp: true for a Moose on the same network
# Env: MOOSE_CONNECTOR_CONFIG (this file's path), MOOSE_CONNECTOR_KEY, GITLAB_TOKEN (read_api for read alone, api for comment), GITLAB_PUBLISH_TOKEN (with publish), GITLAB_WEBHOOK_SECRET
```

| Level | Calls (under `/api/v4`; `{p}` is a listed project) |
|---|---|
| `read` | GET `/groups/{g}/merge_requests` (`{g}` under a `/*` entry), `/user`, `/projects/{p}`, `…/members/all/{user}`, `…/merge_requests`, `…/merge_requests/{iid}`, `…/{iid}/diffs`, `…/{iid}/discussions`, `…/pipelines/{id}/jobs`, `…/jobs/{id}/trace`, `…/repository/files/{file}`, `…/repository/commits/{sha}` |
| `comment` | POST `…/{iid}/discussions`, `…/{iid}/notes`, `…/discussions/{id}/notes`; PUT `…/{iid}/notes/{note}` (`body`), `…/{iid}/discussions/{id}` (`resolved`) |
| `publish` | GET `…/repository/branches/{name}`, `…/repository/tree`, `…/merge_requests?source_branch=`; POST `…/repository/commits`, `…/merge_requests`; PUT `…/merge_requests/{iid}` (`description`) |

No level has a route that approves, merges, deletes, or changes members, settings, variables or webhooks.

Checks, in code, deny by default:

- The method and path match one row. Each path segment is decoded, validated for its kind (number, sha, listed project or group) and encoded again; `.` and `..` segments are refused. The URL is the configured `gitlab.url` plus that result, so no request names a host.
- Only the query and body fields of the row are accepted, with strict schemas. Headers from Moose are ignored.
- **No quick action.** GitLab runs a line such as `/merge` or `/approve` in a comment or description with the token's permissions. A text with a line starting `/` and a letter is refused, as given or with every carriage return deleted, which GitLab does before it looks. Moose already escapes such lines (`inert` in `src/replies/gitlab.ts`); the connector does not rely on that.
- At most 600 calls a minute in each connector process, the reads before a write included: replicas do not share the count. One local log line per call: method, row, project, merge request, status. Never bodies or the token.
- No redirect is followed.

**Wildcards** (`src/gitlab-projects.ts`, shared by Moose, the connector and the review runner). `group/*` and `group/sub/*` cover every project under that path at any depth, by whole segments and ignoring case; the group itself, `*`, `a/*/c`, `a/b*` and a group that is a number are not entries. Under a wildcard a project is named by a plain path: GitLab's numeric ids, `.`, `..`, empty and encoded segments are refused. The one group call, `GET /groups/{g}/merge_requests`, may name projects shared with the group, so the connector drops every merge request whose `references.full` is not on its list (an answer that is not a list is 502), and Moose filters again. A project moved or renamed away answers reads of its old path with a redirect, which is not followed, and refuses writes. The boundary a wildcard moves is who decides the list: whoever can create a project in the group or transfer one into it. So a compromised Moose reaches every project under the group, present and future, within the token's permissions. The connector's entries must cover Moose's: Moose's group call is refused unless a connector wildcard covers that group.

`allow` must include `read`: the webhook's filter reads the bot's name.

A refusal answers 403, which `ForgeError` (`src/integrations/forge-error.ts`) treats as permanent. One of a publishing call also says why in its body, and Moose passes that on to whoever asked for the change.

**Two accounts.** `publish` needs `GITLAB_PUBLISH_TOKEN`, a second account's; the connector does not start with the token of `GITLAB_TOKEN`. Moose's publisher checks who comments and who publishes (`GET /user`, the membership), so a query says which account it is for: `as: "publish"`, or no field for the one that comments. The connector, not Moose, decides which rows take which:

| Rows | Account |
|---|---|
| level `publish` | the publishing one only |
| `/user`, `/projects/{p}`, `…/members/all/{user}`, `…/merge_requests/{iid}`, `…/pipelines/{id}/jobs`, `…/jobs/{id}/trace`, `…/repository/files/{file}`, `…/repository/commits/{sha}`: the reads code changes make | either, as asked |
| every other read, and all of `comment` | the commenting one only |

Any other combination is refused, never answered with the other token.

**Publishing.** The connector checks again what Moose's publisher checks and can be told from the call, or from up to three reads it makes itself, with the publishing token, right before the write:

| Write | Refused unless |
|---|---|
| any | the branch is `branchPrefix` and one plain segment; the text has no quick action, in a code block or not |
| commit | each action creates, updates or deletes a file, with no `force`, `start_branch`, `start_project`, `previous_path` or `execute_filemode`; an update or deletion names `last_commit_id`, so that GitLab refuses it a second time; no path is on `DENIED_PATHS` (`src/code-changes/patch.ts`, the publisher's own list), is not plain (`.`, `..`, empty or `.git` segments, a backslash, a line separator, `%xx`, blanks at a segment's ends) or is the project's `ci_config_path`, which must be in the project; the branch is neither the default nor protected; `start_sha` is there exactly when the branch does not exist, and is on a branch of the project: GitLab also holds the commits of forks' merge requests |
| merge request | it stays in the project; the title is one line starting with `Draft: ` |
| description | only that field; the merge request's source branch is under the prefix, in the same project |

It does not see what only Moose checks: files a CI configuration *includes*, `denyPaths`, secrets in the content, that an updated path is a link, the project's visibility and the publishing account's role. Nor does it see, before the branch exists, that a wildcard protects `branchPrefix*`: do not protect it (docs/code-changes.md).

`branchPrefix` must be Moose's: `bot.name` in lower case, `-` for each run of other characters than a-z and 0-9, and a slash. A connector with another one refuses the commit, and the answer in Slack names both.

## 4. Protocol

Like the cluster queue (`src/entries/cluster-queue.ts`), with its store (`src/cluster-reader/store.ts`) made generic over query and result, so both use it. The reader's poll loop (`src/cluster-reader/reader.ts`) is shared the same way.

| Operation | Does |
|---|---|
| `POST /connectors/v1/poll` `{slots}` | long poll; `{queries: [{id, query: {method, path, search, body?, as?}, timeoutMs}]}`, at most 4 |
| `POST /connectors/v1/results/{id}` | `{status, nextPage?, retryAfterSec?, body}`, once; 404 when nobody waits |
| `POST /connectors/v1/webhook` | `{project, iid, noteId}`, at most 1 KB; 200 once stored in the inbox (§6) |

The Bearer key names the connector; it can take and answer only its own queries.

In Moose, a `fetch` for the connector submits the request, waits for the result and returns it as a `Response`. `GitlabApi` pages as before, one query per page, so the reply worker still renews its lease between pages.

| Limit | Value |
|---|---|
| Time for one call, end to end | 10 s, as `GitlabApi` allows now; the connector's own GitLab requests, a write and the reads before it together, get 1 s less than what is left |
| Results received at once, per connector and Pod | 4; more answers 429, which the connector sends again |
| Response body | 8 MB, and 16 MB as the result's JSON; a job trace is cut to its last 2 MB; more answers 413 for a GET, 502 for a write (it may have happened) |
| A list page answered 413 | asked for again with `per_page` 20, 5, then 1, from the same item; still too large is permanent, as are more than 10,000 items. For diffs, `@bot review` says the merge request is too large; a review context source is left out. One oversized discussion blocks replies to it and every later discussion, and posting a review |
| Request body | 512 KB; a commit 8 MB, which is about 6 MB of files, since it holds each changed file whole and in base64. A larger one is refused before it is sent, and the answer says so: `maxPatchBytes` and the 1 MB per file allow more |
| Queries waiting per connector | 20 |

The connector never repeats a call, and drops a query whose poll it sent more than 30 s ago, so no write starts after the reply's 60 s lease (`src/replies/delivery.ts`). A query still queued with 2 s or less left is answered for the connector as not sent.

**Replicas.** With several Moose replicas the query store is Redis, on a connection of its own with a 3 s command timeout (a result of 16 MB does not fit the shared client's 500 ms), with no memory fallback, as for clusters (020 §4): the Pod that waits need not be the Pod polled. Two connectors may run at once; a query is handed out once.

## 5. Failures and writes

The fetch tells "not sent" from "maybe sent", which the reply outbox already handles differently:

| What happened | Moose's fetch gives | Existing effect |
|---|---|---|
| Connector has not polled for 60 s, queue full, store down, or the query was still queued at timeout | a 429 with `Retry-After: 30` | not sent: `rate_limited`, no attempt counted, given up after a day |
| The store fails while queueing a write | a network error: it may have been queued, the answer lost | `unsure` |
| Handed out, no result in time | a network error | `unsure`: search for the marker, post only if absent |
| GitLab answered | that status | as today |

`forget` in the store reports whether the query was still queued. Moose stops waiting after 9.5 s, before the store drops the query at 10 s, so that it can still tell.

**Exactly once.** If the result of a post is lost, the lease lapses, the next claim searches the discussions for the reply's marker through the connector, and finds the note. The search matches the bot's own user id, so someone else's marker does not count. Editing a summary and resolving a discussion are safe to repeat. So phases 1 and 2 need no new delivery logic.

Publishing finds its own work the same way: the job's marker in the head commit of the change's branch, and the branch's merge request. If a commit is refused for good, Moose looks at the branch once more: the first attempt, its answer lost, may have run since. A query that runs after its retry changes nothing: the connector refuses `start_sha` for a branch that exists, and GitLab refuses an outdated `last_commit_id`, a file that exists, and a second open merge request for a branch.

While the connector is down, inbox events and `job_done` handlers retry for about two hours and then give up, as when GitLab is down today. Metrics: `moose_connector_up{connector}` and `moose_connector_calls_total{connector,outcome}`.

## 6. Webhooks and polling

**Main path: relayed.** GitLab posts Comments events to the connector, over TLS at an internal ingress. The connector does what the webhook route does before storing (`src/entries/gitlab.ts`):

1. Checks `X-Gitlab-Token`. The secret stays inside; Moose does not have it.
2. Reads at most 5 MB, and applies the route's filter: a comment on a merge request, not a system note, in a listed project, by someone other than the bot, that mentions it (`parseMention`; the bot's name from `GET /user`). The filter (`noteOf`) moves to a module both import.
3. Sends Moose only `{project, iid, noteId}`, `project` as GitLab's webhook spells it: no text and no author. Moose checks the project and the connector's key (the one `gitlab.via` names) and stores it as a webhook note. The handler reads the note from GitLab again, as now.

| Case | GitLab gets |
|---|---|
| Stored, or filtered out | 200 |
| Wrong token; body too large | 401; 413 |
| The connector cannot read `/user` | 503 |
| Moose unreachable, or does not answer 200 | 200, and the connector logs it |

The last row differs from today's 503 on purpose: GitLab disables a webhook after repeated failures, permanently after 40 in a row, and a person must re-enable it. Reconciliation finds the comment instead.

Several connectors sit behind one internal Service. They keep no webhook state, and the inbox stores a note once, however often it arrives.

**Fallback: polling.** The built reconciliation (`startReconciling`) runs through the connector and finds comments whose webhook was not stored, looking back at most 24 hours. Without any webhook, set `reconcileSec: 60`: a comment is picked up within about two minutes, since notes younger than 60 s are left to their webhook. New commits are found by polling anyway (`review.pollSec`).

**Option: direct.** If GitLab may reach Moose's public `/gitlab/webhook`, use it unchanged, with the secret in Moose.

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

**Inside the network.** The runner calls the model gateway it is configured with (`OPENAI__API_BASE`, `deploy/review-runner/`), which can be one inside the network.

**Reaching Moose.** A runner already dials out (`runner/queue-client.ts`). The relay's edge must allow the site's egress address, take 16 MB on `/runners/v1/` and `/connectors/v1/results/`, and hold a poll for 30 s. Behind an outbound HTTP proxy, set `NODE_USE_ENV_PROXY=1`, `HTTPS_PROXY`, and `NO_PROXY` with the private hosts (GitLab, the model gateway).

## 8. What leaves the private network

| Data | Goes to | Kept |
|---|---|---|
| The relayed webhook: project, merge request, note id | Moose | the inbox |
| Comments that mention Moose, authors, access levels, read back | Moose | the text is not stored by the entry |
| Diffs and files of reviewed merge requests | Moose's memory; Redis in transit | seconds |
| CI plan logs (`review.planJobs`) | Moose, then the job's spec in PostgreSQL, then the runner | with the job; redacted |
| Findings, with the code lines they are about | Moose's PostgreSQL (job result, `review_findings`, reply outbox) | findings 180 days; redacted |
| Diff, code the engine reads, CI logs | the runner's model gateway: with one inside the network, they do not leave for the model | the gateway's policy |
| Patches, requests and descriptions of code changes | Moose's PostgreSQL; the changed files whole in Moose's memory, and in Redis in transit | with the job; the files seconds |
| Failed CI jobs' logs of Moose's merge requests | the `code` job's prompt in PostgreSQL, then the runner | with the job; redacted |

So Moose still stores the CI plan logs, the findings with their code lines, and the patches. Traces carry content only with `captureContent`.

The connector does not redact: review compares exact file content (`src/review/index.ts`), and publishing needs it. Moose redacts before storing and posting, as now.

## 9. What can go wrong

**A compromised Moose** can, on listed projects and groups only:

| It can | Limit |
|---|---|
| Read merge requests, files at any ref and CI logs, unredacted. This is the main loss | the project list; the rate limit; the local log; stop the connector |
| Post and edit comments as the bot, resolve discussions | no approve or merge route, and no push without `publish`; quick actions refused; GitLab's own permissions on the bot's account |
| Queue jobs for the inside runners with text of its choice | a review runs no code of the repository; a code job runs an agent on a configured repo behind the host's egress allowlist (019 §4). Its result returns to Moose |
| With `publish`, commit to branches under `branchPrefix`, open drafts from them and rewrite their descriptions, so that CI runs its code | §3; limit CI secrets to protected branches |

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

`codeChanges` works as without `via`, with a `code` runner inside that states `hosts: [gitlab]`. With `via`, `GITLAB_TOKEN` and `GITLAB_PUBLISH_TOKEN` in Moose are refused at startup, the relay port starts, and Moose's egress needs no route to GitLab. `GITLAB_WEBHOOK_SECRET` becomes optional: set, Moose serves the webhook port for direct delivery; absent, it does not. The connector is a plain container; it needs egress to GitLab and the relay, an address GitLab can post to, and no Kubernetes API access.

## 11. Phases

| Phase | Adds | Tests | Done when |
|---|---|---|---|
| 1 | `connector` command, `read` and `comment`, `/connectors/v1/`, webhook relay, `gitlab.via` | every `GitlabApi` call of these levels matches one row; an unlisted project, method, field, `..` segment or quick action reaches no GitLab; a lost POST result posts once; a query never handed out gives 429; two replicas with Redis; wrong key. Webhook: a wrong token or oversize body forwards nothing; so do other events, system notes, unlisted projects and the bot's own notes; only the three fields are sent; with Moose down GitLab gets 200 and reconciliation stores the note; the same delivery to two connectors stores once | a mention in a private project is answered, by relayed webhook and by polling alone |
| 2 | `hosts` on runners; a review runner inside | a runner never claims another host's job; startup refuses a runner without `hosts` | reviews of a private merge request and a public pull request run side by side |
| 3 | `publish`, with `GITLAB_PUBLISH_TOKEN` in the connector as a second token | the connector itself refuses a branch outside its `branchPrefix`, a commit that forces or starts anywhere but a new such branch, and CI files (`DENIED_PATHS`, `src/code-changes/patch.ts`) | one `fix` ends in a draft merge request |
| 4 | admin API reads for 024 | an operation the connector's rules refuse, or a credential field, never leaves it | one private API is read from Slack |

Before `publish`: the connector checks the project's CI file by its path (`ci_config_path`), but does not follow the files it includes, so CI secrets must be limited to protected branches.

**Admin APIs (phase 4).** 024 §10 leaves open that the bot needs a network path to each API. Changes are already covered: 024's `api-executor` dials out. For reads, an API gets `via: site1` and the connector gains `api_document` and `api_read {operation, path, query, header}`. It loads the API's rules file, holds the read-only credential, and applies 024 §4 itself, removing credential fields before the result leaves. The base URL and credential are only in the connector's configuration. It offers no free URL, so C2 holds.

## 12. Running beside another review bot

A project may already have a bot that a webhook triggers. To move to Moose without a gap:

1. Give Moose its own GitLab account, and add a second webhook (Comments) on the project, to the connector. Leave the other bot's webhook.
2. Run both, with commands that differ. Keep `review.mode` at `shadow` or `manual`, and turn off the other bot's automatic reviews before `auto`, or authors get two sets of comments.
3. When Moose's reviews are good enough, remove the other webhook, then that bot and its token.

## 13. Before deploying

- **Data.** Decide that the private projects' code and CI logs may be processed and stored by the Moose instance (§8), and which model gateway may see them. If not, C6 fails.
- **A direct path.** If a network path from Moose to GitLab is allowed, use it instead.
- **Reach.** The connector and runners need Moose's relay, directly or through a proxy; a runner serving both code hosts also needs github.com. Direct webhook delivery (§6) also needs GitLab to reach Moose.
- **Versions.** Someone owns the connector's updates. Run the same version as Moose: the route table is shared code, and a call the connector does not know is refused. Upgrade the connector first, then Moose; roll back in the reverse order. A connector before phase 3 refuses every query with `as` (403) and does not start with `publish` or `branchPrefix` in its file; a Moose before phase 3 never sends `as` and refuses `codeChanges` with `via`.
- **Not covered:** MCP servers inside private networks.
