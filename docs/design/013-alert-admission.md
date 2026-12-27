# neotags — Design 013: Alert admission

Status: **draft** · Scope: the wire contract, the endpoint, the verdict cache, and the decision itself (known cases, checks, the model step, policy), and the Slack commands.

An alert engine can ask neotags, just before it sends a notification, whether to send it. The engine POSTs the groups of one evaluation in a single request; neotags answers per group with `admit` (send as usual), `suppress` (do not send this time) or `annotate` (send, with one line of judgement). The engine does what the answer says, and on any problem sends as usual (fail-open). A `shadow` mode records the answers without acting on them.

The contract is versioned (`v: 1`). Code: `src/admission/schema.ts` (zod schemas and types), `handler.ts` (the endpoint), `resolve.ts`, `cache.ts`, `metrics.ts`, `decide.ts` (cases, checks, model, then policy), `model.ts` (the model call), `checks/`, `cases.ts`, `history.ts` (triggers queries), `live.ts` (the live check's data queries), `prompts.ts` (its system prompts), `policy.ts` (pure), `state.ts` (markers, windows), `route.ts` (the owner, §11); examples: `test/fixtures/admission/`.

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
    "description": "A scrape target has been down for 5 minutes.",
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
      "firing_started_at": 1796955840000000,
      "escalated": false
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
| `alert.description` | String, optional, at most 2000 UTF-16 code units. The rule's description; only the model step reads it, as data |
| `alert.promql` | String, optional, at most 4000 UTF-16 code units. The PromQL the rule evaluated; the model step (§8) and the `recovered` check (§7) query data with it. The caller leaves it out when it is empty or too long to run whole. `recently_sent` compares the exact text, so the caller must send the same text for every evaluation of an unedited rule |
| `alert.priority` | Integer or null; 1 is the highest. The value must stay the same between evaluations of an unedited rule, as `recently_sent` keys on it |
| `alert.threshold` | `{operator, value}`, optional. The rule's threshold; for a grouped alert, the critical line whatever level fired. The value must stay the same between evaluations of an unedited rule, as `recently_sent` keys on it |
| `destinations` | Names of the rule's destinations. The set must stay the same between evaluations of an unedited rule, as `recently_sent` keys on it; the order does not matter |
| `alert.updated_at` | String (RFC 3339 from the caller) or null; treated as opaque. Changes when the rule is edited, which invalidates earlier decisions |
| `alert.frequency_sec` | Seconds. The real interval between evaluations, also for a cron schedule, as `recently_sent` uses it to decide whether a re-fire can be held |
| `alert.silence_sec` | Seconds, optional, default 0 |
| Other times | Microseconds since the epoch |
| `groups` | 1 to 500 entries; `group_key` is unique within the request; `""` is valid (a single alert has no group-by) |
| `groups[].labels` | At most 100 keys; each key and value at most 512 UTF-16 code units (the caller truncates to 256 Unicode characters, so truncated values always pass) |
| `groups[].value` | The triggering value, or null |
| `groups[].firing_started_at` | Microseconds or null (a first firing may not have one yet) |
| `groups[].escalated` | Boolean, optional, default false. True when the caller's send decision for the group is an escalation: its severity level (warning, critical) is higher than that of the last notification sent, or the group has never been notified. `duplicate` does not hit a true group |
| `groups[].threshold` | `{operator, value}`, optional, the shape of `alert.threshold`. Sent on multi-group alerts: the level this group fired on. It replaces `alert.threshold` for the group |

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
| `reason` | `none`, `flapping`, `collection_down`, `duplicate`, `recovered`, `known_case`, `deferred`, `model`, `busy`, `degraded`, `out_of_scope`, `released`, `disabled`, `recently_sent`. The caller stores it and does not interpret it |
| `note` | Optional, at most 300 characters, plain text (no Slack mrkdwn). Shown for `annotate`; stored for the others. The caller escapes it for each output (Slack mrkdwn, HTML mail body); a caller template that builds its own payload must escape it itself |
| `source` | `cache`, `case`, `check`, `model`, `policy`, `holdout`, `default`. For records and metrics |
| `route` | Optional `{team, channel, basis}`: who owns the group's alert (§11). Recorded only; a caller may ignore it |

Overload (pool full) and a model whose circuit is open are not errors: neotags answers 200 with `admit` and reason `busy`, or, for a group the model step could not serve, `degraded` (the verdict the earlier steps gave, not cached).

| Status | `error.code` | Caller |
|---|---|---|
| 400 | `bad_request` | Sends as usual |
| 401 | `unauthorized` | Sends as usual; counts toward the caller's circuit breaker |
| 413 | `too_large` | Sends as usual |
| 503 | `shutting_down` | Sends as usual, no retry |
| 404 | `not_found` | Sends as usual (`admission.enabled` is false) |

The path is resolved before authentication, so with `admission.enabled` false (and `jobsApi.enabled` true) the internal API itself answers 404 in the `error` shape, whatever key the request carries. With `jobsApi` off nothing serves `/internal/`, and the port answers 404 in the `detail` shape. Only the port-level 503 (drain) comes from `http.ts` with a `{"detail": {"code"}}` body (as 003 §1 notes). Callers look only at the status code.

The key is the admission key only: a job caller's key gets 401 here, and the admission key gets 401 on `/internal/v1/runs` and the routines routes.

Caller rule: a non-200 status, a timeout, a connection failure, an unparsable body, a group missing from `results`, or an unknown `verdict` all mean `admit` for the affected groups.

## 3. Decision flow

Per group, in order; the first step that decides wins.

1. Out of `scope` (a folder in `excludeFolderIds`, or outside the org, folder or rule name lists): `admit`, reason `out_of_scope`.
2. Fingerprint cache hit: the cached verdict.
3. Known cases (`cases.dir`), then the checks: flapping, collection down, duplicate of a reported firing, recently sent, recovered.
4. An optional model call (`model.enabled`), only when no case or check hit and at least `model.minRemainingMs` of the deadline is left. Details in §8.
5. Policy: which reasons may suppress, which priorities and folders may be held back, stricter limits for priority 1, per-rule overrides, a circuit that answers `admit` when the share of suppressed groups spikes, and a pause during alert storms. A sampled suppress is answered `annotate` instead (§9).

A request that cannot finish before its deadline, or finds the pool full, answers `admit`. Decisions are cached by fingerprint:

`fp` is the first 32 hex characters of `sha256(JSON.stringify([org, alert_id, updated_at, labels as [k, v] pairs sorted by key]))`; JSON encoding keeps `|` or `=` in labels from colliding. The value is not part of it, so a changing value does not invalidate the cache; editing the rule does. When `updated_at` is null the cache is neither read nor written, since an edit cannot be detected.

Concurrent requests for the same `(org, alert_id)` compute once: within a Pod the others wait for the first; with Redis the Pod that takes `admission:flight:<org>:<alert_id>` (`SET NX PX`, 2 × `maxDeadlineMs`) computes and the others poll the verdict cache every 50 ms until it appears, the lock is gone or the deadline passes, then compute themselves. When Redis fails the cache and the lock fall back to the Pod's own state and `neotags_shared_state_errors_total{op="admission"}` counts it. The whole computation runs under one `AbortSignal` at the deadline: groups with a verdict by then are answered as usual, the others `admit` with reason `busy` and `shed_total{reason="deadline"}`; a verdict that arrives late is still cached.

## 4. Configuration

Keys under `admission` (defaults below). `enabled` needs `jobsApi.enabled` and the key's env var, else startup fails.

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `false` | When false the endpoint answers 404 |
| `keyFromEnv` | `O2_ADMISSION_KEY` | Env var with the Bearer key; startup fails when it equals a jobsApi caller's key or `O2_AGENT_API_KEY` |
| `marginMs` | `300` | Deadline is `min(deadline_ms, maxDeadlineMs) - marginMs`; must be less than `maxDeadlineMs`. A deadline of 0 or less answers `admit`, reason `busy`, and counts `shed_total{reason="deadline"}` |
| `maxDeadlineMs` | `3000` | |
| `concurrency` | `32` | Requests doing decision work (cache, single-flight, `decide`); beyond it, `admit` with reason `busy` and no slot taken |
| `cache.suppressTtlSec` | `300` | How long a `suppress` verdict is reused (at most 7200) |
| `cache.admitTtlSec` | `60` | The same for `admit` and `annotate` |
| `scope.orgs` / `folderIds` / `alerts` | `[default]` / `[]` / `[]` | Empty means no restriction on that axis |
| `scope.excludeFolderIds` | `[]` | Alerts in these folders are always admitted (`out_of_scope`); checked before the lists above. For the folder that holds admission's own meta-alerts, which must never be suppressed |
| `model.enabled` | `false` | One model call per undecided group (§8) |
| `model.minRemainingMs` | `1500` | The call is skipped when less of the deadline is left, measured after the checks |
| `model.maxGroupsPerRequest` | `20` | A request with more groups skips the model step for all of them |
| `model.concurrency` | `8` | Model calls at once per Pod; a group that gets no slot while at least `minRemainingMs` is left skips the model |
| `operators` | `[]` | Slack user ids (`U…`, `W…`) who may run the commands of §10. Empty: nobody |

The keys of §7 and §8 are listed there.

## 5. Metrics

On `GET /metrics`; label values are fixed sets.

| Metric | Type | Labels |
|---|---|---|
| `neotags_admission_decisions_total` | counter | `verdict`, `source`, `mode` |
| `neotags_admission_duration_seconds` | histogram | `source` |
| `neotags_admission_inflight` | gauge | |
| `neotags_admission_shed_total` | counter | `reason` (`busy`, `degraded`, `deadline`); `degraded` counts once per request, and not for a rejection caused by the deadline |
| `neotags_admission_tripwire_total` | counter | |
| `neotags_shared_state_errors_total` | counter (existing) | new `op="admission"` |

The root span is `invoke_agent admission` (`gen_ai.agent.name=admission`), a child of the request's `traceparent` when it is valid and sampled, else linked to it. It carries `neotags.admission.org`, `.alert_id`, `.alert_name`, `.priority`, `.groups`, `.mode`, `.deadline_ms` and `.budget_ms` (the decision deadline of §4), and at the end `.verdicts` (for example `admit:37,suppress:1`), `.source` and, under load, `.shed`. Each group's decision is a span event `admission.result` (hash of the `group_key`, `verdict`, `reason`, `source`, `id`, and the request's `firing_started_at`, left out when null; a holdout sample adds `holdout: true`). A firing is evaluated many times, so count firings by `org`, `alert_id`, `group_key` hash and `firing_started_at`. An event without `firing_started_at` cannot be attributed to a firing: report it separately. A span keeps up to 1000 events, enough for both events of all 500 groups a request may carry. Every request logs one line, `admission decided`; a shed request also logs `admission shed`.

## 6. Fixtures

`test/fixtures/admission/<case>.request.json` and `<case>.response.json`: `single-admit`, `multi-38-groups`, `suppress-p1`, `annotate`, `missing-group`, `unknown-verdict`. The last two are responses a caller must treat as fail-open: the first leaves a group unanswered, the second carries a verdict outside the enum.

## 7. Checks and cases

Each check takes a group and returns `{hit, reason, note, evidence}`, or nothing when it cannot tell (no evidence: the group is admitted). A matching case decides first and skips the checks.

| Check | Hits when | Reads |
|---|---|---|
| `flapping` | the group paused between rows with status `firing` or `suppressed` longer than two evaluations (`2 * frequency_sec + 30 s`), or after a `firing` row (it starts a silence) longer than `max(2 * frequency_sec, silence_sec + frequency_sec) + 30 s`, at least `ceil(minFlips / 2)` times in `windowHours`; two flips per pause | O2 `triggers` stream |
| `collection_down` | the group has a non-empty `cluster` label and an alert matching `collectionDown.alerts` (`*` globs on the rule name) has a firing row for that cluster in the last 10 min; the rule itself matching a glob never hits | O2 `triggers` stream |
| `duplicate` | triage has a thread (`TriageState.reported`, a read that creates nothing) for the same firing (`org/alert_id/group_key/firing_started_at`, kept 24 h); needs `triage.enabled` and `firing_started_at`; a group with `escalated` true is never a duplicate (evidence `reported=skipped:escalated`, triage is not read). A hit suppresses only within `duplicate.remindSec` of the last send, see below. A group without labels is never suppressed as a duplicate | `TriageState.threads` |
| `recently_sent` (off by default) | the group was sent within the limit and its level is not higher, see below. Evidence `recent=retrigger\|continuing` on a hit, else `recent=none\|expired\|escalated\|undelivered\|lasting`, or `recent=skipped:ungrouped\|firing\|threshold\|interval` | `admission:recent:<fp>:<group_key hash>:<rule hash>` |
| `recovered` (off by default) | the rule, run again at the evaluation time, no longer puts the group past its threshold; see below. Evidence `recovered=true\|false`, or `recovered=skipped:<why>` when it does not judge | `PrometheusRangeQuery` |
| `known_case` | a case file matches the rule name and every label of its `match.labels` exactly | `cases.dir` |

Trigger history is read through the org's O2 MCP server: the tool `<server>__SearchSQL`, where `<server>` is `o2Gateway.orgs[<org>]` and `SearchSQL` is in its `allowTools` (the tool guard's limits apply; no allowlist change). One query per alert for flapping and one per (cluster, patterns) for collection down, reused for `historyCacheSec`, bounded by `queryTimeoutMs`; a failure or timeout is no evidence. The stream is `triggers` (type logs); a row's `key` is `<rule name>/<alert_id>`, `status` is `firing`, `suppressed` or `normal` (normal rows carry no group), `group_label` is `k=v,...` of the group. A send held by admission in enforce mode, or a run muted by downtime, writes `suppressed` and opens no silence window, so the next run is one frequency later; a delivered `firing` run opens the silence window.

Measured on staging (read only, `triggers`, 6 h and 10 min windows): the flapping query 20-50 ms server time (scan 39 MB), the collection query about 16 ms, so well under `queryTimeoutMs` (800 ms).

`recovered` sends two queries per group, together, through the live check's runner (§8: same guard, `<server>__PrometheusRangeQuery` allowlisted on the org's O2 server), bounded by `queryTimeoutMs`, in parallel with the other checks and outside the 30-statement limit:

