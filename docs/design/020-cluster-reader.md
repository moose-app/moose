# Moose — Design 020: Read-only cluster component

Status: **built** (reader, queue, `k8s_read`, chart); not yet run on a real cluster (§8) · Date: 2026-12-26 · Builds on: 004 (shared state), 006 (alert triage), the relay port (`peerRelay.port`)

Triage and later checks need the live state of a Kubernetes cluster: which Pods are not ready, why a rollout is stuck, the last log lines before a restart. A kubeconfig or a management-plane API key in the bot would give one shared service read access to every cluster at once, and is not allowed. So each cluster runs a small **reader** with its own ServiceAccount. It dials out to the bot, and the bot can ask it only a fixed set of questions.

## 1. Decisions

| # | Decision |
|---|---|
| R1 | One reader per cluster, from the same image (`node dist/index.js cluster-reader`). It opens no port and never loads the bot's configuration. |
| R2 | The query set is code on both sides, not a proxy: no field carries an API path, a verb or a resource name. |
| R3 | Results are built from picked fields. What is not picked (environment variables, commands, arguments, volumes, annotations) cannot leak, so nothing has to be stripped. |
| R4 | Missing data is an explicit answer ("unavailable: no data from cluster X"), and a triage reply that lacks it says so by code. |
| R5 | It shares the relay **port** and its public edge with the runners, action executors and connectors that dial out (026 §3), but nothing else: a query is a read that lives 10 s, so there are no leases, events, heartbeats or files. |

## 2. Shape

```mermaid
flowchart LR
  subgraph C["Cluster"]
    API["Kubernetes API"]
    R["cluster-reader"]
  end
  subgraph M["Moose (any Pod)"]
    Q["/clusters/v1/ on the relay port"]
    S[("query store: Redis, or memory with one replica")]
    T["k8s_read in an agent run"]
  end
  R -- "GET, own ServiceAccount" --> API
  R -- "poll, results (HTTPS, cluster key)" --> Q
  Q --- S --- T
```

The reader holds one long poll and runs up to 4 queries at once. It uses Node built-ins for the Kubernetes API and reads the token and CA from the mounted volume for each request, so rotation needs nothing. It backs off with jitter from 1 s to 30 s when Moose is away, and follows no redirect with its key.

## 3. Queries (`src/cluster-reader/schema.ts`)

| `query` | Parameters | Returns |
|---|---|---|
| `workloads` | `namespace?`, `kind?` (deployment, statefulset, daemonset), `labels?`, `limit?` | replica counts, images, resources, conditions |
| `pods` | `namespace?`, `name?`, `labels?`, `limit?` | phase, readiness, container states, last termination, restarts, node, owner |
| `events` | `namespace?`, `name?`, `warningsOnly?`, `limit?` | newest first |
| `nodes` | `name?`, `limit?` | conditions, taints, capacity, kubelet version |
| `rollout` | `namespace`, `kind`, `name` | complete, in_progress, failed or unknown, by `kubectl rollout status`'s rules |
| `logs` | `namespace`, `name`, `container?`, `previous?`, `sinceMinutes?`, `lines?` | the newest lines |

Both sides validate with the same strict schema: Moose in the tool guard and the tool, the reader before it calls the API. Names must be Kubernetes names, so none can add a path segment. Unhealthy objects come first, so a cut never hides them behind healthy ones, and every cut is stated.

Limits: 10 s for a query from the tool call to its result (the reader gets that less a second for the way back); 64 KB per result; 500 log lines, 48 KB, 2,000 characters a line; 100 items; 1,000 objects read per list; 8 MB per API response; 20 queries waiting per cluster.

Redaction (`integrations/redact.ts`) runs in the reader before a result leaves the cluster and again in Moose before it is stored, always before a text is cut. A value in `labels` or `selector` is also judged next to its key (`password: …`). One exception, on both sides, outside those two maps: a `name`, `namespace` or `node` field whose value is a valid Kubernetes name is kept, because the redactor's entropy rule takes long generated Pod names for keys and a hidden name cannot be queried again.

## 4. The queue (`src/entries/cluster-queue.ts`, `src/cluster-reader/store.ts`)

| Operation | Does |
|---|---|
| `POST /clusters/v1/poll` `{slots}` | held up to `peerRelay.pullWaitSec`; `{queries: [{id, query, timeoutMs}]}` |
| `POST /clusters/v1/results/{id}` | `{ok: true, data}` or `{ok: false, code, message}`, once; 404 when nobody waits for it |

