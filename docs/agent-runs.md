# Agent runs: tools, sandbox, peers and clusters

What an agent run (agent routes, the O2 panel, triage, routines) can reach.

## MCP tools (agent runs)

Agent runs get the tools of the MCP servers in `mcp.servers` (Streamable HTTP), named `<server>__<tool>`, for example `o2__SearchSQL`. Each server lists `allowTools`; nothing else is offered to the model. Header values come from env vars (`headersFromEnv: { Authorization: O2_MCP_AUTH }`), never from the file. A server that is down does not stop startup: it is retried in the background, and the system prompt names it until it is back. A call that loses its connection (a network error, a restarted server, a 404 for a session the server no longer knows) reconnects once and retries; any other HTTP error (400, 429, 5xx) is the server's answer and reaches the model as it is, without a retry. A run of the O2 entry in `o2Gateway.auth: user` mode calls its org's server on a client of its own, with the user's bearer token instead of the configured headers, closed when the run ends; a 401 or 403 there is reported to the model as the user's sign-in or access, not retried. That client lists the tools itself when the shared one has none, and the run's tool calls end before the user's token expires (docs/design/002-o2-gateway-contract.md §7). The bot connects them when agent runs start (the O2 entry, the internal API or an agent route).

A server with `auth: requester` authenticates the Slack asker rather than the bot. For every HTTP request to it the run's own client signs a fresh short-lived EdDSA JWT (`iss`, `aud`, `sub: "slack:<userId>"`, `email`, `iat`, `nbf`, `exp`, `jti`, and `run` for audit), using the Ed25519 key in `MCP_REQUESTER_SIGNING_KEY` (`MCP_REQUESTER_NEXT_SIGNING_KEY` during rotation); the server verifies it against the bot's JWKS and applies its own access rules. Before submitting such a route the bot looks up the asker in Slack (`users.info`, scope `users:read.email`) and the bot's own team and enterprise (`auth.test`, fetched once): the profile must be a human, not a bot, deleted, guest, stranger or Slack app user, in the bot's team or enterprise, with a confirmed (or unflagged) email in `mcp.requester.emailDomains` (required, non-empty when any server has `auth: requester`). A failure submits no run, posts a generic ephemeral refusal, and logs the reason without the email. Requester servers cannot set `headersFromEnv`, cannot be used by O2 entries, routines or triage, cannot share a host (or a Kubernetes service alias of it) with any skill pack's `sandbox.net`, and their routes must reply ephemerally unless DM-only and neutralize links in answers except hosts in the route's `linkHosts`. The full contract, claims table, failure table and server verification checklist are in [docs/design/017-mcp-requester-auth.md](design/017-mcp-requester-auth.md).

Every call passes the tool guard first (`src/guardrails/tools.ts`), in code:

- `tools_call` (O2) runs only an inner tool listed in `innerAllow`; without `innerAllow` it is always refused.
- `argAllow` limits a parameter to listed values, for tools that mix reads and writes, such as `{ alerting_manage_rules: { operation: [list, get] } }`.
- Arguments are capped at `mcp.maxArgChars`.
- `SearchSQL` and `PrometheusRangeQuery`, direct or through `tools_call`: a missing time range becomes the last hour, SQL without a `LIMIT` gets one, and a range query without a step gets about 60 points. A range over 30 days, a `LIMIT` over 1000 or a step that gives over 1000 points per series is refused with the reason (`agent.queryLimits`). Comments are removed from the SQL that runs, and backtick identifiers and backslash-escaped quotes are refused: those are where the guard and O2's parser could read a different `LIMIT`. The `LIMIT` check catches the model's mistakes; the hard bounds are the time range and the output budget.
- `ListDashboards` and `ListAlerts` through `tools_call` run at the `full` detail level, the only one with the ids that opening a result needs (`folder_id`, `alert_id`); the result is cut down to each item's ids, name and state (no panels, queries or conditions) before the model sees it. `ListDashboards` without a filter searches every folder (O2 would list only the default one).
- Output is redacted, then cut at `agent.toolOutputChars` with a note that asks the model to narrow the query.

## Command execution (agent runs)

Moose never runs a command in its own process. Skill-pack commands run in the executor sidecar ([executor/README.md](../executor/README.md)), which starts a fresh bubblewrap sandbox for each one. With `sandbox.backend: none` (the default) every execution is refused; `sandbox.backend: local` sends executions to the sidecar's unix socket (`sandbox.socket`, default `/run/executor/exec.sock`).

Every execution passes the sandbox guard first (`src/guardrails/sandbox.ts`), in code:

- Only a skill pack whose `SKILL.md` front matter declares `sandbox` can run anything, and only the commands in its `tools` (`argv[0]`, a bare name, no shell). A run can only use its own skill packs (`agent.entries`, or the run's `packs`, which entries set from configuration), so it cannot borrow another pack's hosts or credentials. A declaration that breaks the executor's rules (a path as a tool, a wildcard host, a credential host not in `net`, `cpu: 500m`, `mem` under 16Mi, a bad credential name or header) is dropped when the pack loads; limits above the executor's configured maximums are still refused by the executor.
- The constraints sent to the executor (`net`, `credentials`, `limits`) are the pack's declaration, never the caller's, so a prompt-injected call cannot widen them. The executor checks the request again.
- Env names that would bypass the proxy or shadow a credential placeholder, and file paths outside the work directory, are refused.
- If the executor is unreachable or its self-check failed (`503 sandbox_unavailable`), the execution fails; there is no fallback that runs it some other way. If the request was sent but no answer came (deadline, cancelled run), the outcome is reported as unknown: the command may have run.
- At most `sandbox.maxConcurrency` executions are in flight (default 4; the chart sets it from `executor.maxConcurrency`), the executor's own limit. More wait in arrival order, and a `429 busy` from the executor is sent again with backoff. A call that has no slot after `sandbox.queueTimeoutSec` (default 30) fails as `busy` and did not run; a cancelled run leaves the queue at once. The command's own deadline starts when it is sent, so waiting never shortens it. A call that got no answer (deadline, or cancelled after it was sent) keeps its slot until its deadline: the executor does not stop a command when the client goes away, and reports no in-flight count to release on sooner.

Each execution, refused or not, writes one `sandbox_exec` audit log line with the pack, tool, declared hosts and credential names, the outcome (a refusal's rule or error code), exit code, duration and the wait for a slot (`queueMs`, `busyRetries`; also `moose.sandbox.queue_ms` / `busy_retries` on the `execute_tool` span), never arguments, input, output or the refusal's text. A run gets the `run_skill_command` tool only when the backend is `local` and one of its packs declares tools. A non-zero exit is returned as an answer (`[exit code 1]`); only a timeout or a signal is a tool error. Its output is redacted and cut at `agent.toolOutputChars`. The executor is created when agent runs start.

## Team agents (peers)

With `peers` configured, an agent run can consult another team's agent ([docs/design/015-peer-agents.md](design/015-peer-agents.md)). The team's agent dials out to a relay on the bot's own port `peerRelay.port` (3002), with its own Service and its own route on the public edge; port 3001 stays in-cluster.

`mode: [consult]` offers `ask_peer` in every agent run that answers a person — triage runs, the O2 panel and Slack routes — on the `entries` the peer allows (`triage`, `slack`, `o2`; job runs never). A Slack route that lists an MCP server with `auth: requester` gets no peers: it acts as the asking user, and its data must not go to another team's agent. Nor does a later run in a DM thread that holds such a route's answer. On Slack routes and triage, `allowedChannels` / `allowedDmUsers` limit where a peer is offered; the O2 panel ignores both (`Delegator.allowed` returns true for `o2` before reading either list), so drop `o2` from `entries` to keep a peer out of the O2 panel.

`mode: [delegate]` makes the peer a router route (with `state: shadow` the router's picks are logged without acting). That route is available only while the peer is `on` or `shadow`, `entries` includes `slack` (O2 and triage have no Slack channel to answer in), and `allowedChannels` / `allowedDmUsers` open the place.

```yaml
peers:
  networking:                  # lowercase name, not a route name
    displayName: Networking agent
    owner: { team: networking, slack: C0123456789 }   # team contact
    description: Answers questions about the team's networks and services.
    keyFromEnv: PEER_NETWORKING_KEY          # >= 32 chars, distinct per peer; _NEXT optional
    skills: [qa, path, topology, versions]
    entries: [triage, slack, o2]   # run sources that offer ask_peer (job runs never); a delegate route needs slack
    mode: [consult]            # consult: ask_peer in runs; delegate: the peer as a router route (both allowed)
    state: "on"                # quote it: off | shadow | on
    allowedChannels: [C0123456789]   # Slack routes, triage and the delegate route, not the O2 panel (drop o2 from entries instead)
    allowedDmUsers: []         # DM users it is offered to; empty with allowedChannels: wherever the bot is
peerRelay:
  port: 3002
  signingKeyFromEnv: PEER_RELAY_SIGNING_KEY  # openssl genpkey -algorithm ed25519
  maxQueued: 20               # queued tasks per peer and kind; beyond it submit answers busy
```

- Each peer authenticates with its own key (`PEER_<NAME>_KEY`, e.g. `PEER_NETWORKING_KEY`, plus `PEER_<NAME>_KEY_NEXT` during a rotation); the key is at least 32 characters and distinct from every other peer key and the bot's other keys.
- The relay signs each task's requester as an EdDSA (Ed25519) JWT, published as a JWKS on the relay port. Make the PKCS#8 PEM key with `openssl genpkey -algorithm ed25519` and put it in `PEER_RELAY_SIGNING_KEY` in `moose-secrets`; `PEER_RELAY_SIGNING_KEY_NEXT` is optional for rotation. On the team side, the module needs `PEER_KEY` and `PEER_RELAY_URL` (015 §10).
- `triage.channelPacks` gives a team's channels the triage pack that says which questions to ask. Answers enter the triage ledger as `agent` trust, and a verdict with no observed entry is capped at `confidence: "low"`.
- The peer task store lives in Redis and has no memory fallback: with Redis configured and failing, `ask_peer` answers unavailable and the relay answers 503. Without Redis, it runs in memory on one replica (`docs/design/004-shared-state.md` §6).
- Metrics: `/metrics` on port 3001 gains `moose_peer_*` series; the relay port serves no metrics. The example config documents every key under `peers` and `peerRelay` (`config/moose.example.yaml`).

## Kubernetes clusters (read-only)

With `clusterReaders` configured, triage runs can read a cluster's workloads, Pods, events, nodes, rollouts and logs with `k8s_read` ([docs/design/020-cluster-reader.md](design/020-cluster-reader.md)). Each cluster runs its own reader (`deploy/helm/cluster-reader`, the same image) with a read-only ServiceAccount; it dials out to `peerRelay.port` (3002), so the cluster opens no port and the bot holds no cluster credential.

```yaml
clusterReaders:
  entries: [triage]                 # which runs get the tool
  clusters:
    cluster-a:
      description: production, payments and checkout
      keyFromEnv: CLUSTER_A_KEY     # >= 32 chars; the same value as the reader's MOOSE_CLUSTER_KEY
```

When a reader is offline, the tool says there is no data and the triage reply names the cluster it could not check.