```
max(B or (max_over_time(B[60m:1m]) > 0))

B = (((<rule>) >= -Inf) <op> bool <threshold>)
B = ((((<rule>) and on (<labels>) label_replace(vector(1), "<label>", "<value>", "", "")) >= -Inf) <op> bool <threshold>)

max(resets(B[60m:1m]))
```

A series that is still there counts with its current value; one that is gone now counts as still past the threshold if it was past it within the last 60 min, and is left out if it was not, so a group whose series are all gone and never breached has no data. A breaching series gone for more than 60 min is not seen. The second form of `B` narrows a group with labels to its own series (one `label_replace` per label). `>= -Inf` drops NaN series. The second statement counts how often a series went back within the threshold in the last 60 min. More than 1 at any point (a fixed limit) means the value keeps crossing it, for example a target whose scrapes time out on and off: being back now is no recovery (`skipped:cycles`). The group has recovered only when every point of the first answer is 0. It does not judge, and the group goes on as usual, when: there is no `alert.promql`, no query runner, or a label name that cannot be written in a query (`noquery`); there is no threshold or its operator is not one of `>`, `>=`, `<`, `<=`, `=`, `==` (`=` is `==`), `!=` (`threshold`); `groups[].value` is null or not itself past the threshold (`value`); the request has more than 30 groups (`groups`); either query failed, timed out, returned no point or a point that is not a finite number (`nodata`: a component that is down has no data either). It judges every priority; priority 1 is held back on it only when `p1.suppressReasons` lists `recovered`. Its verdict is not cached.

