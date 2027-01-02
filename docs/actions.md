# Production actions

Moose can propose restarting a Deployment, record who approved it, and have an **executor** in the target cluster do it.
Moose holds no write credential of any cluster. Without an executor, an approved action waits and expires.

A model can only propose. Code picks the cluster, a person approves, and every step is written to an audit log.

## Configure

```yaml
config:
  actions:                 # off without clusters; needs database and catalog.path
    clusters:
      prod-1: { environment: production, namespaces: [payments], executor: { keyFromEnv: PROD_1_EXECUTOR_KEY } }
      stage-1: { environment: staging, namespaces: [payments] }
    ttlMinutes: 240        # how long a proposal and its approval last
    verify: { enabled: true, settleMinutes: 10, recheckMinutes: 30 }   # off by default; see "After a restart"
```

- A cluster and namespace not listed here takes no proposal.
- If the catalog does not load, `restart` and the buttons answer that actions are unavailable, and an error is logged.
- Approvers are the `owners` and `oncall.slack` of the service in the [catalog](design/022-service-catalog.md): the
  service named like the Deployment if it runs there, else the namespace's. A schedule URL alone names nobody, and a
  service with no one in Slack takes no proposal.
- A Slack user group there needs the `usergroups:read` scope. If it cannot be read, its members cannot approve.
- Approvers click in Slack, so `slack.allowedUsers` and `slack.allowedChannels` apply to them, triage channels included.
- `writeControls.sre` reads the audit log; `writeControls.onCall` exempts from a freeze.

## Approvers per route

A route may name who approves what it proposes. The built-in routes `triage` and `action` (a typed `restart`) propose a
restart with or without an entry:

```yaml
config:
  routes:
    triage:
      actions:
        restart_deployment: { approvers: [U0123456789, S0123456789] }   # Slack users or user groups
```

