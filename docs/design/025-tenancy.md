# Moose — Design 025: A tenant on every row

Status: **phase 1 built** (the column, the policies, the scope); one tenant, `default` · Date: 2026-12-27 · Builds on: 019 (PostgreSQL) · Amends: none

Every table says whose row each row is, before there is more data to sort out. Only the tenant `default` exists and code refuses any other, so behaviour does not change. §5 is what has to happen before a second one may exist.

## 1. Decisions

| # | Decision |
|---|---|
| T1 | One database and one schema for all tenants; each row carries `tenant_id`. |
| T2 | PostgreSQL keeps tenants apart, by row level security. No query names the tenant, so none can forget it. |
| T3 | Code sets the tenant per transaction, in one place (`Database`). It never comes from a model, a message or a request parameter. |
| T4 | Unset means `default`, for reads and writes alike: Pods of the version before set nothing. |
| T5 | The existing keys stay in this release (§5). Until they change, only `default` runs. |

## 2. The tables

`migrations/20270101000000_tenant_id.sql` gives each of the 28 tables:

- `tenant_id text NOT NULL DEFAULT coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default')`. No `INSERT` had to change. `nullif`: once a transaction has set the parameter, it reads `''` on that connection afterwards, not NULL.
- a `CHECK` on the format: lowercase letters, digits and `-`, not starting with `-`, at most 63.
- row level security with one policy, `tenant`, whose `USING` and `WITH CHECK` compare `tenant_id` with the same expression.

`schema_migrations` is not tenant data and has none of it.

**Cost of the migration.** `current_setting` is stable, not volatile, so PostgreSQL evaluates the default once and stores it in the catalog: no table is rewritten, or scanned for `NOT NULL`. The checks are added `NOT VALID`, which skips the scan of old rows (all get `default`) and still checks every new or updated one. A later migration may `VALIDATE` them. All table locks are taken first and kept until the commit, a moment later.

**Not forced.** `moose_owner` owns the tables and must see every row: migrations, backups, repairs. The bot's `moose_app` owns nothing, so the policies apply to it. For the owner, members of its role, superusers and `BYPASSRLS` they do nothing. The bot asks `row_security_active` at its schema check and logs a warning; before a second tenant exists, that must become a refusal (§5).

## 3. The tenant of a transaction

`src/db/tenant.ts`: `withTenant(id, fn)` runs `fn`, and the async work it starts, as tenant `id`; `currentTenant()` is `default` outside of one.

- `Database` sends `set_config('app.tenant_id', <id>, true)` after each `BEGIN`, for the default tenant too. `true` ends it with the transaction, so a pooled connection carries nothing over. If it fails, nothing else runs.
- Another tenant inside an open transaction throws, and so does a query on a transaction handed to another tenant's code.
- An id of the wrong format throws before anything runs.
- **Only `default` runs.** `Database.transaction` throws for any other tenant before it connects. The option that lifts this, `anyTenant`, is for tests; a test fails when something under `src/` outside `src/db/` names it, or calls `withTenant`.

## 4. What row level security does and does not cover

| | |
|---|---|
| Claims (`FOR UPDATE SKIP LOCKED`) | Other tenants' rows are filtered out before any is locked. `FOR UPDATE` needs the policy for updates as well; the one policy is for all commands |
| Triggers | They run as the caller and read no table. `actions_fixed` lists its columns, so it now includes `tenant_id`. In other tables the policy's `WITH CHECK` keeps the bot from moving a row to another tenant |
| Append-only tables | `moose_app` still has no `UPDATE` or `DELETE` on them |
| **Unique and primary keys** | **Not covered.** They compare all rows, seen or not (§5) |
| **Foreign keys** | **Not covered.** PostgreSQL checks them as the tables' owner, so a row may refer to another tenant's (§5) |
| **Advisory locks** | **Not covered.** Two tenants with the same key wait for each other |
| Query plans | Only leakproof operators may use an index ahead of the policy. Those on our indexed columns (`text`, `uuid`, `bigint`, `timestamptz`) are. A cast of a column, as in `a.id::text = b.session_id`, is not when `a` is joined in the same query: compare columns of one type |
| Other readers | The console, the runners and the executors go through Moose's APIs; none connects to the database |

## 5. Before a second tenant

A key that is not per tenant lets one tenant's row block another's. `ON CONFLICT DO NOTHING` then silently writes nothing, and the caller, which looks for the row it met, does not find it; `DO UPDATE` fails on the policy.

The keys cannot simply be replaced. `ON CONFLICT (source, dedupe_key)` needs exactly that key while Pods that use it run. And with both the old and the composite key in place, an `ON CONFLICT` on one can still raise `unique_violation` on the other when two transactions insert at once. So:

