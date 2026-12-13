# neotags — Design 013: Alert admission

Status: **draft** · Scope: the wire contract (this change); the endpoint and the decision flow land in later changes.

An alert engine can ask neotags, just before it sends a notification, whether to send it. The engine POSTs the groups of one evaluation in a single request; neotags answers per group with `admit` (send as usual), `suppress` (do not send this time) or `annotate` (send, with one line of judgement). The engine does what the answer says, and on any problem sends as usual (fail-open). A `shadow` mode records the answers without acting on them.

The contract is versioned (`v: 1`). Code: `src/admission/schema.ts` (zod schemas and types); examples: `test/fixtures/admission/`.

## 1. Request

`POST /internal/v1/admissions` on the agent port, inside the cluster. Errors use the shape of 003 §1.

| Header | Value |
|---|---|
| `Authorization` | `Bearer <key>`, the key named by `admission.keyFromEnv` |
| `Content-Type` | `application/json` |
| `traceparent` | Optional. neotags parents its spans on it |

The body is at most 1 MiB (413 `too_large` beyond that). One request per evaluation; `groups` holds every group that is about to be sent, and a single alert without `group_by` is an array of one.

```json
{
  "v": 1,
  "deadline_ms": 3000,
  "mode": "shadow",
  "org": "default",
  "alert": {
    "id": "3MoPp5SEbRwvYQVfkVhuaHZ2QFh",
    "name": "[k8s-infra]_ScrapeTargetDown",
    "folder_id": "2fDemoFolderId0000000000000",
    "priority": 3,
    "updated_at": "2026-12-01T08:00:00+00:00",
    "frequency_sec": 60,
    "query_type": "promql",
    "threshold": { "operator": ">", "value": 0 }
  },
  "evaluation": { "end_time": 1796956140000000, "scheduler_trace_id": "01a2.../01a2..." },
  "groups": [
    {
      "group_key": "a1b2c3...",
      "labels": { "cluster": "c1", "job": "node" },
      "value": 1.0,
      "firing_started_at": 1796955840000000
    }
  ],
  "destinations": ["team-alerts"]
}
```

| Field | Rule |
|---|---|
| `v` | Must be 1; any other value is 400 `bad_request` |
| `deadline_ms` | The caller's timeout. neotags answers before `deadline_ms - marginMs` |
| `mode` | `shadow` or `enforce`. Recorded and used as a metric label; it never changes the decision |
| `org` | `^[A-Za-z0-9_-]{1,64}$` |
| `alert.priority` | Integer or null; 1 is the highest |
| `alert.updated_at` | String (RFC 3339 from the caller) or null; treated as opaque. Changes when the rule is edited, which invalidates earlier decisions |
| `alert.frequency_sec` | Seconds |
| Other times | Microseconds since the epoch |
| `groups` | 1 to 500 entries; `group_key` is unique within the request |
| `groups[].labels` | At most 100 keys; each key and value at most 512 UTF-16 code units (the caller truncates to 256 Unicode characters, so truncated values always pass) |
| `groups[].value` | The triggering value, or null |
| `groups[].firing_started_at` | Microseconds or null (a first firing may not have one yet) |

Unknown fields are ignored on both sides. Adding a field, or a `reason` or `source` value, does not change `v`, and callers treat those two as plain strings. `verdict` is a closed set: a new value needs a new `v`. Changing or removing a field also does, and neotags then accepts the old and new `v` side by side for one release.

## 2. Response

200:

```json
{
  "v": 1,
  "results": [
    {
      "group_key": "a1b2c3...",
      "id": "adm_0123456789abcdef0123456789abcdef",
      "verdict": "suppress",
      "reason": "flapping",
      "note": "Fired and recovered 9 times in the last 6 h.",
      "source": "check"
    }
  ]
}
```