Repeat reminders: a held-back firing must not stay silent until it ends, as the first notification may go unseen. Every final verdict other than `suppress` (after holdout) sets `admission:sent:<fp>` for `checks.duplicate.remindSec`, when the `duplicate` check is on, triage is enabled and the configuration lets `duplicate` suppress. A `duplicate` hit may suppress only while the marker exists; otherwise it annotates, which sets the marker again. The key is the fingerprint alone, as the first notification often has no `firing_started_at`. A failed read counts as no marker, so the alert is sent; a failed write is logged and counted, and the marker is kept in the Pod's memory, which is consulted when Redis has no key. Without Redis the markers live in the Pod's memory (at most 10 000). Reminders need `duplicate` in `suppressReasons` and, for priority 1, in `p1.suppressReasons`: without it a group held for another reason stays held. A known case skips the checks, so it is held without reminders. A group with empty `labels` (an alert without group-by) is one firing for every object the rule covers, so a new fault would look like a repeat: a `duplicate` hit on it never suppresses; other reasons hold it as usual, with the same marker and due reminder. A `duplicate` verdict is never cached. A cached suppress for another reason is returned without looking at the marker, so it can delay a due reminder by at most its TTL (`cache.suppressTtlSec`). An `admit` or `annotate` served from the cache, and an `admit` from load shedding, do not set the marker, so the next reminder can only come sooner.

