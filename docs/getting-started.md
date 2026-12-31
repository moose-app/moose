# Getting started

From a clone to a first answer in Slack. The fastest path is socket mode: Moose connects out to Slack, so you need no public URL.

## Prerequisites

- Node 24 or later.
- A Slack workspace where you can create and install an app.
- An OpenAI-compatible LLM endpoint (OpenAI, LiteLLM, vLLM, …) and its key, if it needs one.
- For the knowledge base: an [Onyx](https://github.com/onyx-dot-app/onyx) instance and an API key that can ingest and search (`READ_SEARCH`). Only the features that use it need it (saving and asking the knowledge base, incident records); the rest works without.

## 1. Create the Slack app

1. Take [`deploy/slack-app-manifest.yaml`](../deploy/slack-app-manifest.yaml). For socket mode, set `socket_mode_enabled: true` and delete both `request_url` lines.
2. At <https://api.slack.com/apps> choose **Create New App → From a manifest** and paste it.
3. Under **Basic Information → App-Level Tokens**, make a token with the `connections:write` scope (`xapp-…`).
4. Install the app to the workspace and copy the **Bot User OAuth Token** (`xoxb-…`).

## 2. Configure

Secrets come from env vars, everything else from the YAML file named by `MOOSE_CONFIG`. `config/moose.yaml` is git-ignored.

```sh
git clone https://github.com/<owner>/<repo>.git && cd <repo>
npm ci
cat > config/moose.yaml <<'YAML'
bot: { name: moose }
slack: { mode: socket }
llm:
  baseUrl: https://llm.example.com/v1   # your endpoint
  model: <model id>
onyx:
  baseUrl: https://onyx.example.com     # delete the onyx block if you have none
YAML
export MOOSE_CONFIG=config/moose.yaml
export SLACK_BOT_TOKEN=xoxb-... SLACK_APP_TOKEN=xapp-...
export LLM_API_KEY=...        # if the endpoint needs one
export ONYX_API_KEY=...       # with onyx
```

Every key, with its default, is in [`config/moose.example.yaml`](../config/moose.example.yaml). The bot does not read `.env` files.

## 3. Run

```sh
npm run dev
```

The log ends with `moose started`, and `curl localhost:3000/healthz` answers `ok`. In socket mode `/healthz` is green even while the Slack connection is down, so watch for `slack socket` warnings.

## 4. First answer

1. In a public channel, `/invite @moose`, then send `@moose` with nothing else: it replies with what it can do. This needs no LLM.
2. With Onyx: in a thread, `@moose record the knowledge`. It replies with a summary and an Undo button.
3. Then ask about it: `@moose <question>`, or DM the bot. The answer cites its sources.

No Onyx yet? Add `catalog: { path: config/catalog.example.yaml }` to the config, restart and ask `@moose who owns payment-api` (the data is made up). An `llm.model` must still be set.

Nothing back? A 🚫 reaction means `slack.allowedChannels` or `slack.allowedUsers` excludes you. Otherwise look at the log.

## Events over HTTP instead

The default `slack.mode: events-http` takes events at `POST /slack/events` on port 3000. Keep both `request_url` lines in the manifest, point them at a public HTTPS URL for that path (locally, a tunnel such as ngrok or cloudflared), leave socket mode off, and set `SLACK_SIGNING_SECRET` (**Basic Information**) in place of `SLACK_APP_TOKEN`.

## Socket mode behavior

Startup does not wait for Slack: the socket connects in the background and reconnects with backoff (1 s doubling to 60 s). `reconnecting` and unexpected `disconnected` are warnings; Slack's routine `refresh_requested` is info. A token Slack refuses for good (`invalid_auth`, `token_revoked`, `missing_scope`, …) is not retried: the process drains and exits 1, so a Pod restarts visibly.

## Deploy with Helm

You need an image. The [Build Image workflow](deployment.md) of your fork pushes one to `ghcr.io/<owner>/<repo>` (run it by hand, or push to `main`); make the package public or set `imagePullSecrets`.

```sh
kubectl create namespace moose
kubectl -n moose create secret generic moose-secrets \
  --from-literal=SLACK_BOT_TOKEN=xoxb-... --from-literal=SLACK_APP_TOKEN=xapp-... \
  --from-literal=LLM_API_KEY=... --from-literal=ONYX_API_KEY=...
```

`my-values.yaml`:

```yaml
image: { repository: ghcr.io/<owner>/<repo>, tag: <tag> }
config:
  slack: { mode: socket }
  llm: { baseUrl: https://llm.example.com/v1, model: <model id> }
  onyx: { baseUrl: https://onyx.example.com }   # none: onyx: { baseUrl: null }
```

```sh
helm upgrade --install moose deploy/helm/moose -n moose -f my-values.yaml
kubectl -n moose logs deploy/moose -f
```

A Pod in `CrashLoopBackOff` usually refused its config: find it with `kubectl -n moose get pods`, run `kubectl -n moose logs <pod> -c moose --previous`, then look for `env var`, `at least 32 characters` or `needs …` ([what to do](deployment.md#a-pod-that-does-not-start)). Which Secret keys each feature needs: [the Secret](deployment.md#the-secret).

For events over HTTP, leave `config.slack.mode` out, put `SLACK_SIGNING_SECRET` in the Secret and set `ingress: { enabled: true, host: moose.example.com }` (plus `className` and `tls` for your controller); the manifest's `request_url` is `https://<host>/slack/events`.

The config under `config:` is the same as the local file. More on the chart (AWS Secrets Manager, network policies, replicas): [deployment.md](deployment.md).

## Turn on optional features

Each is off until configured. In Helm, config keys go under `config:`, except `routines`, which is a top-level value, and env vars go in the `moose-secrets` Secret, except `DATABASE_MIGRATION_URL`.

| Feature | Turn on with | Also needs | Guide |
|---|---|---|---|
| Jira tickets | `jira.baseUrl`, `jira.projects` | `JIRA_API_TOKEN`; `JIRA_EMAIL` on Cloud | [Slack requests](slack-requests.md#jira-tickets-ticket-create) |
| Service owners | `catalog.path` (chart: `catalog.configMap`) | A catalog file | [Slack requests](slack-requests.md#service-catalog-service-owner) |
| Your own routes | `routes.<name>`, `skillPacks`, `mcp.servers` | Skill packs | [Routing](slack-requests.md#routing), [how it works](how-it-works.html) |
| OpenObserve panel | `o2Gateway.enabled`, `o2Gateway.orgs` | `O2_AGENT_API_KEY`, MCP server | [OpenObserve](openobserve.md) |
| Alert triage | `triage.enabled`, `channels`, `platforms` | `agent.entries.triage`; `o2Gateway` or `jobsApi` | [OpenObserve](openobserve.md) |
| Faulty alert rules (shadow: only recorded) | `ruleTickets.mode`, `project`, `channels` | `triage.enabled`; `database` | [OpenObserve](openobserve.md#faulty-alert-rules-shadow) |
| Routines | `jobsApi.enabled`, `outbox`, `artifacts.s3`, `routines` (chart: top-level, not under `config:`) | A key per caller, S3 | [Routines](routines.md) |
| Alert admission | `admission.enabled` | `jobsApi`, `O2_ADMISSION_KEY` | [Design 013](design/013-alert-admission.md) |
| Sandboxed commands | chart `executor.enabled` (sets `sandbox`) | The executor image | [Agent runs](agent-runs.md#command-execution-agent-runs), [executor](../executor/README.md) |
| Team agents, cluster reads | `a2a.agents`, `clusterReaders` | An A2A agent's URL (optional token); the relay port; a reader per cluster | [Agent runs](agent-runs.md) |
| PostgreSQL features | `database.urlFromEnv`, chart `databaseMigration.enabled: true` | `DATABASE_URL`; `DATABASE_MIGRATION_URL` in a separate Secret named by `databaseMigration.existingSecret`, never `moose-secrets` | [Database](database.md) |
| Write controls | `writeControls.sre`, `notifyChannel` | Database; two SREs | [Write controls](write-controls.md) |
| Restarts with approval | `actions.clusters` | Database, catalog, executor chart | [Actions](actions.md) |
| GitLab comments | `gitlab` | Database, `GITLAB_TOKEN`, `GITLAB_WEBHOOK_SECRET` | [GitLab](gitlab.md) |
| GitHub comments | `github` | Database, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET` | [GitHub](github.md) |
| Code review | `review.mode` (default `off`), `review.projects` | GitLab or GitHub comments, a `jobQueue` runner of kind `review` | [Review](code-review.md) |
| Code changes | `codeChanges`, `writeControls.sre` (two people) and `notifyChannel` | GitLab comments, `GITLAB_PUBLISH_TOKEN`, a runner of kind `code` | [Changes](code-changes.md) |
| LLM traces | `OTEL_EXPORTER_OTLP_*` (chart `otel.endpoint`) | A collector or backend | [LLM](llm.md#llm-traces-openobserve--langfuse) |
| Web console | `tasksApi.callers` | Database, console chart | [Console](../console/README.md) |

To switch a knowledge skill off: `skills.disabled: [kb-ask]` or `MOOSE_DISABLED_SKILLS=kb-ask`.
