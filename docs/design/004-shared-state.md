# neotags — Design 004: Shared state across replicas (Redis)

Status: **v1** · Date: 2026-12-01 · Amended by: [019](019-state-store-and-coding-runners.md) (§1 there: events that go through its inbox are deduped in PostgreSQL, and every run that writes to a session takes its lock there, not in Redis)

With more than one replica, two pieces of state can no longer live only in a Pod's memory: Slack event dedupe (a retry can land on another Pod and be handled twice) and the one-run-per-session lock (two mentions in one thread can run on two Pods at once). Both move to Redis (or Valkey) when `redis` is configured. Without it they stay in memory, exactly as before: one replica, tests, local runs.

Not shared, on purpose: the global concurrency limit and its FIFO queue, the per-user hourly rate limit and the model circuit breakers stay per Pod (with N replicas a user gets N times the rate limit). Routine leases and period records are already shared, in S3 (003 §7).

## 1. Configuration

```yaml
redis:
  urlFromEnv: REDIS_URL   # rediss://:<password>@<host>:6379
```

- The URL comes from the env var named here (a Kubernetes Secret); `rediss://` turns on TLS. Startup fails when `redis` is set and the variable is missing.
- Client: [ioredis](https://github.com/redis/ioredis), maintained by Redis. Its `commandTimeout`, `enableOfflineQueue: false` and `maxRetriesPerRequest: 0` give the behaviour §4 needs without wrapping every call: each command answers or fails within 500 ms, and fails at once while disconnected instead of waiting in a queue. Connecting (with the TLS handshake) may take 2 s. It reconnects in the background; one warning per outage, one info line when it is back.
- Every key starts with `<bot name>:` (`bot.name`, ioredis `keyPrefix`), so several bots can share one Redis.

The peer task store (§6) uses the same client and configuration; without `redis` it runs in memory, on one replica.

## 2. Event dedupe: `EventDedupe`

`src/entries/dedupe.ts`: `isDuplicate(eventId)` and `forget(eventId)` (a failed task lets Slack's retry run again). The Slack entry awaits both.

| Implementation | Where |
|---|---|
| `Dedupe` | In memory: a bounded TTL set (10 minutes, 10,000 keys), this Pod only. |
| `RedisDedupe` | `SET <bot>:slack:event:<event_id> <pod> NX PX 600000`; seen when the `SET` is refused. `forget` is `DEL`. Every event is also recorded in a `Dedupe` of its own, the answer while Redis fails (§4). |

## 3. Session lock: `SessionLock`

`src/runs/manager.ts`: `acquire(sessionId, runId)`, `release(sessionId, runId)`, `releaseAll()`.

The RunManager always keeps its own in-memory lock (`busySessions`): without `sessionLock` that is the whole lock, as before. With `RedisSessionLock` a run must hold both:

- A queued run whose turn comes (a free slot, its session not busy on this Pod) takes this Pod's lock and its slot, then asks Redis: `SET <bot>:session:<sessionId> <runId> NX PX 60000`. While it asks it counts as running (`stats()`, `wouldQueue()`, `/metrics`).
- Granted: it starts. Refused (the session runs on another Pod): it gives back the slot, keeps its place in the queue, and asks again in 1 s (`lockRetryMs`). Later runs of the same session on this Pod stay behind it. Polling rather than pub/sub: a holder that is killed publishes nothing and pub/sub loses messages while disconnected, so a retry timer would be needed anyway; contention across Pods is rare and a run lasts far longer than 1 s.
- Not fair across Pods: a Pod that releases a session's lock asks for it again at once for its next queued run of that session, ahead of another Pod's next retry. A cross-Pod queue is out of scope (shared queues are not built).
- While the run goes, the lock is renewed every 20 s: `PEXPIRE` only if the value is still the run's id (Lua). A Pod killed mid-run leaves a lock that expires within 60 s. A renewal that finds the lock is not the run's (it expired and another run took it) stops renewing and logs once; the run goes on.
- When the run finishes: `DEL` only if the value is the run's id (Lua). A run cancelled while asking drops the lock it was then granted.
- On shutdown, after the drain, `releaseAll()` drops the locks this Pod still holds.

## 4. When Redis fails

A command that fails or times out (500 ms) never stops a question being answered and does not affect `/healthz`:

- Dedupe: this Pod's own record answers, as without Redis: a retry to the same Pod is still dropped; one to another Pod may be handled twice.
- Session lock: the run goes ahead under this Pod's own lock. At worst the session runs on two Pods at once. The run holds the lock as if granted, since a `SET` that timed out may still land: renewal and release then clear it, and touch nothing if it did not. Failed renewals and releases are logged; the lock expires within its TTL.
- Shutdown does not wait for a lock request still in flight: if its `SET` lands after the connection closes, that session is locked on the other Pods until the TTL ends.

Each fallback logs a warning and increments `neotags_shared_state_errors_total{op="dedupe"|"session_lock"|"admission"}` (003 §9). The peer task store is the exception: no fallback (see §6).

## 5. Tests

`test/shared-state.test.ts` runs against a real Redis or Valkey at `NEOTAGS_TEST_REDIS_URL`; CI starts one as a service and fails without it, locally the Redis tests are skipped when it is unset. They cover two "Pods" (two clients, one Redis) handling an event once and again after `forget`, a session running on one Pod while the other's run waits and then starts, a killed holder's lock expiring within its TTL, releasing only one's own lock, a lost lock no longer renewed, `releaseAll`, and both fallbacks (an unreachable Redis and a paused one, whose late `SET` is still released) with their counts.

## 6. Peer task store (amendment for design 015 §5.4)

The peer task store (`src/peers/redis-store.ts`, `src/peers/store.ts`) is shared state that decides an outcome, so it has **no memory fallback** when `redis` is configured and failing: a task in one Pod's memory would never be pulled from another Pod. Its `SharedStateOp` is `peer_task` (015 §5.4).

- Every store method throws `PeerStoreUnavailable` and increments `neotags_shared_state_errors_total{op="peer_task"}`; it is not counted as a fallback.
- `ask_peer` answers "unavailable" without submitting; the relay answers 503 `store_unavailable` with `Retry-After: 5`; the sweeper skips the tick.
- A waiter (the run's tool call) keeps polling until its local deadline and then reports a blind spot (`timeout`), trying a cancel.
- When `redis` is not configured, the same state machine runs in memory (`MemoryPeerTaskStore`), and the chart forces a single replica. On SIGTERM the relay answers pulls with 503 while events, heartbeats and files keep being accepted until the port closes; tasks are not cancelled.
- A Redis failover can lose a queued or running task; the waiter reports a blind spot, and the team module's ledger keeps a redelivered task from running twice (015 §10).

Everything else in this document stands: other shared state still falls back per §4.