| Release | Migration | Code |
|---|---|---|
| **1** (this) | the column, policies | sets the tenant; keys as before |
| **2** | none | Whatever inserts under a key of the first table below runs its transaction again on `unique_violation` (SQLSTATE 23505). `DO NOTHING` names no key |
| **3** | adds the composite keys beside the old ones, and composite foreign keys | `ON CONFLICT` names the composite keys; still retries |
| **4** | drops the old keys and foreign keys | may lift the refusal of other tenants, with the rest of this section done |

Each release's Pods work with the next one's schema. None may be skipped in a rolling upgrade.

**Keys that must start with `tenant_id`** (added in release 3, the old ones dropped in release 4):

| Table | Key today | `ON CONFLICT` in the code |
|---|---|---|
| `inbox_events` | UNIQUE `(source, dedupe_key)` | names it |
| `session_leases` | PRIMARY KEY `(session_id)`, a text | any |
| `reply_outbox` | UNIQUE `(idempotency_key)` | names it |
| `timers` | UNIQUE `(key)` | names it |
| `workspace_jobs` | UNIQUE `(idempotency_key)` | any |
| `identities` | PRIMARY KEY `(email)` | any |
| `identity_accounts` | PRIMARY KEY `(platform, account)` | names it; any |
| `identity_link_codes` | UNIQUE `(platform, account)` | names it |
| `session_keys` | PRIMARY KEY `(key)` | any |
| `gitlab_reconcile` | PRIMARY KEY `(project)` | names it |
| `runner_seen` | PRIMARY KEY `(name)` | names it |
| `actions` | unique index `actions_target_lock` `(cluster, namespace, name)` | none |
| `alert_incident_members` | UNIQUE `(firing)` | none |
| `code_changes` | UNIQUE `(branch)`; unique index `code_changes_mr` `(project, mr_iid)` | none |
| `merge_reviews` | PRIMARY KEY `(project, mr_iid)` | names it |

`actions_target_lock` keeps two actions off one resource. It may become per tenant only if a cluster belongs to one tenant.

**Keys that may stay**: they hold a random id, a sequence number or the hash of a random code, or start with the id of a row that is the tenant's own.

| Table | Key |
|---|---|
| `inbox_events`, `reply_outbox`, `timers`, `workspace_jobs`, `sessions`, `session_merges`, `write_controls`, `tasks`, `actions`, `alert_incidents`, `alert_incident_members`, `task_handovers`, `code_changes`, `incident_records`, `review_findings`, `session_erasures` | PRIMARY KEY `(id)` |
| `session_entries`, `task_events`, `action_audit` | PRIMARY KEY `(seq)` |
| `identity_link_codes` | PRIMARY KEY `(code_hash)` |
| `workspace_jobs` | `workspace_jobs_active` `(session_id, kind)` |
| `write_controls` | `write_controls_one_resume` `(stop_id)` |
| `tasks`, `incident_records` | UNIQUE `(session_id)` |
| `alert_incident_members` | `alert_incident_primary` `(incident_id)` |
| `task_handovers` | `task_handovers_open` `(task_id)` |
| `code_changes` | `code_changes_live` `(session_id, repo)` |
| `action_follow_ups` | PRIMARY KEY `(action_id)` |

**Foreign keys that must include `tenant_id`** (release 3; each needs a unique `(tenant_id, <key>)` on the table it refers to): `identity_accounts` → `identities`; `sessions`, `session_keys`, `session_merges` (both), `session_entries` → `sessions`; `write_controls` → `write_controls`; `task_events` → `tasks`; `action_audit`, `action_follow_ups` → `actions`; `alert_incident_members` → `alert_incidents`. The columns that point at a row without a foreign key need nothing: queries follow them under the policy.

**Also before release 4:**

- the bot refuses to run as an account that bypasses the policies, instead of warning
- the workers (inbox, replies, timers, job queue, follow-ups, retention, schedules) loop over the tenants; today each transaction of theirs is the default tenant's
- the entries learn the tenant from what they verified: the Slack workspace, the webhook's secret, the API key, the runner's token
- keys outside PostgreSQL get the tenant: Redis (`<bot>:…`: dedupe, session locks, triage state, verdict cache, peer tasks, cluster queries), artifacts in S3 (`jobs/`, `triage/`), in-memory caches and per-Pod limits
- advisory locks include the tenant: `tasks`, `timers`, incident scopes, action proposals and claims. The write controls' lock and the reply claim's may stay shared; they only wait longer
- `/metrics` gauges read from the tables are per tenant, or summed over them
- configuration per tenant, and the administration of tenants

## 6. Adding a table

[migrations/README.md](../../migrations/README.md) has the statements. `test/tenant.test.ts` fails when a table lacks the column, the check, row level security or the policy: from the files, without a database, and from the catalog in CI.
