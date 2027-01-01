# Moose — Design 022: Service catalog

Status: **built** · Date: 2026-12-26 · Amends: none · Related: 006 (alert triage), 013 (alert admission)

A reviewed YAML file that says who owns which service: team, repositories, alerts, clusters and namespaces, Slack
channels, on-call and owners. Code looks owners up in it; the model never guesses one. Alert routing, approvals and
handovers are meant to use the same lookups. Today four things do: the `service-owner` skill (`@bot who owns
payment-api`), the approvals of production [actions](../actions.md), triage's grouping of alerts, and alert admission,
which records an alert's owner without routing by it (013 §11).

```yaml
catalog:
  path: /etc/moose/catalog   # a YAML file, or a directory of them; unset (default): no catalog
  reloadSec: 30                # how often the files are checked for a change
```

## 1. Where the data lives

This repository has the format, the code and a made-up example (`config/catalog.example.yaml`). The real catalog is
internal data: it belongs in a private repository, where a service's owners change their entry through a merge request
and CI runs the check (§5).

## 2. Format

`src/catalog/schema.ts` is the reference. Objects are strict: an unknown key is an error.

| Field | Means |
|---|---|
| `default` | Who answers for everything not covered: `team`, `channels`, `oncall`, `owners`. In exactly one file. |
| `services[].name` | Unique in the whole catalog; lowercase. |
| `team`, `channels` | The team, and its Slack channel ids, the main one first (at least one). |
| `oncall` | `name`, and `slack` (a user or user group id) and/or `url` (the schedule). A reference: the catalog holds no shifts. |
| `owners[]` | `name` and `slack`: people or groups who may approve [actions](../actions.md) on the service, as its `oncall.slack` may. |
| `repos[]` | `project` (full path, case-insensitive) and `paths` (globs, default the whole repository). |
| `alerts[].match` | Label name to value. All labels of an entry must match; one entry is enough. |
| `runtime[]` | `cluster` and its `namespaces`. |

In label values, clusters and namespaces `*` is any run of characters. In `paths`, `*` stays within one path segment
and `**`, always a whole segment, is any number of them, also none: `api/**` matches `api` itself. Nothing else is
special. Label values are case-sensitive, and a label an alert does not have never matches, not even `*`.

## 3. The most specific rule wins

Rules of one kind are ranked by these numbers, compared left to right, larger first:

| Kind | Rank |
|---|---|
| Alert selector; cluster + namespace | labels matched without `*`, then number of labels, then literal characters in the values with `*` |
| Repository path | no `*` at all, then segments other than `**`, then literal characters, then no `**` |

A rule that matches strictly less than another never ranks below it. Exact values come first, so a selector of only
wildcards does not beat `{service="x"}`. The order of files and entries has no part in it.

If the best rules of a lookup belong to **different services**, that is a conflict; within one service it is not.

- **At load (an error; fails CI and startup):** two equally specific rules of different services that can match the
  same thing: repository paths, cluster + namespace, and alert selectors that name the **same labels**.
  Conflicts are judged pair by pair, so a third, more specific rule does not settle one: `{c1, *}` and
  `{*, kube-system}` tie even with a `{c1, kube-system}` rule beside them. Change one of the two patterns.
- **At lookup:** equally specific selectors that name **different** labels (`{service="a"}` and `{alertname="B"}`)
  collide only if an alert carries both, which the files cannot tell. The check prints a warning. If such an alert
  comes, the answer is the default owner with `reason: conflict` and the candidates. Add a label to one of them to
  settle it.

## 4. Lookups

`CatalogStore` (`src/catalog/store.ts`) has `byService(name)`, `byAlert(labels)`, `byRepo(project, path?)` and
`byRuntime(cluster?, namespace)`. Each returns `{ matched: true, service, owner }`, or `{ matched: false, reason, owner }`
with the default owner and `reason` `not_found` or `conflict`. The lookup itself (`Catalog`) is pure; the store counts
it and logs each gap with what was asked (of an alert only `alertname`, `service`, `cluster`, `namespace`; cut and
redacted).

Without a cluster, `byRuntime` takes the most specific matching rules of each cluster pattern; unless they all belong to
one service, the answer is a `conflict`. A question to `service-owner` that names no listed service counts and logs a
`service` gap, without the question's text.

Each lookup uses only its own rules: `byAlert` does not fall back to the namespace on its own. A caller that wants that
asks both and sees both answers. `route`, for admission, does: selectors, then runtime if none matched (013 §11). It is
counted once, as `by="route"`, and its gaps are in admission's log, not the store's, as it is asked at every evaluation.

Metrics, on `GET /metrics` (served with the agent port, so only with agent runs; the log lines are always there):

| Metric | Labels |
|---|---|
| `moose_catalog_lookups_total` | `by` (service, alert, repo, runtime, route), `outcome` (matched, not_found, conflict) |
| `moose_catalog_reloads_total` | `result` (ok, failed) |
| `moose_catalog_services`, `moose_catalog_stale` | none; stale is 1 while a changed version is refused |
| `moose_catalog_load_failed` | none; 1 while the bot runs without its configured catalog (§5) |

## 5. Loading, reloading, checking

- **Startup** fails on a catalog that is unreadable or not valid, with every problem in the message. With
  `admission.enabled` it is logged instead, and the bot runs without a catalog until restarted, with
  `moose_catalog_load_failed` 1 (013 §11).
- **Reload:** the files are read every `reloadSec`. A changed, valid version replaces the one in use at once; a bad or
  unreadable one is logged and counted once, and the last good version keeps answering. A Pod restarted while the
  files are bad does not start, or with `admission.enabled` runs without them, which is why the check belongs in CI. In a ConfigMap mount all files are read from one
  version of it.
- **CI:** `node dist/index.js catalog-check <file or directory>` runs the same code, reads only those files (no bot
  configuration, secrets or network) and exits 0 or 1. With the published image, mount the files and run that command.
- **Chart:** `catalog.configMap` mounts a ConfigMap made outside the chart at `/etc/moose/catalog` and sets
  `config.catalog.path`. It is mounted as a directory, since a `subPath` mount never updates.

## 6. The `service-owner` skill

Registered only with a catalog from `catalog.path` (one that failed to load counts as none); `skills.disabled` leaves
it out. Fixed questions (`who owns X`, `who is on call for
X`, `X 归谁`, `谁负责 X`) skip the router's LLM; others reach it through the router. Code writes the answer from the
catalog, without an LLM call. People and groups are shown by name, never as a mention, so asking does not page anyone.
A fixed question takes the request only when it is certain: a listed service, or a word in backticks that is no stopword, number or ticket id. Otherwise the
router decides, so "who owns the follow-up" is not read as a service. A configured trigger always takes its match. Once
the skill is chosen, an unknown service gets the default owner and is a gap. In a question the fixed ones don't cover,
the answer names the services it matched (at most 5, saying which it left out), since other names in it are dropped. A
reply over 3500 characters leaves out whole services and names them; a single oversized one loses whole lines. Anyone
who can ask the bot can read the answer: the catalog must hold nothing that they may not see.

## 7. Not built

- The person on shift right now: the answer has the on-call's name and link, not a scheduler query.
- Use by handovers; routing alerts by admission's `route`.
- Filling the catalog from Kubernetes labels, or editing it in a UI.