Recently sent (`checks.recentlySent`): `duplicate` needs triage's record of the same firing, so it misses a group that recovers and fires again, and a firing triage has no record of. `admission:recent:<fp>:<group_key hash>:<rule hash>` (the caller truncates labels, so two groups can share a fingerprint) holds `{at, firing, operator, value}` of the last send: the time (epoch ms), that firing's `firing_started_at` and the group's `threshold`; its ttl is the larger of `recentlySent.retriggerSec` and `duplicate.remindSec`. The check hits when the group has labels, `firing_started_at` and `groups[].threshold` (the alert's `threshold` is not used, so a request without the group's never hits), the marker exists, the level is not higher, and less than the limit has passed since `at`: `duplicate.remindSec` when `firing` is the request's `firing_started_at`, else `recentlySent.retriggerSec`, and then only while the new firing has lasted less than `recentlySent.holdSec` (now minus `firing_started_at`; `recent=lasting` after that). The caller has announced the recovery before a new firing, so a longer hold would show a fault as resolved; it asks again at every evaluation, so the first one at or past `holdSec` sends, which records the new firing and holds its repeats as the same firing, so a re-fire is held for at most `holdSec` plus one evaluation interval. A rule with `alert.frequency_sec` above `holdSec` would ask too late, so its re-fire is not held (`recent=skipped:interval`). The level is higher when the line is above the recorded one for `>` and `>=`, below it for `<` and `<=`, and also when the operator differs, or another operator's value does. `escalated` only marks a failed delivery: still true on the recorded firing usually means the caller never delivered it (it asks again at the next evaluation), so there is no hit; on another firing it is not read, as it is true on the first firing after a recovery too. Known limits: a firing whose delivery failed, then recovered and fired again within the limit, is held for at most `holdSec` plus one evaluation interval; when the repeat of the same firing let through at the limit fails to deliver, `escalated` is false, so the group is held for one more limit; when only annotating, a level that fell and rose again within one firing also reads as `escalated`, counted `undelivered`, so the hit count can be slightly lower than what suppressing would hold; also when only annotating, a re-fire that lasts past `holdSec` still counts as a hit although suppressing would send it, so the hit count can be higher; a re-fire sent anyway because of a storm, an open tripwire, `admission off` or a holdout writes no marker, so once `holdSec` old it can be sent once more after the caller's silence window. `updated_at` is not required, as the caller can send null: an edit of the rule is seen through the rule hash in the key, over `alert.promql` (exact text), `alert.threshold`, `alert.priority` and the sorted `destinations`, so after an edit of any of these `recently_sent` no longer hits (`duplicate` can still hold the same firing until its reminder is due). `groups[].threshold` is not in it, so a level change keeps the marker. Known limit: a lowered warning line, the query of a non-PromQL rule, and the name, description, folder or frequency are not seen; the group can be held for at most one limit (for a new firing, `holdSec` plus one evaluation interval). A rule edited and then reverted within the limit finds the earlier version's marker, so it is held in the same way. A hit skips the model step even when it only annotates. A marker that cannot be read is no hit, so the alert is sent.

