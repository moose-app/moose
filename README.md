# Moose

Moose is a self-hosted agent teammate for Slack: mention it (`@moose …`) or DM it to save a thread to your knowledge base, answer questions from it, triage alerts and follow work up. The code, Helm chart, config file and metrics are named `moose`; the name you mention is configuration.

Code, not the model, writes to the knowledge base and Jira, behind allowlists and redaction; Jira tickets and restarts wait for a person's click.

```mermaid
flowchart LR
  in["Slack, GitLab, GitHub,<br>OpenObserve, schedules"] --> route["pick a route"]
  route --> skill["code skill<br>(code drives)"]
  route --> run["agent run<br>(model picks tools)"]
  skill --> out["reply, draft, approval card"]
  run --> out
```

## What you can ask it

"On" means it works with just Slack, an LLM and an [Onyx](https://github.com/onyx-dot-app/onyx) knowledge base.

| You type or do | Moose | Default, and what it needs |
|---|---|---|
| `@moose record the knowledge` in a thread | Summarizes the thread into Onyx, with Undo | On |
| `@moose save these files` | Indexes the PDF, Office and text files shared there | On; `files:read` scope |
| `@moose <question>`, or DM it | Answers from the knowledge base, with citations | On |
| `@moose create a ticket` (`建单`) | Drafts a Jira ticket from the thread; created when you click **Create** | Off: `jira.baseUrl` |
| `@moose who owns payment-api` | Team, on-call, channels and repositories | Off: a [service catalog](config/catalog.example.yaml) |
| An OpenObserve alert in a triage channel | Investigates it and replies in its thread with cause and evidence | Off: [`triage`](docs/openobserve.md), MCP server, skill pack |
| `@moose restart namespace=… deployment=…` | Posts an approval card; a restart runs once an owner approves | Off: [actions](docs/actions.md), database, catalog, executor in the cluster |
| `@moose fix …` (SREs) | Opens a draft merge request; never merges | Off: [code changes](docs/code-changes.md), GitLab, database, coding runner |
| `@moose review` on a merge or pull request | Comments on the diff; never approves | Off: [code review](docs/code-review.md), GitLab or [GitHub](docs/github.md), database, review runner |
| `@moose ask <question>` on a merge or pull request | Answers about the change | Off: [`review.commands`](docs/code-review.md#asking-about-a-change), and a command runner |
| `@moose improve` on a merge or pull request | Posts one-click suggestions | Off: [`review.commands`](docs/code-review.md#asking-for-suggestions), and the review runner |
| `stop` / `resume` (SREs) | Stops Moose's writes | Off: [write controls](docs/write-controls.md), database |
| `tasks`, `handover`, `write this up`, `session …`, `identity …` | Follows tasks up, hands them over, drafts incident records | Off: [database](docs/database.md); handover and incident records have their own switch |
| A request of your own | An agent run with your skill packs and MCP tools | Off: [`routes`](docs/slack-requests.md#routing) |

Outside Slack, all off by default: an [assistant in OpenObserve's panel](docs/openobserve.md), [scheduled routines](docs/routines.md), [alert admission](docs/design/013-alert-admission.md) (which alerts get sent) and a [web console](console/README.md) of tasks.

## Get started

Needs Node 24+, a Slack app and an OpenAI-compatible LLM endpoint; Onyx for the knowledge base.

```sh
npm ci
export SLACK_BOT_TOKEN=xoxb-... SLACK_SIGNING_SECRET=... LLM_API_KEY=...
export LLM_MODEL=gpt-4o-mini MOOSE_CONFIG=config/moose.yaml
printf 'bot: { name: moose }\n' > config/moose.yaml
npm run dev   # :3000, POST /slack/events, GET /healthz
```

Slack needs a public URL for `/slack/events`, or use socket mode, which needs none. **[docs/getting-started.md](docs/getting-started.md)** walks through the Slack app, the first answer, Helm and turning features on.

## Documentation

| Read | For |
|---|---|
| [Getting started](docs/getting-started.md) | Setup, local run, Helm, optional features |
| [How it works](docs/how-it-works.html), [architecture](docs/architecture.html) | Flows, terms, guards, adding a skill pack (open in a browser) |
| [Slack requests](docs/slack-requests.md) | Files and questions, routing, Jira tickets, service catalog |
| [OpenObserve](docs/openobserve.md), [GitLab](docs/gitlab.md), [GitHub](docs/github.md), [routines](docs/routines.md), [agents on events](docs/agents.md) | The other ways in |
| [Agent runs](docs/agent-runs.md), [LLM](docs/llm.md) | MCP tools, sandbox, team agents over A2A, clusters; gateways and traces |
| [Deployment](docs/deployment.md), [database](docs/database.md) | CI, chart, secrets, PostgreSQL |
| [Design](docs/design) | Architecture and decisions |

## Development

`npm run format:check && npm run lint && npm run typecheck && npm test && npm run build` (lint needs `npm ci` in `console/` too). Run `make hooks` once after cloning: the pre-commit hook formats staged TypeScript, JavaScript and CSS with oxfmt (a partially staged file is only checked) and runs `gitleaks` on staged changes, blocking commits with secrets (each step skips with a warning if its tool is missing). CI re-scans the history; config: `.gitleaks.toml`. Conventions: [AGENTS.md](AGENTS.md).

## License

[Apache License 2.0](LICENSE)