- **Keys**: one Bearer key per cluster, at least 32 characters, different from every other key the bot accepts, plus an optional next key for a rotation; compared in constant time. The key decides the cluster and every store key contains the cluster, so a key cannot see another cluster's queries or answer them.
- **Replicas**: a run waits on one Pod while the reader polls another. With Redis: a list per cluster and a key per query and per result, all with a TTL; handing out is `LPOP`, taking a result is one script. A query is handed out at most once; one lost on the way ends as "unavailable" for its run, which may ask again.
- **No memory fallback** when Redis is configured and failing (as the query store, [004 §6](004-shared-state.md#6-query-store-for-the-relay-port)): polls get 503, `k8s_read` answers "unavailable", and `moose_shared_state_errors_total{op="cluster_read"}` counts it. Without Redis: memory and one replica, as the chart enforces.
- **Liveness**: a cluster is up while its reader has polled in the last 60 s. When it is not, `k8s_read` answers at once.

## 5. The tool

`k8s_read` is offered to runs of `clusterReaders.entries` (default: triage only), because whoever can start such a run can read these clusters through it. The tool guard refuses an unknown cluster, naming the configured ones, and anything outside the query set. Output is fenced as untrusted data.

A successful read gets an evidence id in a triage, like a query. When a read brought no data (offline, timed out, refused, forbidden, store down), the tool result says that this is a gap and not a sign of health, and the triage reply gets a "Missing cluster data" line naming the cluster, written by code from the run's own calls whatever the model answered. "Not found" and "bad request" are answers, not gaps. A gap is covered only by a later read, in the same run or a later one of the triage, that returns data and includes what was missed: the same query type, a namespace, name, kind and labels no narrower, the same container and run of it, and logs at least as far back; a result with something left out covers only the same target. "Not found" and "bad request" cover nothing. A query without a namespace to a reader that has an allowlist is a gap that a retry in any namespace covers. Follow-ups are told which clusters the triage and earlier follow-ups could not read and which queries failed, and their replies keep the line until a read covers them. A result of which nothing fits in a tool reply is no data (`too_large`), like any failed read. The line also names a configured cluster that the alert's `cluster` label names while its reader is down, so an offline reader shows even when the model never asked. Runs of other entries get the tool result only.

## 6. Permissions

The chart `deploy/helm/cluster-reader` has two ClusterRoles, checked as a whole by `test/cluster-reader-chart.test.ts`: `get`, `list` on pods, events, nodes, deployments, statefulsets and daemonsets, and `get` on `pods/log`. No Secret, ConfigMap, exec, port-forward, wildcard or write; no `watch`, since nothing watches.

`namespaces` in the chart is an allowlist the reader enforces from its own environment, whatever Moose asks; the chart then also binds the namespaced role only there. Set but empty or malformed, the reader does not start. Nodes stay readable, as they belong to no namespace.

The Pod runs as non-root with a read-only root filesystem and no capabilities. Its NetworkPolicy allows no ingress, and egress to DNS and ports 443 and 6443; narrow `egressCidrs` where the addresses are fixed.

What remains: Pod logs, event messages and labels hold whatever applications write there, and redaction is by pattern. The allowlist is the control for namespaces whose logs must not leave.

## 7. Adding a cluster

1. Make a key (`openssl rand -hex 32`). Put it in the bot's Secret as the env var named by `clusterReaders.clusters.<name>.keyFromEnv`, and in a Secret of the cluster as `MOOSE_CLUSTER_KEY`.
2. Add the cluster to `clusterReaders.clusters`. The relay port opens with the first one; the edge must also route `/clusters/v1/` (the chart's relay Ingress does) with a read timeout of at least 30 s.
3. Install `deploy/helm/cluster-reader` with the bot's image, `moose.url` and `moose.existingSecret`.

## 8. Open

- An end-to-end test on a real cluster (kind): the tests use a fake API server that enforces the chart's own rules.
- Large namespaces (not measured): a page of 250 Pods with `managedFields` may pass the 8 MB response limit, so every query there ends `too_large`; retrying with smaller pages would fix it. Several large `workloads` queries at once may reach the reader's memory limit.
- A separate ServiceAccount from any future executor of production actions; they must not share one.
- Which cluster to query is left to the model, from the alert's labels and the descriptions in the configuration. Only the offline check above matches the `cluster` label to a configured name by code; an alert that names its cluster otherwise gets the line only when a run asks.
