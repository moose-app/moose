# Moose — Design 026: Extensions

Status: **built** · Date: 2026-12-27, relay routes, agents and wakes added 2026-12-30 · Builds on: 019 (PostgreSQL), 023 (the actions audit log) · Amends: none

A deployment may need something this repository should not have: an integration with a system only it runs, a copy of the audit log somewhere else. Until now that meant a fork. With this design the bot can be started by another program, which hands it **extensions**: code that gets a few well-defined things from the bot and adds HTTP routes, metrics, background work and ways to reach other teams' agents.

The interface is [`src/app/extension.ts`](../../src/app/extension.ts). The published image has no extensions, and without any the bot behaves as before.

## 1. Decisions

| # | Decision |
|---|---|
| E1 | Extensions are passed to the bot in code. Nothing is loaded by name from configuration or a directory, so configuration alone never runs new code. |
| E2 | An extension runs in the bot's process and is trusted like the bot. What it is handed is kept small so that it depends on little and gets no secret by accident. **This is not a sandbox**: code in the process can read the environment, the memory and the files. Do not run an extension you would not merge. |
| E3 | What is wrong at startup stops the startup: a bad name, configuration for an extension that is not there, a setup or start that throws. |
| E4 | An extension cannot take over anything of the bot's: its routes, environment variables, configuration and tables have names of their own. |
| E5 | New hooks are added when an extension needs them, here first and with a test. An extension does not patch the bot. |

## 2. Starting the bot

[`src/app/index.ts`](../../src/app/index.ts) exports two functions, both taking `{ extensions?, config? }`:

- `runApp` is for a process that is the bot. It adds what belongs to a process: tracing, SIGTERM and SIGINT, and the exit code. `src/index.ts` calls it.
- `createApp` starts the bot inside any process and returns `{ stop() }`. It installs nothing process-wide. When it cannot start, it closes what it had opened and throws.

An entry point of one's own:

```ts
import { runApp, type Extension } from "./app/index.js";
import { header, keyMatches, sendJson } from "./entries/http.js";

const hello: Extension = {
  name: "hello",
  setup: ({ env, log }) => {
    const key = env("API_KEY");
    if (!key) throw new Error("EXT_HELLO_API_KEY is not set"); // no route without a key to check
    return {
      routes: {
        "/ext/hello/ping": async (req, res) => {
          if (!keyMatches(header(req, "x-key"), key)) return sendJson(res, {}, 401);
          sendJson(res, { pong: true });
        },
      },
      start: () => log.info("hello"),
    };
  },
};
await runApp({ extensions: [hello] });
```

It must use the same copy of the bot's modules as the bot itself: two copies have two `PgTx` classes and two transaction scopes. If it uses AWS Secrets Manager, it merges those values into `process.env` before `runApp`, as `src/index.ts` does.

## 3. What an extension gets and gives

| | |
|---|---|
| Name | `^[a-z][a-z0-9-]{0,31}$`, unique |
| `ctx.config` | `extensions.<name>` of the configuration file, checked by the extension's zod schema. An error names the field and the rule, never the value. Without a schema, a section is refused |
| `ctx.env("API_TOKEN")` | `EXT_<NAME>_API_TOKEN`, dashes in the name as underscores. Values from AWS Secrets Manager count, any variable name is allowed there. A variable that would belong to a longer-named extension (`a` asking for one of `a-b`) is refused |
| `ctx.log` | the bot's log, with `extension: <name>` on each line |
| `ctx.db` | transactions on the bot's pool; `pgTx(tx).query(...)`. Absent without `database` |
| `ctx.audit` | the actions audit log, in order (section 5). Absent without `database` |
| `ctx.sessions.wake` | wakes a Slack thread (section 7). Absent without `database` |
| `ctx.redis` | the bot's Redis client, whose keys all start with `<bot>:`; prefix them further with the extension's name. Absent without `redis`. Its options hold the password: do not log it |
| `ctx.files` | the artifact store. Absent without `artifacts.s3` |
| `ctx.keyInUse(key)` | whether a key is already another caller's or signs something else. An extension that gives keys to callers refuses to start on one that is: a key names one caller |
| `ctx.bot` | the bot's name, this Pod, how long a request on the relay port may be held, whether spans may carry content, and the `iss` of the tokens that name an asking user, which no other token may use |
| `routes` | below `/ext/<name>/` on the API port (`o2Gateway.port`), which opens for them if nothing else has. **Each handler authenticates its callers.** |
| `relayRoutes` | below `/<word>/v<n>/` on the relay port (`peerRelay.port`), which opens for them if nothing else has: for what runs outside and dials in. The bot's own words (`runners`, `clusters`, `executors`, `connectors`) are refused. The port is the one that faces other networks: **each handler authenticates its callers and bounds what it reads** |
| `peers` | other teams' agents ([031](031-direct-a2a.md)): `consult` gives a run its tools and notes, `routes` lists agents that are routes of the router too |
| `onWake` | takes the wakes (section 7). Needs `database` |
| `metrics` | lines added to `GET /metrics` on that port; the port alone does not open for them. A function that throws is left out and logged |
| `start`, `stop` | background work |

The Helm chart opens the API port in the Service and NetworkPolicy only for the features it knows. A deployment whose only use of that port is an extension adds both itself. For the relay port, list the prefixes in `peerRelay.extensionPaths`: the chart then opens it and routes them.

What an extension needs from the bot's code it imports from `src/app/index.ts`, the one interface that is kept stable. Names of an extension's agents share one namespace with routes, and tools one with all of a run's: a clash of the first stops the start, and of two tools the first is kept.