| Field | Rule |
|---|---|
| `results` | At most 500 entries; covers every `group_key` of the request, each appearing once, in any order |
| `id` | `adm_` plus 32 hex characters; the caller stores it with the notification record |
| `verdict` | `admit`, `suppress` or `annotate` |
| `reason` | `none`, `flapping`, `collection_down`, `duplicate`, `known_case`, `deferred`, `model`, `busy`, `degraded`, `out_of_scope`, `released`, `disabled`. The caller stores it and does not interpret it |
| `note` | Optional, at most 300 characters, plain text (no Slack mrkdwn). Shown for `annotate`; stored for the others |
| `source` | `cache`, `case`, `check`, `model`, `policy`, `default`. For records and metrics |

Overload (pool full, model circuit open) is not an error: neotags answers 200 with `admit` and reason `busy` or `degraded`.

| Status | `error.code` | Caller |
|---|---|---|
| 400 | `bad_request` | Sends as usual |
| 401 | `unauthorized` | Sends as usual; counts toward the caller's circuit breaker |
| 413 | `too_large` | Sends as usual |
| 503 | `shutting_down` | Sends as usual, no retry |
| 404 | none | Sends as usual (`admission.enabled` is false) |

The port-level 503 (drain) and 404 come from `http.ts` with a `{"detail": {"code"}}` body, not the `error` shape above (as 003 §1 notes). Callers look only at the status code.

Caller rule: a non-200 status, a timeout, a connection failure, an unparsable body, a group missing from `results`, or an unknown `verdict` all mean `admit` for the affected groups.

## 3. Decision flow

Per group, in order; the first step that decides wins.

1. Out of `scope` (org, folder, rule name): `admit`, reason `out_of_scope`.
2. Fingerprint cache hit: the cached verdict.
3. Checks on the alert's history: flapping, collection down, duplicate of a reported firing.
4. Known cases, then an optional model call when enough of the deadline is left.
5. Policy: which reasons may suppress, stricter limits for priority 1, per-rule overrides, a circuit that answers `admit` when the share of suppressed groups spikes, and a pause during alert storms.

A request that cannot finish before its deadline, or finds the pool full, answers `admit`. Decisions are cached by fingerprint:

`fp` is the first 32 hex characters of `sha256(JSON.stringify([org, alert_id, updated_at, labels as [k, v] pairs sorted by key]))`; JSON encoding keeps `|` or `=` in labels from colliding. The value is not part of it, so a changing value does not invalidate the cache; editing the rule does. When `updated_at` is null the cache is neither read nor written, since an edit cannot be detected.

## 4. Configuration

Keys under `admission` (the config schema is added with the endpoint; defaults below).

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `false` | When false the endpoint answers 404 |
| `keyFromEnv` | | Env var with the Bearer key; must differ from the other API keys |
| `marginMs` | `300` | Deadline is `min(deadline_ms, maxDeadlineMs) - marginMs` |
| `maxDeadlineMs` | `3000` | |
| `concurrency` | `32` | Requests in flight; beyond it, `admit` with reason `busy` |
| `scope.orgs` / `folderIds` / `alerts` | `[default]` / `[]` / `[]` | Empty means no restriction on that axis |

## 5. Metrics

On `GET /metrics`; label values are fixed sets.

| Metric | Type | Labels |
|---|---|---|
| `neotags_admission_decisions_total` | counter | `verdict`, `source`, `mode` |
| `neotags_admission_duration_seconds` | histogram | `source` |
| `neotags_admission_inflight` | gauge | |
| `neotags_admission_shed_total` | counter | `reason` (`busy`, `degraded`, `deadline`) |
| `neotags_shared_state_errors_total` | counter (existing) | new `op="admission"` |

## 6. Fixtures

`test/fixtures/admission/<case>.request.json` and `<case>.response.json`: `single-admit`, `multi-38-groups`, `suppress-p1`, `annotate`, `missing-group`, `unknown-verdict`. The last two are responses a caller must treat as fail-open: the first leaves a group unanswered, the second carries a verdict outside the enum.