The marker is written for every final verdict other than `suppress` (after holdout) on which the check did not hit, for a group with labels and a threshold, when `firing_started_at` is not null. A hit that is sent anyway (annotate only) does not write it, so the hit counts follow what suppressing would do (see the known limits) and the limit runs from a fixed send. A cached answer and an overturned cached suppress write nothing. Without Redis, or when a write fails, the marker lives in the Pod's memory (at most 10 000). The reason is not in `suppressReasons` by default, so a hit only annotates, with the note `Already sent <n> min ago; the level is not higher now.`; priority 1 also needs it in `p1.suppressReasons`. It comes after `duplicate`, a due reminder goes out over it, a group without labels is never held for it, and the verdict is never cached.

A case file:

```yaml
id: noisy-exporter
status: active          # candidate | active | retired; only active matches
match: { alert: "Rule name", labels: { cluster: c1 } }
note: Known noisy exporter.   # shown for annotate, at most 300 characters
expires_at: 2027-01-01T00:00:00Z   # optional
```

## 8. Policy

`decideByPolicy` (pure) turns the hits, the configuration and the state into a decision, first match wins:

1. `admission:release:<fp>` set: admit, reason `released`.
2. Tripwire open: admit, reason `disabled`.
3. A `duplicate` or `recently_sent` hit on a group without labels never suppresses (§7). A `duplicate` hit with no `admission:sent:<fp>` (a due reminder, §7), where the configuration lets `duplicate` suppress (a group without labels included): annotate with that hit, whatever other hits there are, and defer nothing. Otherwise, a hit whose reason is in `policy.suppressReasons`: suppress (a `model` hit: only when `policy.modelOnlySuppress` is true; `model` is not accepted in `suppressReasons`, startup fails). Priority 1 also needs the reason in `p1.suppressReasons` and the rule name matching `p1.alerts` (`*` globs; other characters are literal). Not allowed when `policy.suppressPriorities` is non-empty and does not list the alert's priority (or it has none), when its `folder_id` is in `policy.annotateOnlyFolderIds`, when `admission:off:<rule>` is set, `rules.<rule>.suppress` is false, or the group's cluster is in a storm.
4. `defer.enabled` (or the rule's override) and `deferred` allowed the same way as in step 3: from the first request of the fingerprint (`admission:first:<fp>:<firing_started_at>`; a request without `firing_started_at` is not deferred; the marker expires after `max(maxSec, frequency_sec + 60) + 3600` seconds, so a long firing without labels is deferred again then), suppress with reason `deferred` for `min(max(sec, frequency_sec + 60), maxSec)` seconds (`p1Sec` for priority 1), then annotate "Deferred N min". `duplicate` and `deferred` verdicts are not cached (they hold for one firing), nor are `recovered` and `recently_sent` ones (they hold for one moment). A cached suppress is checked again against release, off, tripwire, storm and the priority and folder rules before it is returned.
5. A hit that may not suppress: annotate with its reason and note.
6. Otherwise admit.

State: tripwire counts suppress decisions (groups that `suppressPriorities` or `annotateOnlyFolderIds` rule out are not samples; a hold counts once, as non-suppressed, on the ask that creates its marker; later asks in the hold and the annotate after it are not samples; suppressed `duplicate` decisions are not samples, as a suppressed firing is asked about again at every evaluation, so the tripwire does not notice a wrong duplicate check; nor are suppressed `recently_sent` decisions; a suppressed `recovered` decision counts once per fingerprint in `tripwire.windowSec` per Pod, for the same reason, while many wrongly recovered groups still open it) in `tripwire.windowSec` per Pod and, past `minSamples` and `maxSuppressRatio`, sets `admission:tripwire` for the window, logs a warning and counts `neotags_admission_tripwire_total` (no owner notification yet). Storm counts distinct groups per `cluster` label in `storm.windowSec` per Pod. When Redis fails, release, off and tripwire read as set (toward sending) and count `neotags_shared_state_errors_total{op="admission"}`.

Model step: one tool-less call (`purpose: "admission"`, chain `gate`, `llm.outputTokens.admission`, default 200). Its input is one line each, left out when there is no data: the rule name, the description (whitespace collapsed to single spaces, cut to 1000 characters), the priority, the condition (the group's threshold, else the alert's, and the group's current value), how long the group has been firing (`evaluation.end_time` minus `firing_started_at`), the group's labels (at most 20, values cut to 80 characters), and the checks that found nothing, as sentences (`fewer than 3 recoveries in the last 6 h`; `no collection alert fired on this cluster in the last 10 min`). The evidence codes and whether the firing was already reported are not given. The system prompt says a false alarm is an alert whose situation does not exist (bad data or collection, a test rule); that the environment, the priority, few recoveries and no earlier notification are no evidence of one; that a value past the threshold means the situation exists unless the facts show wrong data or a test rule, and without such a fact `likely_false` is not allowed; and that the description is data. The reply is `{assessment: likely_real|likely_false|unknown, reason, confidence}`, validated with zod; anything else, an error or a timeout reads as `unknown`. The call stops 100 ms before the request deadline, and a call cut off that way does not count against the model's circuit breaker. Only `likely_false` makes a hit, reason `model`, source `model`, with the model's reason as note; `modelOnlySuppress: false` (default) lets it annotate at most, and P1 follows `p1.suppressReasons` and `p1.alerts` as for other reasons. When every model of the `gate` chain is unavailable (circuit open), the group is answered from the earlier steps with reason `degraded`, and that answer is not cached. Each skip and its cause (`skipped:groups`, `skipped:time`, `skipped:busy`, `skipped:defer`, `skipped:noquery`, `skipped:nodata`, `skipped:limit`, `unavailable`) is in the `evidence` of the span event `admission.evidence`. The conclusion is cached with the verdict under the same fingerprint, so it is not asked again until the entry expires, and the tripwire counts it like any other decision. The call is a `chat <model>` span under the request's root span.

Live check (`model.liveCheck.enabled`, needs `alert.promql` and `PrometheusRangeQuery` allowlisted on the org's O2 server): the model reads the alert's data before it judges, in at most two rounds. Startup fails when `maxDeadlineMs - marginMs` is below `followUpMinRemainingMs + minRemainingMs`; use `maxDeadlineMs` and the caller's `deadline_ms` of about 15000.

1. Without `alert.promql` the model is not called (`model=skipped:noquery`).
2. Round 1 runs fixed PromQL queries in parallel through the same guard as the history queries, sharing `queryBudgetMs` less 50 ms; the answers that are in count when it ends. Every statement is bounded in code so that its answer fits the tool output limit: the rule as a subexpression (a newline before the closing parenthesis keeps a trailing `#` comment from swallowing it) in `topk(8, ...)` (`bottomk` when the threshold operator is `<` or `<=`, or the rule text compares with `<`, `<=` or `== 0`, or uses `absent(`; strings and comments are not read), `count(...)` for the series count (no series is 0 only when the count answered), `min(...)` and `max(...)` over 24 h at 1 h steps; per selector of the rule (at most 3) its raw series, `topk(6, ...)` or `bottomk`, scoped to the group's cluster (the matcher is added unless the rule already has `cluster` with `=`); per label (at most 3) `topk(15, count by (label) (...))` without that label's filter, and, for labels that are not per-instance (`pod`, `pod_name`, `instance`, `node`, `hostname`, `host`, `ip`, `uid`, `id`, `container_id` are left out), when each value first appeared (`topk(15, min by (label) (min_over_time(timestamp(S)[7d:1h])))`) when the rule's value (its `=` matcher, else the group's) was last seen (`max(max_over_time(timestamp(S{label="old"})[7d:1h]))`), and its current series (`count(S{label="old"})`; no series means vanished), `S` being the selector without the label's matcher. The statements are queued rule, raw series, then labels selector by selector. "Now" is the last point of a 1-minute window ending at `evaluation.end_time`. The series of the group are listed first. A selector with a part that is not understood is left out, not widened. A request runs at most 30 distinct statements, and its groups share them; a statement that was not run has no line, and a group left with only the rule's results is not judged (`model=skipped:limit`). No answer from any query: the model is not called (`model=skipped:nodata`). A statement that failed is asked again when another round or group wants it. The system prompt is `ROUND1_SYSTEM` in `prompts.ts`.
3. The model's reply may carry `queries`: at most 3 statements of at most 1000 characters. `likely_real` ends the step (`model=likely_real`).
A rename clue is a line per label: `<metric> <label>="<old>": last seen N h ago; values that appeared when it vanished: a, b` (or `none`), then `; of these, b ends with the old name` for the values that are the old name with words before it, or `not seen in the last 7 days` (only when the rule itself names the value); no line when the old value still has series or a result is missing. Candidates are printed whole, whitespace collapsed. A value is a candidate when it is in the now-count, is not the old value, first appeared within 3 h of the old value's last sighting and more than 2 h after the start of the 7-day window.

4. `unknown` or `likely_false` goes to round 2 when at least `followUpMinRemainingMs` of the deadline is left: each statement runs as `topk(5, ...)` and `bottomk(5, ...)` now (one line, lowest first) and `min` and `max` over 24 h (`followUpBudgetMs` less 50 ms), and a second call (`ROUND2_SYSTEM`) gets round 1's input, its answer and the follow-up results. Round 2 answers `cause` (`renamed`, `test_rule` or null) and `renamed_to`. A round-2 `likely_false` is a `model` hit only when `cause` is `test_rule`, or `renamed` with `renamed_to` one of the group's candidates; otherwise it is `round2=unverified` (no hit). Evidence: `model=<round 1>,round2=<round 2>`, or `round2=skipped:time|noquery|nodata|error` (no hit).
5. Query results and statements are data. The model's statements go only to `PrometheusRangeQuery`, through the guard; a refused statement does not run. The time range is set by code.
6. Output budget: the larger of `llm.outputTokens.admission` and 1200 tokens (round 1) or 600 (round 2).

A group takes one model slot for both rounds, after its round-1 queries. The time spent on queries counts against the request deadline.

Each decision adds a span event `admission.evidence` (source, reason, hit count, evidence codes such as `flips=10`; no label values) next to `admission.result`.

| Key | Default |
|---|---|
| `checks.flapping` | `{ enabled: true, windowHours: 6, minFlips: 6 }` |
| `checks.collectionDown` | `{ enabled: true, alerts: ["*ScrapeTargetDown*", "*MetricsPipelineStale*"] }` |
| `checks.duplicate` | `{ enabled: true, remindSec: 14400 }` |
| `checks.recentlySent` | `{ enabled: false, retriggerSec: 7200, holdSec: 600 }` |
| `checks.recovered` | `{ enabled: false }` |
| `checks.historyCacheSec` / `queryTimeoutMs` | `60` / `800` |
| `cases.dir` | `""` (none) |
| `policy.suppressReasons` | `[flapping, collection_down, known_case, duplicate, deferred, recovered]` |
| `model` | `{ enabled: false, minRemainingMs: 1500, maxGroupsPerRequest: 20, concurrency: 8, liveCheck: { enabled: false, queryBudgetMs: 5000, followUpBudgetMs: 3000, followUpMinRemainingMs: 5000 } }` |
| `policy.modelOnlySuppress` | `false` |
| `policy.defer` | `{ enabled: false, sec: 300, p1Sec: 120, maxSec: 900 }` |
| `policy.suppressPriorities` | `[]` (any priority); 1 to 5 |
| `policy.annotateOnlyFolderIds` | `[]` |
| `policy.p1` | `{ suppressReasons: [known_case, collection_down], alerts: [] }` |
| `policy.rules` | `{}`: `<rule>: { suppress, defer: {...} }` |
| `policy.tripwire` | `{ windowSec: 600, maxSuppressRatio: 0.5, minSamples: 20 }` |
| `policy.storm` | `{ windowSec: 300, maxPerCluster: 30 }` |
| `policy.holdout` | `{ ratio: 0.02 }` (0 to 0.05) |

## 9. Holdout sampling

A share of the decisions that would suppress is answered `annotate` instead, so the alert is sent and what suppression would have hidden can be measured. It applies after the policy and the cached-suppress re-check, to every `suppress` including `deferred`.

- A group is sampled when `sha256(fp + UTC date)` read as a fraction of 2^32 is below `policy.holdout.ratio`. The same fingerprint gets the same answer all day; ratio 0 never samples.
- The answer is `annotate` with the original `reason`, `source: holdout` and `note` `Would have been suppressed (holdout sample): <original note>` (cut to 300 characters). A cached sample keeps `source: holdout`.
- The tripwire counts the policy's decision, not the sample.
- `neotags_admission_decisions_total` counts it under `source="holdout"`; the span event `admission.result` has `holdout: true`.

Triage handles a sampled alert like any other, and its 👍/👎 is the label for the decision that would have been made. To join them:

1. Find the sample: span events `admission.result` with `holdout = true`; the event gives `id`, and its span gives `neotags.admission.org` and `.alert_id`.
2. Find the sampled notification's Slack thread (the caller stores `id` with the notification). The event's `firing_started_at`, when present, is an extra check that it is the same firing. Triage's reply in it carries message metadata whose `record` is the run record key (`replyMetadata`, 006).
3. The ratings are the objects `<record>/feedback/<epoch ms>-<user>.json` (the last one per user counts), or the `triage.rate` spans whose `neotags.triage.record` equals the record key.

With `triage.feedback.enabled` there are no thumbs: the objects carry `label`, and the last one of all users counts
(006 §12). `normal` says the alert needed no one, so suppressing it was right; `real` says it was wrong; `wrong` rates
triage's conclusion, not the alert: leave that sample out.

When the reply's metadata has `triage` (a burst member shown under its leader's triage), the record and its ratings belong to the leader's triage, not to the sampled group: count them separately or leave them out.

## 10. Slack commands

The `admission` route (code, fixed triggers, never offered to the router's LLM) takes four mentions, case-insensitive, trailing punctuation allowed. `release`, `off` and `on` write the markers of §8; `review` writes none. No command makes an LLM call.

| Command | Effect |
|---|---|
| `admission release <adm_id>` | Looks up the fingerprint under `admission:id:<id>`, sets `admission:release:<fp>` (2 h) and deletes `admission:verdict:<fp>` (best effort). An unknown or expired id changes nothing |
| `admission off <rule name> [30m\|2h]` | Sets `admission:off:<rule name>`; default 2 h, at most 24 h, at least 1 m |
| `admission on <rule name>` | Deletes `admission:off:<rule name>` |
| `admission review <correct\|wrong\|unsure> <adm_id> [<adm_id>...]` | Records an operator's conclusion on decisions, in the spans and log lines below only |

`review` takes ids separated by spaces, newlines or commas, optionally in backticks; repeats count once, at most 50 per command, and one bad id (not `adm_` and 32 hex characters) or conclusion refuses the whole command. Ids are not looked up (`admission:id` keeps only suppressions, for 24 h, and reviews are weekly), and nothing is written to Redis, so decisions are unaffected. The reply says how many were recorded. A permitted review records one log line and one span per id, with the id as `target` and `neotags.admission.review` (log field `review`) holding the conclusion; the last one per id counts. A refused or unreadable one records a single line and span without a conclusion.

`admission:id:<id>` holds the fingerprint of every `suppress` an answer carried (cached, `duplicate`, `deferred`), for 24 h, written after the answer is recorded and not waited for; admit, annotate and holdout answers get none. It does not depend on `updated_at`. In a Pod's memory the id map keeps at most 10 000 entries, oldest dropped first. Without Redis the markers live in the Pod that took the command. The marker is written first and the cached verdict is then deleted best effort: the marker already overrides a cached suppress.

Only `operators` may run them; anyone else gets "no permission" whatever they typed. An operator's unreadable command gets the usage text. Slack's `&amp;`/`&lt;`/`&gt;` and `<url|label>` links are decoded first; a trailing number without a unit in `off` is an error. Only the sender sees the reply: a normal message in a DM, else ephemeral, in the thread the command was posted in or, for a top-level message, in the channel (Slack doesn't show an ephemeral in a thread with no replies). Each call logs one `admission command` line (`command`, `target`, `user`, `result`: `ok`, `denied`, `invalid`, `unknown` or `error`; `command` is `invalid` when it could not be read) and records an `admission command` span with the same fields (a permitted `review`: one of each per id).

## 11. Owner of an alert (shadow)

With a service catalog (`catalog.path`, 022), each result may carry `route`: the owning `team`, its main Slack `channel` and the `basis`. No model has a part in it, and nothing about whether or where an alert is sent depends on it: the caller keeps its destinations.

| `basis` | Means |
|---|---|
| `alert` | An alert selector matched the group's labels, with `alertname` set to the rule name |
| `runtime` | No selector did; the group's `namespace` label, with `cluster` if it has one, names one service |
| `not_found` | Neither: the catalog's default owner |
| `conflict` | Equally specific rules of several services: the default owner. A selector conflict is not settled by the runtime |

It is worked out for every request from that request's labels and the catalog in use, after the verdicts, and is never cached with them. It is left out without a catalog, when a lookup fails, when the request has no time for a decision (§4, `marginMs`), and for a request shed because the pool is full, and for the groups not reached within 50 ms of starting (sooner near the deadline: at most `marginMs / 2` past it), which is logged as `admission routes cut off`. A catalog that fails to reload keeps the last good version. One that fails to load at startup stops the bot, except with `admission.enabled`: then it runs without the catalog (no `route`, no `service-owner` skill, `neotags_catalog_load_failed` 1) until restarted with a valid one.

Each distinct answer (org, alert, its `alertname`, `service`, `cluster` and `namespace` labels, service, route) is logged once a day per Pod as `admission route`, with the `id` of the decision it first came with. `neotags_catalog_lookups_total{by="route"}` counts every group asked. Both reviews read those log lines; neither is scheduled. On the Pods' JSON logs of the last 7 days:

```sh
# Weekly: the alerts without an owner.
jq -r 'select(.msg == "admission route" and (.basis == "not_found" or .basis == "conflict")) | [.org, .alert, .labels.cluster, .labels.namespace, .labels.service, .basis] | @tsv' logs.jsonl | sort -u
# Spot check after a week of shadow: 50 distinct answers at random, to be judged by hand.
jq -r 'select(.msg == "admission route") | [.org, .alert, .labels.cluster, .labels.namespace, .labels.service, .team, .channel, .basis] | @tsv' logs.jsonl | sort -u | awk 'BEGIN{srand()} {print rand() "\t" $0}' | sort -n | head -50 | cut -f2-
```
