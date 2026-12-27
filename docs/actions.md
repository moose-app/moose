# Production actions: proposals and approval

Moose can propose restarting a Deployment and record who approved it. **It runs nothing**: an approved action waits for
an executor in the target cluster, which does not exist yet, and expires.

A model can only propose. Code picks the cluster, a person approves, and every step is written to an audit log.

## Configure

```yaml
config:
  actions:                 # off without clusters; needs database and catalog.path
    clusters:
      prod-1: { environment: production, namespaces: [payments] }
      stage-1: { environment: staging, namespaces: [payments] }
    ttlMinutes: 240        # how long a proposal and its approval last
```

- A cluster and namespace not listed here takes no proposal.
- If the catalog does not load, `restart` and the buttons answer that actions are unavailable, and an error is logged.
- Approvers are the `owners` and `oncall.slack` of the service in the [catalog](design/022-service-catalog.md): the
  service named like the Deployment if it runs there, else the namespace's. A schedule URL alone names nobody, and a
  service with no one in Slack takes no proposal.
- A Slack user group there needs the `usergroups:read` scope. If it cannot be read, its members cannot approve.
- Approvers click in Slack, so `slack.allowedUsers` and `slack.allowedChannels` apply to them, triage channels included.
- `writeControls.sre` reads the audit log; `writeControls.onCall` exempts from a freeze.

## Propose

- In a channel: `@bot restart [cluster=<name>] namespace=<name> deployment=<name> [reason=<text>]`.
- A triage's full run may propose one (`propose_restart`), with the evidence it rests on, at least one item of it
  observed by Moose itself (a peer agent's answer is not enough). It cannot choose the cluster.
- The same proposal asked again in a thread is the same action until it ends (or expires). A card that Slack does not
  take, or that cannot be recorded, voids its action: ask again.

The cluster is the one typed, else the alert's `cluster` label, else the only one the catalog lists for it. When these
are missing or disagree, the reply names the choices and no proposal is made.

## The card

One action, one cluster, with the environment in its header. It shows the requester, the reason, the evidence, the
expiry and a hash of the parameters. The parameters cannot change after creation (the database refuses it), and a
click carries their hash.

- **Approve**: an owner or on-call, the requester included when they are one. Identity is the signed click event's.
- **Reject**: an owner or on-call, or the requester.
- An action on the same Deployment that runs first (running, unknown, or approved earlier) is named on the card.
- The reason and evidence are quoted on one line: text a model or a person wrote cannot pose as the card's own.
- An expired proposal or approval is recorded and its card rewritten within a minute.
- A `stop` voids every proposal and approval made before it, resumed or not.
- During a change freeze an approved action is held until the freeze ends, or someone on call other than the requester
  types `action exempt <id> reason=<text>`.

## Audit log

`action log [<id>] [user=<mention>] [cluster=<name>] [service=<name>]`, for `writeControls.sre`: the latest 30 entries.
`action_audit` in the database holds them all, with parameters and evidence, and the app account cannot change them.
A step whose entry cannot be written does not happen.

## The executor's side

The executor's routes are not built. They call `ActionService` (`src/actions/service.ts`) after authenticating the
executor and binding it to one cluster:

| Call | Does |
|---|---|
| `claim(cluster, executor)` | The first approved action that may run now, or nothing: not expired, not stopped or frozen, parameters matching the approval, its target free. It is `executing` from then on and handed to nobody else |
| `finish(id, executor, outcome, detail?)` | `succeeded`, `failed` or `unknown`. `unknown` keeps the target locked until an owner or on-call types `action resolve <id> succeeded\|failed reason=<text>` |

An executor that goes silent leaves its action `executing` and the target locked: its routes must mark that `unknown`.
It must also check the cluster's own allowlist and the Deployment's current state before acting.
