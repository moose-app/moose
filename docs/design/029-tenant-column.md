# Moose — Design 029: A tenant column on every table

Status: **built** (the column only) · Date: 2026-12-28 · Builds on: 019 (PostgreSQL) · Amends: none

Groundwork: rows say whose they are before there is much data to sort out. Tenants are **not** separated yet. Behaviour
does not change.

## 1. Decisions

| # | Decision |
|---|---|
| T1 | One database and one schema; each row carries `tenant_id`. |
| T2 | Tenants will be separated by conditions in the SQL, not by row level security. |
| T3 | `tenant_id text NOT NULL`, lowercase letters, digits and `-`, not starting with `-`, at most 63. |
| T4 | Its default is the transaction's `app.tenant_id` setting, else `0`. Nothing sets it today, and Pods of the version before never will. |

## 2. Not built

Each needs its own change before a second tenant may exist:

- queries that filter by the tenant: the default only fills the column on insert, it limits no read, update or delete
- primary keys, unique constraints, foreign keys and advisory locks that include the tenant: today they span all rows
- the `actions_fixed` trigger does not include `tenant_id`, so nothing stops an update of it
- configuration of tenants, and how an entry learns whose request it has
- keys outside PostgreSQL (Redis, S3, memory)

## 3. The migration

`migrations/20270101*_tenant_id_*.sql`, on 28 tables. `schema_migrations` is the migration tool's and has no tenant.

- **No rewrite.** `current_setting` is stable, so PostgreSQL evaluates the default once, keeps it in the catalog for the
  rows already there, and scans nothing for `NOT NULL`.
- **No scan under an exclusive lock.** A `CHECK` added with its column would read the table, so it is added `NOT VALID`
  and validated in the last files (one per large table), under a lock that reads and writes do not wait for.
- **No deadlock.** Each file is one transaction (`singleTransaction: false`). One `ALTER TABLE` per file means a file
  never waits for a table while it holds another's exclusive lock. One migration for all tables would: the bot's
  transactions lock them in other orders.
