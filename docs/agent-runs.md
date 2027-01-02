# Agent runs: tools, sandbox, team agents and clusters

What an agent run (agent routes, the O2 panel, triage, routines) can reach.

## MCP tools (agent runs)

Agent runs get the tools of the MCP servers in `mcp.servers` (Streamable HTTP), named `<server>__<tool>`, for example `o2__SearchSQL`. Each server lists `allowTools`; nothing else is offered to the model. Its `repeatable` names those of them that may run twice: when a run goes on after a lost Pod, only their calls are made again if nobody knows whether they ran ([database.md](database.md#runs-that-go-on-after-a-lost-pod)). Header values come from env vars (`headersFromEnv: { Authorization: O2_MCP_AUTH }`), never from the file. A server that is down does not stop startup: it is retried in the background, and the system prompt names it until it is back. A call that loses its connection (a network error, a restarted server, a 404 for a session the server no longer knows) reconnects once and retries; any other HTTP error (400, 429, 5xx) is the server's answer and reaches the model as it is, without a retry. A run of the O2 entry in `o2Gateway.auth: user` mode calls its org's server on a client of its own, with the user's bearer token instead of the configured headers, closed when the run ends; a 401 or 403 there is reported to the model as the user's sign-in or access, not retried. That client lists the tools itself when the shared one has none, and the run's tool calls end before the user's token expires (docs/design/002-o2-gateway-contract.md §7). The bot connects them when agent runs start (the O2 entry, the internal API or an agent route).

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

Each execution, refused or not, writes one `sandbox_exec` audit log line with the pack, tool, declared hosts and credential names, the outcome (a refusal's rule or error code), exit code, duration and the wait for a slot (`queueMs`, `busyRetries`; also `moose.sandbox.queue_ms` / `busy_retries` on the `execute_tool` span), never arguments, input, output or the refusal's text. A call that the agent loop rejects first (a tool the run was not offered, arguments that do not fit the schema) is no execution and writes none. A run gets the `run_skill_command` tool only when the backend is `local` and one of its packs declares tools. A non-zero exit is returned as an answer (`[exit code 1]`); only a timeout or a signal is a tool error. Its output is redacted and cut at `agent.toolOutputChars`. The executor is created when agent runs start.

### Data files

With `sandbox.dataFiles: true` (needs `backend: local`; off by default), a run whose packs can run something has its data passed to commands by code, not through the model ([docs/design/034](design/034-platform-boundaries.md) §6):

- Every MCP tool takes `save_as`, a file name. The whole result is redacted and kept, not cut at `agent.toolOutputChars`, as JSON `{tool, args, time, result}`; `args` are those that ran. The model gets the name, size and first lines.
- `run_skill_command` takes `files`, a list of those names; the command finds them in `/work`.
- The files of one command are at most 4 MiB together, those of one run 16 MiB. Over that is an error, never a shorter file. They are in the Pod's memory and go with the run.
- The executor must accept a request body of that size: upgrade the executor image along with Moose.

## Team agents (A2A)

With `a2a.agents` configured, an agent run can ask another team's agent directly ([docs/design/031-direct-a2a.md](design/031-direct-a2a.md)). Moose makes every call over A2A 1.0 (JSON-RPC over HTTPS; plain HTTP only inside the cluster or on the same host): the agent needs no address, key or port of Moose's, and there is no route for it on the relay port. Agent cards are not read: each agent's `description` and `notFor` are reviewed text from the configuration.

`ask_agent {agent, question}` is offered in runs by `entries` (`triage`, `slack`, `o2`; job runs never): triage's full run, Slack agent routes and the O2 panel. Never a Slack route that lists an MCP server with `auth: requester` (its data must not leave), nor a later run in a DM thread that holds such a route's answer, and never a routine. On Slack routes and triage, `allowedChannels` / `allowedDmUsers` limit where the agent is offered; the O2 panel ignores both, so drop `o2` from `entries` to keep an agent out of the O2 panel.

`mode: [delegate]` also makes the agent a router route, when `entries` includes `slack` (its description and `notFor` are in the router prompt): an agent run whose only tool is `ask_agent` for that agent. `mode: [consult]` (the default) only offers the tool inside runs.

```yaml
a2a:
  agents:
    networking:                  # lowercase name, not a route name; also the delegate route
      displayName: Networking agent
      description: Answers questions about the team's networks and services.
      notFor: "…"                # reviewed, optional
      url: https://agent.example.com
      tokenFromEnv: A2A_NETWORKING_TOKEN   # optional: sent as a Bearer token, from this env var
      entries: [triage, slack, o2]   # run sources that offer ask_agent (job runs never); a delegate route needs slack
      mode: [delegate, consult]      # consult: ask_agent in runs; delegate: also a router route
      allowedChannels: []        # Slack routes and triage only; both lists empty: everywhere
      allowedDmUsers: []         # DM users it is offered to; with either list set, a DM not in this one is closed
      timeoutSec: 1200           # 15..3600, also at most what is left of the run less 10 s
      lateAnswers: true          # needs database; Moose goes on in the Slack thread when an answer comes after the run
peerRelay:
  port: 3002                     # the relay port for the components that dial out (runners, clusters, executors, connectors, extensions), not for agents
  pullWaitSec: 20
```

- `ask_agent` takes at most 4 questions per run, none twice, one at a time; under 15 seconds left in the run the question is not sent. `SendMessage` with `returnImmediately`, then `GetTask` after 1, 2, 3 and then every 5 seconds; `CancelTask` when the run ends or runs out of time. Each request has 15 seconds and 1 MB; a redirect is an error. Later questions of a run continue the `contextId` the agent opened, and what it asked for goes to the task that asked (`taskId`).
- An answer is text and data parts, at most 16 KB. Files are not fetched and the answer says so. `INPUT_REQUIRED` gives the model the agent's question to pass to the user; `AUTH_REQUIRED` counts as a failure.
- Answers are fenced as untrusted text (`<peer_answer … untrusted="true">`), redacted and mention-neutralised, and carry the agent's display name. In the triage ledger an answer is an `agent`-trust entry (`source` `peer:<name>`): a claim, never an observation, and a verdict with no resolving observed entry is capped at `confidence: "low"`.
- With `lateAnswers: true` and a database, a question from a Slack thread still open at the run's end is kept in `a2a_tasks` (PostgreSQL): every Pod looks for due tasks, each taken by one Pod at a time, and asks the agent every 15 seconds, for the first time after two minutes; the end is recorded and the thread woken in one transaction. Moose then goes on with the investigation: the same route runs again on the request, with the thread and the agent's answer, and posts what it makes of both. That run gets no further late answer. When Moose cannot go on (design 031 §4), the agent's own words are posted, with its name and as not verified, marked relayed (`src/replies/relayed.ts`). Private replies, the O2 panel and triage have no late answers.
- The agent is not told who asks (design 031 A5), so the allowlists are by who may read its answers. `triage.channelPacks` gives a team's channels the triage pack that says which questions to ask of its agent.
- Metrics: `moose_a2a_tasks_total{agent, outcome}` (outcomes `completed`, `input_required`, `failed`, `timeout`, `canceled`, `late`, `late_answered`, `late_failed`); spans `invoke_agent <agent>` under `peer_submit <agent>`, and the run spans carry `moose.peer.offered` and `moose.peer.calls`. The example config documents every key under `a2a` and `peerRelay` (`config/moose.example.yaml`).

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

## Source code and configuration (read-only)

With `investigate` configured, the full run of an alert's triage can search, read and compare the repositories listed there, at the versions that ran when the alert fired: `code_search`, `code_read`, `code_list`, `code_history` and `code_diff`, at most 15 calls a run. The repositories are in an investigation workspace of its own ([deploy/workspace](../deploy/workspace/README.md)), which dials out to `peerRelay.port` (3002); Moose holds no key for the Git host.

```yaml
investigate:
  keyFromEnv: MOOSE_INVESTIGATE_KEY # >= 32 chars; the same value as the executor's
  versions: { metric: kube_pod_container_info, cluster: cluster, image: image }
  repos:                            # by the workspace's name for it
    payment-api:
      description: Payments API
      link: https://gitlab.example.com/payments/payment-api
      channels: [C0123456789]       # whose readers may learn what the code does
      images: [registry.example.com/payments/payment-api]
    cluster-config:
      link: https://gitlab.example.com/payments/cluster-config
      channels: [C0123456789]
      at: alert                     # as it was when the alert fired, instead of `images`
```

- **`channels` is the limit.** A repository is offered only when every channel that shows the triage is listed. A reply says in words what the code does, so list a channel only if all its readers may know that.
- **Versions** come from the metric, asked of the O2 server of the alert's org, for the alert's clusters. Code of a version that was not seen there is marked as such in the reply.
- **Code is not evidence of what happened:** alone it gives a verdict low confidence, and no restart can be proposed on it.
- **After its first call** the run can no longer ask other agents or run skill commands, since those could carry code out.
- **The reply** links path and line, and shows no code: code blocks and copied lines are taken out. When the code could not be read, the reply says so.
- **Who learns what of it:** a thread in a channel that is not listed shows the reply without those links and versions. A follow-up gets the code the triage read, and its reasoning in full, only where the channel is listed, and cannot read more. A handover never has either. Agents that follow `run.completed` get [no text](agents.md) of such an answer.
- **Not offered** to the first look, to follow-ups, to other routes, or when a person asks for a triage of a text that is no alert.
