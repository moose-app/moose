# OpenObserve: assistant panel and alert triage

Both are off by default.

## OpenObserve AI assistant

With `o2Gateway.enabled`, a second HTTP server on `o2Gateway.port` (3001) serves OpenObserve's AI assistant panel: O2 forwards each chat turn to `POST /o2_agent/o2/query/stream` and pipes the answer, an SSE stream, to the browser. The contract (request, pre-stream errors, events) is [docs/design/002-o2-gateway-contract.md](design/002-o2-gateway-contract.md). Every request needs `x-o2-agent-key` = env `O2_AGENT_API_KEY`; keep the port in-cluster. Each turn is one agent run (RunManager) with the `agent.entries.o2` skill packs, the MCP tools and the sandbox; runs are rate-limited per `x-o2-user-email`, or per session when O2 could not name the user (`agent.concurrency.perUserPerHour`); emails in `agent.concurrency.exemptUsers`, such as an eval runner's, are not counted but still wait for the global `total`. Anyone holding the agent key can send any `x-o2-user-email`, so an exempt email is only as private as that key. `o2Gateway.orgs` maps O2 org identifiers to the MCP server that queries each: the run is told the user's org (from the page context's `org_id`), and only that org's SearchSQL results get the panel's "View in Logs" button and may be opened on the user's page (the `open_query_in_o2` tool, sent as `navigation_action` before `complete`). Likewise `open_dashboard_in_o2` opens a dashboard and `open_alerts_in_o2` the alerts list, the alert history or an alert's status page, but only one that a list call against the user's org returned in the same turn. `o2Gateway.auth` picks whose identity runs query O2 with: `service` (default) uses the MCP servers' configured headers for every org; `user` uses the asker's own O2 permissions, through the per-turn `x-o2-user-token` O2 signs, on the page org's server only (contract §7). In `user` mode a turn without a usable token, or from an org not in `o2Gateway.orgs`, is refused with `503 user_auth_unavailable`, never answered as the service account; switching back to `service` is the rollback. Closing the connection (the panel's Stop button) cancels the run; `POST /o2_agent/sessions/{id}/cancel` cancels by session, and `POST /o2_agent/feedback` logs one `o2_feedback` event per vote. When no model is available the answer is the context package written by code, over a normal stream. Answers, and every text code writes, are in Chinese when the question has a Chinese character, else in English.

## Alert triage (O2 alert threads)

With `triage.enabled`, the bot triages OpenObserve alerts in their own Slack thread ([docs/design/006-alert-triage.md](design/006-alert-triage.md)). O2 posts each alert with message metadata `o2_alert` (the org, alert id, group key, firing start and status); the app gets it as a `message_metadata_posted` event (scope `metadata.message:read`, `metadata_subscriptions` in [deploy/slack-app-manifest.yaml](../deploy/slack-app-manifest.yaml)), so its identity is exact and no message text is parsed. A firing's posts in `triage.channels`, from an O2 platform and org listed in `triage.platforms` (each platform's base URL and its orgs' MCP servers; one bot can triage several platforms), are triaged once per firing: an alert posted to several channels is analysed once, and every thread gets the same reply and rating buttons (shared in Redis across Pods when configured). An alert storm, one alert posting a message per firing group at once, is triaged once too (`triage.burst`): the alert's firings within `windowSec` of its first join that triage until its full run starts, it starts once none has joined for `quietSec`, analyses every group and names them in its reply; the other groups' threads get a short reply linking to it, and the bot spaces its posts a second apart per channel to stay under Slack's rate limit. With `triage.textAlerts`, O2 alerts posted without that metadata (an O2 http destination's, through an incoming webhook) by the listed bots are triaged from their text (`message.channels` / `message.groups` events) when they link to a listed platform; other tools' alerts are left alone. The title, link and posting time stand in for the rule id and onset, posts of one title within `windowMin` are one firing, and the reply says it was identified from the message text. In a triage channel, `@bot triage` in an alert's thread triages that alert on request (posted before the bot listened, already resolved or repeated, or a triage that failed), from its metadata or else its text. In any other thread (a person's report, another tool's post, a routine's notice) it triages the issue the thread reports, from its first message and the replies before the request, in the org the message links to or else `triage.requestOrg` (default: the first platform's org; required when it has several). A thread triaged already gets a pointer to that reply, and `@bot triage again` runs a new triage. Mentions in a triage channel's threads go through the router like any other (see [Routing](slack-requests.md#routing)): `@bot triage` is a fixed trigger, and in a triaged thread a question goes to the `triage-followup` route, while a request for another route (`record this`, a KB question) reaches it. A follow-up is a run of the same source (`phase: followup`), in the triage's session, with the same org's MCP server, that gets the alert, the answer the reply shows (with its full `detail`), the evidence it rests on (each query with its window and the start of its output) and the thread so far; its plain-text answer, in the channel's language, cites the triage's and its own evidence as numbered O2 links. The bot replies in the thread at once, replaces the reply with a first look (a short run, `triage.firstLook`), then with the full triage, and adds 👍/👎 buttons. Both runs are agent runs of source `triage` (`agent.entries.triage` packs, `agent.wallClockSec.triage`), with only the alert's org's MCP server, and answer through `submit_output`: code writes the message. The reply reads top down: the verdict with a short summary, one line each for the problem, cause and impact (and the rule when it is at fault), up to 3 next steps, and the evidence only as numbered links. Every MCP result the model reads is numbered (`[E1]`, ...), the text cites those numbers, and code turns each into a link to the query in O2 as it ran (SQL in the logs page, PromQL in the metrics page, an alert on its page), shortened through O2's short-URL API. `triage.language` (or `triage.channelLanguages` per channel) sets the reply's language, `en` or `zh`. Each triage writes a run record and each rating an object under `triage/` in `artifacts.s3.bucket`; without a bucket they are only logged. A follow-up after a restart reads the run record back (`s3:GetObject` on `triage/*`, next to `s3:PutObject`).

### Faulty alert rules (shadow)

`ruleTickets.mode: shadow` records which triages would have become a Jira ticket for a faulty alert rule
([design 032](design/032-ticket-driven-fixes.md), phase 1a). It writes nothing to Jira or Slack: results go to
PostgreSQL and the log. `on` is refused at startup until filing is built.

```yaml
jira: { projects: [OPS] }
ruleTickets:
  mode: shadow              # off (default) or shadow
  project: OPS              # where tickets would go; one of jira.projects
  channels: [C0000000A]     # required, of triage.channels; a private one also needs slack.allowPrivateChannels
  rules:                    # which alerts are one rule, deployed once per cluster; the first match counts
    - { id: cluster-rules, orgs: [prod], names: ["[*]_{rule}"] }
```

It needs `database` (migrated), `triage.enabled`, and for each MCP server of `triage.platforms`
`PrometheusRangeQuery` and `tools_call` in `allowTools` and `GetAlert` in `innerAllow`.

1. The full run also answers `rule_fault`: `none`, `defect`, `priority` or `noise`. With `off`, its schema is unchanged.
2. Every firing whose full answer a listed channel shows is a row of `rule_firings`, also when the alert was posted to
   another channel first. A false positive of high confidence with a `defect` and a proposed rule change also gets a
   row in `rule_tickets`, with that channel and thread, unless a cluster was unread or the alert belongs to another
   one's incident.
3. For 10 minutes, an incident update or a `triage again` that does not qualify, in whichever channel, or 👎, "real
   issue" or "wrong conclusion" on the triage the row is from, deletes that row. After `triage again`, only that triage
   can have a row: an update of the first one no longer makes one. Then the live rule is replayed at the alert's onset
   and one frequency earlier and later.
4. `outcome` is `fires` (would be filed), `does_not_fire` (the replay does not reproduce the firing) or `not_possible`,
   with `reasons`. While O2 is down the row waits, for a day at most, counted from when the last check became
   possible. A restart loses nothing.

What would be filed, newest first (read-only; the model's text is unreviewed):

```sql
SELECT t.created_at, t.rule_key, f.alert_name, f.onset, coalesce(t.outcome, 'waiting') AS outcome, t.reasons,
       t.answer->>'cause' AS cause, t.answer->>'rule' AS proposed_change,
       t.settings->>'promql' AS promql, t.replay AS checks, t.channel, t.thread_ts, f.rating
FROM rule_tickets t JOIN rule_firings f ON f.id = t.firing
WHERE t.state = 'shadow' AND t.created_at > now() - interval '14 days'
ORDER BY t.created_at DESC;
```

`rating` shows a 👎 that came after the replay; `rule_firings.ratings` has one per triage of the firing. The alert's
name, `rule_key`, the model's text, `reasons` and the stored expression are redacted; where that changes a key, a short hash keeps different rules apart. **Not redacted**: the values
of `group_labels`, also part of `firing`, since the replay must select exactly that group; so whoever can read the tables
sees them. A character PostgreSQL cannot store (NUL, half a surrogate pair) is stored as `U+FFFD`; when a group label had
one, the rule is not replayed (`labels`).

Known limits:

- A 👎, and an answer that should delete a row, are saved with four tries over about 6 seconds. If the database is away
  for longer, they are lost here (the log says `rating not saved` or `firing not recorded`) and the row stays.
- The final reply waits for the record for 5 seconds at most. A 👎 that another replica gets before the record is saved
  does not count.
- Of a triage in a channel that is not listed, only the time is stored. If it deletes a row, `rule_firings` keeps the
  earlier verdict. If the firing had no row in `rule_firings` yet, `rule_overturns` keeps the time of a `triage again`
  that does not qualify, and a listed channel that gets its post later does not record the first triage's answer, not
  even when yet another `triage again` in the unlisted channel agreed with it.
- If O2 is down at every try before the last check became possible, the day counts from the triage. This matters only
  for a rule checked about once a day or less often.
- A 👍 does not take back an earlier 👎 or reason, not even the same person's: the row stays deleted.
- A listed channel that gets its post after the triage ended is covered for 24 hours, and only while the triage state
  lasts (Redis, or the process without it). A 👎 given before that post does not count.

Rows are deleted after 180 days. `/metrics` has
`moose_rule_tickets_total{outcome}` (`waiting`, `dropped`, `would_file`, `not_reproduced`, `not_possible`,
`unlisted_channel`, `private_channel`, `error`) and `moose_rule_replays_total{stage="ticket",outcome}`: `fires`,
`does_not_fire`, `o2_down`, or why the rule is not covered, such as `cron`, `query_type`, `unknown_setting` or
`o2_rejected`. That one means O2 refuses the rule's read or its query for good: the alert is deleted, say, or its
expression is a scalar and it is not one alert per series. O2 v1.3.0 answers 400 to its own timeouts too, so a 400 counts only with a text that names a
bad query or a limit; any other is tried again, like a 401, 403, 408, 429 or 5xx.