- **In production** (the cluster's `environment` is `production`) the list only narrows: a person must be listed **and**
  be an owner or on-call of the service. It never adds anyone. Outside production the list replaces them.
- The card mentions the listed people. Without a list it says "an owner or on-call" of the service, as above.
- The list is read when someone answers and again when the action runs, for the route that proposed it.
- A restart can also be typed, so narrow `action` as well as `triage` for a list that holds for every restart.
- Upgrade every Pod before you add `actions`: the version before refuses to start with it.
- **Cancel** works once every Pod runs this version. During a rollout Slack may hand the click to an old Pod, which drops
  it without a reply, and the action can still run: check that the card says it is void.

## Other action types

The module takes any registered type (`src/actions/types.ts`: parameters, card, approvers, and who runs it: the bot, or
nobody when only the answer matters). Beside the restart the release registers `create_ticket`, for agents only
([Creating a ticket](#creating-a-ticket)). For a type a route may list:

- An agent route lists it under `actions` with its approvers; it must set `allowedChannels`, not be `ephemeral`, and no
  other route of those channels may list the same type. Startup refuses anything else, an unknown type, and a type
  without approvers of its own that names none.
- The same checks, card and audit log apply. A production action the bot runs is held by either stop level; any other
  only by `stop writes`. A freeze holds neither.
- A type may take a reaction: 👍 or ✅ on the card approves, for a pending action, from someone who may approve. A
  refused reaction is recorded once and never counts later; that person uses the button. This needs the Slack scope
  `reactions:read` and the event `reaction_added` (`deploy/slack-app-manifest.yaml`; reinstall the app). A restart
  takes no reactions. Without a registered type that takes them, Moose does not listen for reactions, and the scope and
  event are not needed.
- A type whose approver is fixed, such as a question for its requester, is one action per approver: the same question
  from someone else gets its own card.
- `action resolve` and `action log` work with registered types and no `actions.clusters`. An SRE may resolve an
  `unknown` result when the approvers cannot: a user group cannot be read, nobody is named, or no one is in both the
  route's list and the service's owners and on-call.
- A shutting-down Pod waits 20 s for the action it runs; one that takes longer is left `unknown`.
- The bot runs an approved action once. A Pod that dies or an error while it runs leaves `unknown`, for
  `action resolve`.

## Creating a ticket

An agent with `actions.create_ticket` ([agents.md](agents.md), [design 034](design/034-platform-boundaries.md) §5) proposes a Jira issue with the tool `propose_ticket`. Without it, which is the default, Moose files nothing on its own.

```yaml
database: { urlFromEnv: DATABASE_URL }
inbox: { triage: true }
jira: { baseUrl: https://jira.example.com, projects: [OPS] }     # and JIRA_API_TOKEN, on Cloud JIRA_EMAIL
mcp: { servers: [{ name: alerts, url: "https://o2.example.com/mcp", allowTools: [SearchSQL] }] }   # one server for each org
triage: { platforms: [{ baseUrl: https://o2.example.com, orgs: { default: alerts } }] }   # alerts from elsewhere start no such agent
agents:
  noisy-rules:
    description: Files a ticket for a rule that fires on nothing
    on: [{ event: alert.posted, channels: [C0123456789] }]       # channels is required
    packs: [noisy-rules]
    actions:
      create_ticket:
        mode: shadow                    # default; ask, auto
        project: OPS                    # one of jira.projects
        labels: [alert-rule]
        approvers: [S0123456789]        # Slack users or user groups; required for ask
        # about: noisy-rules            # agents with the same one share tickets; default the agent's name
        # key: { rules: [{ id: disk, orgs: [default], names: ["Disk {rule} warning", "Disk {rule} critical"] }] }
        # again: { fixedResolutions: [Done], declinedDays: 90 }
        # maxPerDay: 1
        # requires: [{ pack: noisy-rules, digest: "sha256:<64 hex digits>", argv: [replay, check] }]
```

A model gives the summary (at most 200 characters) and the description (2,000). Code gives the rest from the agent definition and the event: project, labels and the key, which is `about` (default the agent) with the rule of `key.rules`, else the alert's platform, org and name.

| `mode` | |
|---|---|
| `shadow` (default) | checked and recorded; no card, no write |
| `ask` | a card for the action's `approvers`, then as `auto` |
| `auto` | queued without a person |

- `requires` names a pack, its digest and the start of a command's arguments. The latest such command of the run must have exited with 0 and printed `{"check":"passed","event":"<event id>"}` as its last line; output that was cut does not count, and a command that a lost Pod cut off counts as failed. It needs `workspace: command`, `sandbox.dataFiles` (the command reads the event from `event.json`), the pack in the agent's `packs` and `argv[0]` in its `sandbox.tools`.
- The digest is in the log line `skill packs loaded`, and in the pack's directory `find -L . -type f ! -path '*/..*' | sed 's|^\./||' | LC_ALL=C sort | xargs sha256sum | sha256sum` gives the same after `sha256:`, if no file name has a space. With another digest the agent is off and its events wait; review the pack, then change the configuration. A pack changed under a running Pod meets no `requires`. An executor with its own copy of the packs is not covered.
- Code files a ticket only for an alert of a platform and org in `triage.platforms`, and only while the triage conclusion that started the run still holds and nobody rated it as wrong: checked when it is proposed, again after an approval and when it is queued. A run started by a `triage again` on a thread without an alert names no alert, and files nothing.
- One proposal a run, and one per agent, event and key: a retried run gets the first one back, whatever its words, with no second card, unless that one was voided or failed.
- A proposal refused because the conclusion no longer holds leaves the wait open: a newer conclusion that matches starts the agent again. Any other refusal (a stop, `requires`, the text) ends it as an answer does, and `triage again` with the same conclusion does not start it again.
- An event without an alert, such as `run.completed` of a route or a mention, names nothing a ticket could be about: every proposal is refused. The start does not refuse such a subscription.
- `mode` is about the ticket alone: with `reply: thread` the agent still answers.
- `moose_actions_total{type,mode,outcome}` counts the proposals: `proposed`, `existing`, `refused`. The log says why one was refused (`ticket proposal refused`).
- One key gets one issue. While it is open, a further proposal adds a comment, at most one a day. Closed with a resolution of `again.fixedResolutions` over a day ago: a new issue that names the old one. Closed otherwise, gone or not visible (Jira answers 404, or 403 while it still answers who Moose is): nothing for `again.declinedDays` (90).
- `maxPerDay` (default 1) counts the issues the agent asked for in the last 24 hours and those that wait; one it only joined counts for the agent that asked.
- A `writes` stop holds an `auto` ticket until the resume, and an unreadable Jira until it answers: it does not expire. It is tried less often the longer it waits, so it may follow the resume by up to 15 minutes. An approved `ask` is tried each minute until it expires. To drop held ones that are still `approved`, an approved `ask` too, set the mode to `shadow`, restart, then resume. What is already `waiting` for Jira, issues and comments, is still filed: the mode is not read again.
- A `writes` stop voids an approval given before it. What is already waiting for Jira, issues and comments, is held.
- A stop scoped to `action=create_ticket` or `action=ticket` is the same stop: it holds all of the above and every other Jira write.
- A change freeze holds no ticket, and nor does `stop actions` (the default level): its reply says so. Use `stop writes`.
- The issue is created by [`src/tickets/`](design/032-ticket-driven-fixes.md), which finds it again after a lost answer. A comment goes through the reply outbox; one that fails is logged there and not reported to the thread.

## Propose

- In a channel: `@bot restart [cluster=<name>] namespace=<name> deployment=<name> [reason=<text>]`.
- A triage's full run may propose one (`propose_restart`), with the evidence it rests on, at least one item of it
  observed by Moose itself (another team's agent's answer is not enough). It cannot choose the cluster.
- The same proposal asked again in a thread is the same action until it ends (or expires). A card that Slack does not
  take, or that cannot be recorded, voids its action: ask again.

The cluster is the one typed, else the alert's `cluster` label, else the only one the catalog lists for it. When these
are missing or disagree, the reply names the choices and no proposal is made.

## The card

One action, one cluster, with the environment in its header. It shows the requester, the reason, the evidence, the
expiry and a hash of the parameters. The parameters cannot change after creation (the database refuses it), and a
click carries their hash.

- **Approve**: an owner or on-call (see "Approvers per route"), the requester included when they are one; the audit
  log marks that. Identity is the signed click event's.
- **Reject**, and **Cancel** on an approved action that has not run: someone who may approve, or the requester.
- An action on the same Deployment that runs first (running, unknown, or approved earlier) is named on the card.
- The reason and evidence are quoted on one line: text a model or a person wrote cannot pose as the card's own.
- An expired proposal or approval is recorded and its card rewritten within a minute.
- A void or failed card says why.
- A `stop` voids every proposal and approval made before it, resumed or not.
- During a change freeze an approved action is held until the freeze ends, or someone on call other than the requester
  types `action exempt <id> reason=<text>`.

## Version and approver, checked again

**The version** is the Deployment's Pod template, hashed, without the annotation a restart sets. A scale or a restart
leaves it; a new image, or any other edit of the template, changes it. Moose holds no Kubernetes credential, so the
executor records it: it asks Moose every few seconds for new proposals, reads each Deployment and reports the hash
(`recorded` in the audit log). Just before the write it compares again. If the template changed, nothing is written and
the action is `void`: propose it again.

The version is recorded once, within 2 minutes of the proposal; later, a rollout in between would pass for the proposed
version. A rollout between the proposal and the recording, seconds as a rule and up to 2 minutes, is not seen.

An action with no version by then (the executor was away, refused the target or could not read the Deployment, or the
action is older than this check) is still claimed, as `unrecorded`: the executor makes its other checks, so that a
refusal or an unreadable Deployment is named as such (`failed`), and if all pass it changes nothing and the action is
`void`. Either way the card says why: propose it again.

**The approver** must still be an owner or on-call when the action is claimed, as the catalog and the user group have
it then; a rotation that ends their on-call voids an approval not yet run. If the group cannot be read, or Slack takes
over 3 s, the action waits and nothing is voided: its card says it was held, and the audit log has `held`.

**Upgrades.** Bot and executor deploy separately; neither order stops restarts.

| Pair | What happens |
|---|---|
| Executor older than the bot | It records and checks no version: restarts run as before, and the audit log's `claimed` entry says so. An action that already has a version (the executor was rolled back) is voided; its next proposal records none |
| Bot older than the executor | No version is recorded or compared. The executor asks for proposals again every 30 s |

Restarts proposed before the migration, or by a Pod of the version before during the rollout, belong to the route
`triage` if they carry evidence and `action` otherwise.

Run the database migration and upgrade the bot first, then the executors: the version check starts with the second.
Actions then more than 2 minutes old change nothing and are voided when claimed.

## Audit log

`action log [<id>] [user=<mention>] [cluster=<name>] [service=<name>]`, for `writeControls.sre`: the latest 30 entries.
`action_audit` in the database holds them all, with parameters and evidence, and the app account cannot change them.
An extension can copy it elsewhere without missing an entry ([design 026](design/026-extensions.md) §5).
A step whose entry cannot be written does not happen.

## The executor

One per cluster, from the same image (`node dist/index.js action-executor`), installed by that cluster's GitOps with the
chart `deploy/helm/action-executor`. It opens no port, has no model, runs no command and never reads the bot's
configuration. It dials out to Moose on the relay port and takes one approved action at a time.

To add one:

1. Make a key (`openssl rand -hex 32`), different from every other key, the cluster reader's included. Put it in the
   bot's Secret as the env var named by `actions.clusters.<name>.executor.keyFromEnv`, and in a Secret of the cluster as
   `MOOSE_EXECUTOR_KEY`. `nextKeyFromEnv` takes a second key during a rotation.
2. Make the edge route `/executors/v1/` to the relay port (the chart's relay Ingress does).
3. Install the chart with `cluster` (the name in `actions.clusters`), `namespaces`, the image, `moose.url` and
   `moose.existingSecret`.

| Route | Does |
|---|---|
| `POST /executors/v1/claim` | `{checksVersion: true}` → `{action}`, or `{action: null}`: the first approved action of the key's cluster that is not expired, stopped or frozen, has the approved parameters, an approver who still may approve, a recorded version (or none, past 2 minutes) and a free target. It is `executing` from then on and handed out to nobody again. 503, and nothing claimed, when the write controls or the database cannot be read |
| `POST /executors/v1/versions` | `{inspect: [{id, namespace, name}]}`: the cluster's proposals whose version is awaited |
| `POST /executors/v1/versions/{id}` | `{version}`, 64 hex digits; 404 when the key's cluster is not asked for it |
| `POST /executors/v1/results/{id}` | `{outcome: succeeded\|failed\|unknown, detail?}`; 404 when the key's cluster is not running it |

The executor sends a result again until Moose answers 200, 400 or 404, or the lease below ends; a rate limit, a key
being rotated or a server error is retried, as long as `Retry-After` asks.

The key names the cluster; no request can name another one.

Moose checks the stop switch, change freezes, expiry, the parameter hash, the target lock and the approver's right when
the executor claims an action. **A `stop` or a freeze that starts after the claim does not cancel that restart**: nothing asks Moose again.

Before writing, the executor checks by its own configuration and refuses (`failed`, nothing changed):

- an action for another cluster, of a type outside `actions`, in a namespace outside `namespaces`, or whose parameters
  do not match the approval's hash, or an expired one;
- a protected target, listed or not: its own and `protectedNamespaces`, `kube-*` system namespaces, the service mesh (Istio,
  Linkerd, Consul, Kuma), Moose, OpenObserve and ingress gateways, by namespace, Deployment name and `app.kubernetes.io/*` labels
  (`src/action-executor/checks.ts`);
- a Deployment that is paused, scaled to zero, being deleted, or restarted after the approval;
- a Deployment whose Pod template changed since the proposal (the action becomes `void`);
- anything claimed while it is stopping.

Then it sets the annotation `kubectl rollout restart` sets and watches the rollout, `rolloutSeconds` at most:

| Result | When |
|---|---|
| `succeeded` | every replica runs the new template and is available |
| `failed` | refused above or by the API server (4xx), the Deployment's progress deadline passed, or the rollout was still unfinished after `rolloutSeconds` |
| `unknown` | the connection was lost or the server failed during the write or the watch, or the executor stopped first |

`unknown` keeps the target locked until a person resolves it. So does an executor that goes silent: 10 minutes after the
claim with no result, Moose records `unknown` itself and never hands the action out again.

The executor reads only Deployments it would restart, for their version as for a restart.

Permissions: a Role in each listed namespace with `get` and `patch` on Deployments, nothing else
(`test/action-executor-chart.test.ts`). RBAC cannot limit which fields a patch changes: whoever takes over the executor's
ServiceAccount can change any Deployment in those namespaces, so list only the ones it is for.

## After a restart

With `actions.verify.enabled`, Moose checks each restart twice and says what it found in the card's thread. Code judges;
no model is asked, and nothing is proposed or run again.

- The first check is `settleMinutes` after the executor's result, or at once for a rollout that failed. It names the
  approver and says when the next one is.
- The second is `recheckMinutes` after the result. A message is posted only when the cluster or the alert changed; one
  that turned bad names the service's on-call (else its owners), unless the first already said "Not recovered" and only
  learned what it could not tell then. Both checks are in the audit log (`verified`,
  `rechecked`, by `moose`), so `action log <id>` shows the whole timeline.
- A restart that was refused before any write is not checked. One with an `unknown` result is, and still needs
  `action resolve`. A result more than a day old is not checked.

| Checked | From | Bad when |
|---|---|---|
| Cluster | the cluster's [reader](design/020-cluster-reader.md) (`clusterReaders.clusters.<name>`, the same name as in `actions.clusters`): the rollout and the Deployment's Pods | the rollout is not complete or a Pod is not ready (evicted and Job Pods aside); those Pods are listed |
| Alert | the O2 MCP server of the alert's org (`triage.platforms`): `GetAlert`, then the rule's PromQL (`PrometheusRangeQuery`) or logs SQL (`SearchSQL`), over what passed since the restart, at most the rule's period (60 min) | the rule is past its threshold |

Recovered means both are good. Whatever cannot be read or judged is "cannot tell", never healthy: no reader, no alert
(a typed `restart` outside an O2 alert's thread, a text alert, a triaged request), a rule with custom conditions, VRL or
a non-logs SQL, no data, or a rule that looks back further than the time since the restart. A PromQL rule also reads
back by its ranges, offsets and the engine's lookback delta (5 min, Prometheus's default): only steps that read nothing
from before the restart are judged, so keep `settleMinutes` above 5 for PromQL. So are:

- a rule the tool guard redacted, or an alert with a redacted group label;
- a PromQL rule that needs more than one series to fire (its trigger threshold), since Moose does not count them;
- one group of a SQL rule with some rows of its own, but not enough to pass the threshold, or none under the rule's own
  `LIMIT`;
- groups of a SQL rule beyond the first 10 of a burst, unless all 10 fire or a firing one names the Deployment;
- a burst where only some groups still fire and none names the Deployment. Groups whose `namespace`, `cluster` or
  `deployment` label (or its `k8s_…_name` form) names something else are left out, unless every group does.

The server needs
`tools_call` and `PrometheusRangeQuery` / `SearchSQL` in `allowTools`, and `GetAlert` in `innerAllow`.

The alert is re-evaluated, not read from O2's alert state: O2 writes no evaluation while an alert is silenced.
