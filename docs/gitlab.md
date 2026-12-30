# GitLab merge request comments

Off without `config.gitlab`. Related: [code review](code-review.md), [code changes](code-changes.md), [GitHub](github.md).

## GitLab

With `config.gitlab`, Moose answers merge request comments that mention it (`@moose review`, `@moose ask …`, `@moose improve`, `@moose fix …`). It needs `database`. `review` needs `review.mode` set to `manual` or `auto` (default `off`), `review.projects` and a `review` runner ([code-review.md](code-review.md)). `fix` needs `codeChanges`, `writeControls.sre` and `notifyChannel`, `GITLAB_PUBLISH_TOKEN` and a `code` runner, and it works only on merge requests Moose opened, for authors whose GitLab user id is in `codeChanges.gitlabUsers` ([code-changes.md](code-changes.md)). `ask` (a question about the change) needs `review.commands: [ask]` and a `command` runner ([code-review.md](code-review.md#asking-about-a-change)). `improve` (one-click suggestions) needs `review.commands: [improve]` and the `review` runner ([code-review.md](code-review.md#asking-for-suggestions)). Any other question gets a reply naming the commands that are on (`ask <question>`, `improve`), and, while `ask` is off, saying Moose cannot answer questions about the code; `review` while off says that nothing was started.

```yaml
config:
  database: { urlFromEnv: DATABASE_URL }
  gitlab: { baseUrl: "https://gitlab.example.com", projects: [group/project] }   # minAccessLevel: developer, port: 3003, reconcileSec: 300
databaseMigration: { enabled: true, existingSecret: moose-db-migration }
networkPolicy:
  gitlab: [...] # who may reach the webhook port, e.g. the edge
gitlabIngress: { enabled: true, host: hooks.example.com } # if GitLab cannot reach the -gitlab Service
```

Create the [database](database.md) and the migration Job's Secret before the release, and put `DATABASE_URL` in [the Secret](deployment.md#the-secret) with the two below.

1. Make a user for the bot (its username is what people mention), add it to each project as Reporter or higher, and give it a token with the `api` scope: `GITLAB_TOKEN`.
2. In each project add a webhook to `https://<host>/gitlab/webhook` with **Comments** events and, as its secret token, `GITLAB_WEBHOOK_SECRET` (at least 32 characters).
3. In the chart set `networkPolicy.gitlab`, and `gitlabIngress` if GitLab cannot reach the `-gitlab` Service (as above).

### Projects and groups

An entry of `gitlab.projects` (here, in the connector's file, in `review.projects` and in a review runner's `projects`) is one of:

- `group/project`, the full path of one project;
- `group/*` or `group/sub/*`: every project under that group path, at any depth, also those created or moved there later. It matches whole path segments, ignoring case: `a/b/*` covers `a/b/c/d`, neither `a/bc/x` nor `a/b` itself.

No other form is accepted: not `*`, `a/*/c` or `a/b*`. GitHub repositories are always exact. `codeChanges.repos.*.project` stays one path, which a wildcard may cover. Write a path the same way in `gitlab.projects`, `review.projects` and `codeChanges`: spellings that differ only in case are refused at start. There is no exclusion: to leave a project of a group out, list the others.

**What a wildcard delegates.** Whoever can create a project in the group, or transfer one into it, puts it on the list: its merge requests get answers, `review.mode: auto` reviews them, and their code and CI logs reach Moose. The token's own permissions still apply. Data also flows the other way: with `review.context` on, review comments quote incident titles and Jira ticket summaries with links ([code-review.md](code-review.md)), so members of projects created later see them too.

- Under a wildcard, a project must be named by its path: a number, `.` or `..`, an empty or encoded segment is refused.
- A project merely shared with the group has its path elsewhere and is not covered. Group lists are filtered by path, by Moose and by the connector.
- A renamed or moved project: GitLab redirects reads of the old path and refuses writes; neither Moose nor the connector follows a redirect, so the old path reaches nothing.
- The account of `GITLAB_TOKEN` (and the runner's) must be a member of the group, not only of its projects: Moose reads `GET /groups/{group}/merge_requests` for new comments and commits.
- Add the Comments webhook to each project, or once to the group where GitLab offers group webhooks. Without one, polling finds comments.

Only listed projects are answered, and only for active members with `minAccessLevel`; others get silence and a log line. The webhook says only which comment to read: its author and text come from GitLab's API. Every `reconcileSec`, Moose also reads recently updated merge requests for comments whose webhook never arrived (up to 24 hours back after an outage). A comment is handled once; editing it does not run it again. `/metrics` has `moose_gitlab_events_total{via}` (`reconcile` counts missed webhooks), `moose_gitlab_denied_total`, `moose_gitlab_dead_total` and `moose_gitlab_reconcile_failures_total`; the time from arrival to handling is `moose_inbox_wait_seconds`. `/metrics` is on the agent port only, which exists with `o2Gateway`, `jobsApi` or an agent route and an LLM, or with the task or write-control API; without it these counts are only in the log. A comment whose handling fails (GitLab down or rate limiting) is retried for about two hours, then given up without a reply (at once if GitLab answers 400, 403, 413 or 422); later comments on that merge request wait behind it.

## A GitLab in a private network

Where Moose cannot reach GitLab, a **connector** runs inside the private network, dials out to Moose's relay and makes a fixed set of calls for it: read, comment and, for [code changes](#code-changes-through-a-connector), publish ([design 027](design/027-private-network-connector.md)). It holds the GitLab tokens; Moose holds none. It cannot approve, merge or change settings, and without `publish` it cannot push. Diffs, files and CI plan logs of reviewed merge requests reach Moose: use it only where they may.

In Moose:

```yaml
config:
  connectors:
    site1: { keyFromEnv: MOOSE_CONNECTOR_SITE1_KEY }     # >= 32 characters; nextKeyFromEnv while rotating
  gitlab:
    baseUrl: https://gitlab.example.com                  # for links; Moose does not connect
    projects: [group/project]
    via: site1
    # reconcileSec: 60                                   # without a webhook
```

`GITLAB_TOKEN` and `GITLAB_PUBLISH_TOKEN` must be unset. The relay port (3002) opens: set `networkPolicy.peerRelay` and, if the connector comes from outside the cluster, `peerRelay.ingress`, whose edge must allow the site's address, hold a request for 30 s and take 16 MB on `/connectors/v1/results/`.

Inside, install `deploy/helm/connector` (the Moose image) with a Secret holding `MOOSE_CONNECTOR_KEY` (the same value), `GITLAB_TOKEN` (`api`, or `read_api` with `allow: [read]`) and `GITLAB_WEBHOOK_SECRET`:

```yaml
config:
  moose: { url: https://relay.example.com }
  gitlab:
    url: https://gitlab.example.com                      # https only
    projects: [group/project]                            # no other project exists for Moose
    allow: [read, comment]
    webhook: { port: 3003 }                              # `webhook: null`: polling alone
networkPolicy:
  webhookFrom: [{ namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: ingress } } }]
```

A private certificate authority goes in `caConfigMap`; an outbound proxy in `extraEnv` (`NODE_USE_ENV_PROXY=1`, `HTTPS_PROXY`, and `NO_PROXY` with the GitLab host, or calls to GitLab go to the proxy too). Point the project's **Comments** webhook at `https://<connector>/gitlab/webhook` with `GITLAB_WEBHOOK_SECRET` as its secret token. Only the project, merge request and note ids go on to Moose. If Moose does not take one, GitLab still gets 200 (so that it does not disable the webhook) and reconciliation finds the comment within `reconcileSec`.

Run the same version as Moose: the route table is shared code, and a call the connector does not know is refused for good. To upgrade, upgrade the connector first, then Moose; roll back in the reverse order. Each connector Pod makes at most 600 GitLab calls a minute, so two replicas allow 1200. A list page over 8 MB is read again in smaller pages. If one diff is still over it, `@moose review` answers that the merge request is too large; a review context source that cannot be read is left out. A single discussion that large blocks its merge request: comments in it and in later discussions get no reply, and a review cannot be posted there.

### Code changes through a connector

`codeChanges` ([code-changes.md](code-changes.md)) works with `via` once the connector may publish and a `code` runner inside the network states `hosts: [gitlab]`. In the connector's values:

```yaml
config:
  gitlab:
    allow: [read, comment, publish]
    branchPrefix: moose/                                 # Moose's bot.name in lower case, other characters as `-`, and a slash
```

Its Secret then also needs `GITLAB_PUBLISH_TOKEN` (`api`): the second account of [code-changes.md](code-changes.md#configure), a Developer of each project. The connector does not start with one token for both. It writes only to branches under `branchPrefix`, never to CI files, `CODEOWNERS` or the project's own `ci_config_path`, and opens only drafts, whatever Moose asks for. It does not follow the files a CI configuration includes, so keep to [what to set in GitLab](code-changes.md#set-in-gitlab): no secret or cloud role for pipelines of those branches, and no protection rule that covers them.

If `branchPrefix` is not Moose's, the first change ends with `GitLab refused it (HTTP 403: … is not under gitlab.branchPrefix …)`, after its coding run. A commit through the connector is at most 8 MB, about 6 MB of changed files, each counted whole; a larger one is refused with its size.

To turn it on, upgrade the connector, then Moose, then set `publish` in the connector and `codeChanges` in Moose. To roll the connector back to a version without `publish`, take `publish` and `branchPrefix` out of its values first.

### Runners

Jobs do not go through the connector: a runner reaches GitLab itself. With `via`, every `jobQueue` runner must state its `hosts`, or Moose does not start, so that no runner outside takes a private job by default. Give `gitlab` to runners inside the private network only:

```yaml
config:
  jobQueue:
    runners:
      review-cloud: { keyFromEnv: MOOSE_REVIEW_CLOUD_KEY, kinds: [review], hosts: [github] }
      review-site: { keyFromEnv: MOOSE_REVIEW_SITE_KEY, kinds: [review], hosts: [gitlab] }
```

`/metrics` has `moose_connector_up{connector}` and `moose_connector_calls_total{connector,outcome}` (`ok`, `rejected`, `not_sent`, `unsure`); the connector logs one line per call: method, route, project, merge request and status.
