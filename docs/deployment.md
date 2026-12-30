# CI and deployment

First install: [getting-started.md](getting-started.md#deploy-with-helm). Below: the pipelines and what the chart renders for each optional part.

## Upgrading from neotags

The product was renamed with no aliases. Before `helm upgrade` to the `deploy/helm/moose` chart:

- Rename `NEOTAGS_CONFIG` and `NEOTAGS_DISABLED_SKILLS`; startup refuses the old names.
- With a database CA, change `sslrootcert=/etc/neotags/database-ca/<key>` to `/etc/moose/database-ca/<key>` in both database URLs.
- Without `bot.name`, set `bot.name: neotags` to keep the Redis key prefix, the JWT issuer and the code-change branch prefix.
- Resource names change, the ServiceAccount's included. Update routes, URLs and IAM bindings that name them; `serviceAccount.name` can keep the old account name.
- A release whose name contains both `neotags` and `moose` keeps its resource names, but the selector changes: delete the Deployment first.
- The default Secret is `moose-secrets`, and metrics, span attributes and images are named `moose`.
- Alert threads triaged before the upgrade take no follow-ups, split or merge. Saving a thread or file again adds a second knowledge base entry.

## CI / deploy

- `.github/workflows/ci.yml`: typecheck, tests, build, helm lint/template, docker build, gitleaks.
- `.github/workflows/build-image.yml`: builds a multi-arch (amd64 + arm64) image on free GitHub-hosted runners and pushes it to GHCR (`ghcr.io/<owner>/<repo>`, tag `<git tag>-<sha7>`) with the built-in `GITHUB_TOKEN`; runs on push to `main` and manual dispatch; also reusable via `workflow_call`. Make the package public so the cluster pulls it without credentials.

Deploy (manual): `helm upgrade --install moose deploy/helm/moose --set image.repository=ghcr.io/<owner>/<repo> --set image.tag=<tag> -f my-values.yaml`.

## A Pod that does not start

Some config errors show only when the Pod starts, not at `helm upgrade`. On `CrashLoopBackOff`, find the failing Pod (`kubectl -n <namespace> get pods`; during an upgrade the old one keeps running) and read the log of its last run, `kubectl -n <namespace> logs <pod> -c moose --previous`. Look for:

- `missing required env var <NAME>`, `missing or empty env var <NAME>` or `<NAME> must … at least 32 characters`: add or lengthen that key in [the Secret](#the-secret);
- `needs …`: a config block requires another setting, which the message names (`needs database`, for example).

## The Secret

The Secret `existingSecret` names (default `moose-secrets`) must exist in the namespace before the release. Every key in it reaches the `moose` container as an env var (`envFrom`). A name written as a config path is the value of that setting. A PEM key goes in as a file: `kubectl create secret generic moose-secrets --from-file=GITHUB_APP_PRIVATE_KEY=app.pem ...`.

| Key | When needed |
|---|---|
| `SLACK_BOT_TOKEN` | Always |
| `SLACK_SIGNING_SECRET` | `config.slack.mode: events-http` (the default) |
| `SLACK_APP_TOKEN` | `config.slack.mode: socket` |
| `LLM_API_KEY` | The LLM endpoint wants a key |
| `config.llm.gateways.<name>.apiKeyEnv` (`LLM_…`) | `llm.chains` is set and a model in `llm.models` uses the gateway |
| `ONYX_API_KEY` | `config.onyx` |
| `JIRA_API_TOKEN`; `JIRA_EMAIL` with `jira.flavor: cloud` (the default) | `config.jira.baseUrl` |
| `CONFLUENCE_EMAIL`, `CONFLUENCE_WRITE_TOKEN` | `config.outbox.confluence` (routine reports, incident records). Missing, the bot starts and Confluence writes fail |
| `DATABASE_URL` (or `config.database.urlFromEnv`) | `config.database` |
| `config.redis.urlFromEnv`, e.g. `REDIS_URL` | `config.redis` |
| `GITLAB_TOKEN`, `GITLAB_WEBHOOK_SECRET` | `config.gitlab`. With `gitlab.via`: no `GITLAB_TOKEN` (Moose refuses it), and the webhook secret only if GitLab also posts to Moose directly |
| `GITLAB_PUBLISH_TOKEN` (another account than `GITLAB_TOKEN`'s) | `config.codeChanges`. With `gitlab.via`: refused here, it is the connector's |
| `GITHUB_APP_PRIVATE_KEY` (PEM), `GITHUB_WEBHOOK_SECRET` | `config.github` |
| `O2_AGENT_API_KEY` | `config.o2Gateway.enabled` |
| `config.jobsApi.callers.<name>.keyFromEnv` | `config.jobsApi.enabled`. Routines' Pods read the `job` caller's |
| `O2_ADMISSION_KEY` (or `config.admission.keyFromEnv`) | `config.admission.enabled` |
| `config.mcp.servers[].headersFromEnv` | The server's headers. Missing, that server is unavailable |
| `MCP_REQUESTER_SIGNING_KEY` (Ed25519 PKCS#8 PEM, not the peer relay's); `MCP_REQUESTER_NEXT_SIGNING_KEY` while rotating | An MCP server with `auth: requester` |
| `config.peers.<name>.keyFromEnv`, `nextKeyFromEnv` | The peer's `state` is not `off` |
| `PEER_RELAY_SIGNING_KEY` (or `config.peerRelay.signingKeyFromEnv`; Ed25519 PKCS#8 PEM), and `nextSigningKeyFromEnv` if set | Any peer's `state` is not `off` |
| `config.clusterReaders.clusters.<name>.keyFromEnv`, `nextKeyFromEnv` | `config.clusterReaders` |
| `config.actions.clusters.<name>.executor.keyFromEnv`, `nextKeyFromEnv` | The cluster has an `executor` |
| `config.connectors.<name>.keyFromEnv`, `nextKeyFromEnv` | `config.connectors` |
| `config.jobQueue.runners.<name>.keyFromEnv`, `nextKeyFromEnv` | `config.jobQueue.runners` |
| `config.tasksApi.callers.<name>.keyFromEnv`, `nextKeyFromEnv` | `config.tasksApi.callers` |
| `config.writeControls.apiKeys.<user>.keyFromEnv` | `config.writeControls.apiKeys` |
| `OTEL_EXPORTER_OTLP_HEADERS` | The trace collector wants authentication |

The keys of peers, cluster readers, executors, connectors, runners, task API callers and write-control users, and the webhook secrets, are at least 32 characters. Each caller's key differs from the others'. `DATABASE_MIGRATION_URL` does not go here: it has [its own Secret](database.md#configuration).

Credentials can instead (or in part) come from AWS Secrets Manager: set `AWS_SECRETS_MANAGER_SECRET_IDS` to comma-separated secret names/ARNs (or use the chart's `awsSecretsManager.enabled`, `secretIds`, `region`). Each secret's `SecretString` is a JSON object mapping env var names to string values; multiple secrets merge in listed order, and environment variables (the Kubernetes Secret, `extraEnv`, chart-set vars) win over them. The Pod needs AWS credentials with `secretsmanager:GetSecretValue` (for example IRSA through `serviceAccount.annotations` or Pod Identity); set `existingSecret: ""` to drop the Kubernetes Secret entirely. Routines' `fire` Pods never use the bot's secrets: with no Secret they read a secret of their own (`routinesJob.awsSecretsManager.secretIds`, JSON `{"MOOSE_JOB_KEY": "..."}`) as their own role (`routinesJob.serviceAccount.annotations`).

## Network egress

With `networkPolicy.egress` set, list everything the Pod calls (DNS to `networkPolicy.dns` is added):

| Destination | When |
|---|---|
| `slack.com`, `files.slack.com`, `hooks.slack.com` on 443 (API, files, replies to button clicks) | Always |
| `wss-*.slack.com` on 443 (`wss-primary`, `wss-backup`) | `config.slack.mode: socket` |
| The LLM gateways, Onyx, MCP servers, the OTLP collector, the hosts skill packs declare | As configured |
| `config.github.apiUrl` (default `api.github.com`) on 443 | `config.github` |
| `config.gitlab.baseUrl` | `config.gitlab` without `via` |
| `config.jira.baseUrl` | `config.jira` |
| `config.a2a.agents.<name>.url` | Agents of other teams that Moose asks itself |
| `config.outbox.confluence.baseUrl` | `config.outbox.confluence` |
| The database (5432), Redis | `config.database`, `config.redis` |
| `secretsmanager.<region>`, `sts.<region>` on 443 | AWS Secrets Manager, S3 artifacts |
| `<bucket>.s3.<region>` on 443 (`config.artifacts.s3.bucket`; `s3.<region>` if the name has dots) | S3 artifacts |
| `169.254.170.23` on 80 | EKS Pod Identity |

A NetworkPolicy matches addresses, not host names: for public hosts use your CNI's DNS-name policy, or allow their port by CIDR.

## What the chart renders

`deploy/helm/moose/ci/full-values.yaml` shows every optional part switched on:

- **O2 assistant** (`config.o2Gateway.enabled`) and **internal API** (`config.jobsApi.enabled`): a container and Service port `o2` (3001), never on the Ingress; the Service must stay ClusterIP. `networkPolicy.enabled` renders a policy that lets only `networkPolicy.o2Gateway` (OpenObserve's namespace by default) reach it, and only `networkPolicy.slack` (required) reach the Slack port. With the internal API it also lets in Pods labelled `app.kubernetes.io/component: <bot name>-job` of the namespace (routines' CronJob Pods) and `networkPolicy.jobsApi`, and `networkPolicy.metrics` (none by default) to scrape `/metrics` on the same port; the top-level `routines` value is rendered into the config, and each routine into a CronJob (`fire <name>`, suspended while `enabled: false`; labels `app.kubernetes.io/component: <bot name>-job` and `<bot name>.moose.io/routine: <name>` on the CronJob, Job and Pod; service account `<bot name>-job-fire` without a token; only the job caller's key from the Secret; `podFailurePolicy` fails the Job on exit 2 and ignores evictions). `networkPolicy.egress` also restricts the Pod's egress, which is what bounds the executor's proxy: see [Network egress](#network-egress).
- **Skill packs** (`skillPacks.configMap`, `skillPacks.items`): a ConfigMap made outside the chart, mounted read-only at `/etc/moose/skills` (and at `/skills` in the executor); the chart sets `config.skillPacks.dir`. Packs are read at startup: `helm upgrade` rolls the Pod when the ConfigMap's data changed; with `helm template` or a GitOps tool, bump `skillPacks.revision` instead. Listing `config.skillPacks.packs` or `refs` without a ConfigMap and `items` fails the render.
- **Service catalog** (`catalog.configMap`): a ConfigMap made outside the chart whose keys are the catalog's `*.yaml` files, mounted read-only at `/etc/moose/catalog`; the chart sets `config.catalog.path`. A changed ConfigMap is picked up without a restart.
- **Executor sidecar** (`executor.enabled`, executor/README.md "Deploy as a sidecar"): a native sidecar (init container with `restartPolicy: Always`), so its socket is up before Moose starts and it keeps serving while agent runs drain on shutdown; its own image, non-root, read-only root filesystem, without the Moose Secret or a service account token (the Pod's token is mounted into the moose container only, and EKS credential injection skips the sidecar). The Pod runs with `hostUsers: false` (Kubernetes 1.33+ with user namespaces on the nodes); the sidecar has `seccompProfile: Unconfined`, `procMount: Unmasked` and `EXECUTOR_REQUIRE_PROCFS=1`, so a Pod missing any of them refuses executions rather than running a weaker sandbox. The socket is shared on an `emptyDir` at `/run/executor` (`fsGroup` 65532); the chart sets `config.sandbox` to the local backend, with `maxConcurrency` from `executor.maxConcurrency`. `executor.maxConcurrency` x `executor.maxMemMib` + 256Mi must fit the sidecar's memory limit (the chart refuses to render otherwise); a command that declares no `mem` gets `executor.defaultMemMib` (default `min(512, maxMemMib)`, never above `maxMemMib`), and per-call directories are bounded by `executor.tmpSizeLimit`. Execution credentials (`executor.credentialsSecret`) are mounted at `/etc/executor/credentials`, outside the directory Moose shares with it.
- **PostgreSQL** (`config.database`, `databaseMigration`): process state, with migrations in a hook Job under their own account; unset, everything else runs without it. Setup, failure behaviour, backup and restore: [docs/database.md](database.md). In a thread, `session merge`, `session undo` and `session delete` [manage its session](database.md#sessions).
- **Extra files** (`extraVolumes`, `extraVolumeMounts`): more volumes for the Pod, mounted into the moose container only (not the executor sidecar, the migration Job or the routines' Pods), e.g. a ConfigMap or Secret an extension reads.
- **Extensions** (`peerRelay.extensionPaths`, docs/design/026-extensions.md): path prefixes an extension in the image serves on the relay port, each matching `^/[a-z][a-z0-9-]*/v[0-9]+/$` (e.g. `/example/v1/`). When not empty the relay port opens (container and Service port, `networkPolicy.peerRelay` required) and each path is added to the relay Ingress. `/peers/v1/` is listed when a `config.peers` entry is not off or when it is named here, never twice.
- **Replicas**: `replicaCount` above 1 needs `config.redis` (docs/design/004-shared-state.md), or the chart refuses to render. `podDisruptionBudget.enabled` adds a PodDisruptionBudget (`minAvailable`, default 1), which must be below `replicaCount`.
- **Rollout**: `maxSurge: 1`, `maxUnavailable: 0`. `terminationGracePeriodSeconds` defaults to `config.agent.drainSec` + 20 (660) with agent runs (the O2 entry, the internal API, an agent route in `config.routes`, another team's agent in `mode: delegate`, or a path in `peerRelay.extensionPaths`) and 30 without; a set value must be at least `drainSec` + 15, or the chart refuses to render.
- **Traces**: `otel.endpoint`, `otel.serviceName`, `otel.resourceAttributes` set the standard `OTEL_*` variables; `config.telemetry.captureContent` decides whether content is recorded.