## 4. Order

1. Names and configuration are checked before anything is opened.
2. `setup` of each extension, in the order given, then `start` of each, before a port listens or the bot takes work; replies already due may be delivered and expired content purged meanwhile. So a start that is slow or fails leaves no accepted work to abort, and a new Pod is not ready before it. The database may not be reachable yet. `start` cannot wait for a request to one of its routes, and should return soon: the chart's liveness probe restarts a Pod whose port is still closed after about 50 seconds. Long work goes on in the background.
3. The bot's own parts start, then the log says `moose started`. A signal during step 2 stops here instead.
4. On shutdown, new requests on the API port get 503 and `stop` runs in reverse order, while the bot's runs drain. The database closes after both. Each `stop` has 5 seconds, and all of them 10 seconds together, which each extension still to stop shares equally; one that fails or takes longer does not keep the others from stopping, and makes the exit code 1. The relay port is different: it is served until it closes, after the drains, so that results of work under way still arrive. An extension stops handing out work there in its `stop`, and goes on taking results after it. Its tools may be called after `stop` too, by runs that are draining.

When the start fails, `stop` is called for every extension whose `setup` returned, whether or not it was started. A `stop` that comes while a `setup` or `start` is under way waits for it, also at most 5 seconds of the 10; what that one then throws is logged.

## 5. Reading the audit log

`ctx.audit.read({ afterSeq, limit })` returns the entries of `action_audit` after a cursor, oldest first. A reader that keeps the last `seq` it has dealt with never misses an entry.

This needs care, because `seq` is given out when an entry is inserted and the entry shows when its transaction commits. Entry 6 can be visible while 5 is not. A reader that moved on to 6 would never see 5.

Comparing the row's `xmin` with `pg_snapshot_xmin()` is the usual answer, and is wrong here. It assumes that the lower `seq` has the lower transaction id. A transaction gets its id at its first write, and an action's step often writes other tables before the log:

| | Transaction A | Transaction B |
|---|---|---|
| 1 | | changes an action: id 100 |
| 2 | changes an action: id 101 | |
| 3 | logs: `seq` 5 | |
| 4 | | logs: `seq` 6, commits |

The oldest running transaction is now 101. Entry 6 has `xmin` 100 and passes, and 5 is skipped.

So the reader goes by the numbers themselves:

1. Read. If no number is missing after the cursor, that is the answer.
2. If one is missing, look in `pg_locks` for a transaction that is writing to the table. An `INSERT` locks the table before it takes a `seq` and holds that lock until its transaction ends.
3. If there is one, return only what comes before the first missing number. The next read tries again.
4. If there is none, every missing number's transaction has ended. Read once more, up to the last number seen before: an entry that has arrived is there, and one still missing was rolled back.

It takes no lock, so it never delays an approval. The cost is that a transaction left open holds the feed back. The database ends an idle one after five times `queryTimeoutMs`. Gaps are only passed at a moment when nobody writes, which is most moments for a log written by people's decisions; a log written without pause would need another way.

## 6. Tables

An extension brings its own migrations: a directory, and a migrations table to record them in. `migrate({ url, dir, table, log })` applies them with the migration account, after the bot's own, and `pendingMigrations(tx, dir, table)` tells the running extension whether they are applied ([`src/db/migrate.ts`](../../src/db/migrate.ts)). The bot's `migrate` command and its schema check see only the bot's. With the chart, set `databaseMigration.args` to the image's own migrate command, or the hook Job applies only the bot's.

- Its tables start with a prefix of its own.
- They do not alter, reference or put triggers on the bot's tables. The bot's migrations do not know about them, so a foreign key would make a later change of the bot fail.
- It reads and writes the bot's data through what `ctx` offers, not with SQL on the bot's tables, which change without notice.

These are rules for the author. The migration account owns both sets of tables, so the database does not enforce them.

## 7. Waking a thread

A run cannot wait for hours, and a Pod does not live for ever. An extension that waits for something keeps it in a table of its own. When it ends, one transaction records the end and calls `ctx.sessions.wake(tx, { key, thread, data })`. `onWake` then gets the wake on some Pod, and returns one of these:

- **A text:** it is posted in the thread.
- **An agent's answer** (`{ from, text, post }`): Moose goes on with the request in the thread. The route that took it runs again with the answer as untrusted text, and posts its own (031 §4). `post` is posted instead when it cannot. This needs `thread` as `PeerPlace.thread` gave it, with `asked`; without that, `post` is posted.
- **Nothing:** nothing happens.

What holds for all of them:

- The wake is stored in the inbox (019 §1) in that transaction, so it happens if and only if the end was recorded. A `key` used before changes nothing.
- `onWake` may run more than once: when it throws (five more tries, over some 20 minutes; then the wake is dead and logged) or its Pod stops. Its text is posted once, by the reply outbox, in the transaction that completes the wake. A run that goes on is an inbox event of the thread's own, stored in that transaction: it takes its turn with the thread's messages, and is tried three more times.
- Wakes of one thread are taken one after another. They have an inbox session of their own, so one that fails holds back no message of the thread's.
- Take an extension out of the build only when no wake of its waits: without its handler they stay queued (`moose_inbox_oldest_queued_seconds`), and are cleared by hand ([database.md](../database.md)).
- Post only what everyone in the thread may read. `PeerPlace.thread` is there only when the run's own answer goes to that thread.

The bot's direct A2A (031 §4) is built on this.
