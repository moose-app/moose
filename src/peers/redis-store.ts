// The peer task store on Redis (docs/design/015-peer-agents.md §2b): one script per transition, so a task's state
// changes atomically however many Pods relay for it. Keys carry the peer's hash tag and go in KEYS (ioredis's
// keyPrefix applies there, never to names built in Lua); the queue and context keys are passed as prefixes because
// only the task hash knows their tails. Every clock is `redis.call("TIME")`, so lease timing never depends on a
// Pod's own clock. While Redis is configured and fails there is no memory fallback (004 amendment): each method
// counts `sharedStateErrors.peer_task++`, warns once per outage, and throws `PeerStoreUnavailable`.

import type { Redis } from "ioredis";
import type { Logger } from "pino";
import { countSharedStateError } from "../entries/metrics.js";
import { uuidv7 } from "./ids.js";
import {
  LEASE_MS,
  MAX_ATTEMPTS,
  MAX_EVENTS,
  MAX_FILES,
  MAX_FILE_BYTES,
  MAX_TEXT_BYTES,
  RECORD_TTL_MS,
  RUNNING_LEASE_MS,
  TERMINAL,
  UP_MS,
  PeerStoreUnavailable,
} from "./store.js";
import type {
  EventResult,
  HeartbeatResult,
  NewPeerTask,
  PeerArtifact,
  PeerEvent,
  PeerFinal,
  PeerTaskRecord,
  PeerTaskState,
  StoredCard,
  SubmitResult,
  SweepResult,
  TaskEnvelope,
} from "./types.js";
import type { PeerTaskStore } from "./types.js";

// `redis.call("TIME")` is a table {seconds, microseconds}; both strings, which Lua arithmetic coerces.
const NOW = `local t = redis.call("TIME") local now = t[1] * 1000 + math.floor(t[2] / 1000)`;
// A hash field read as a number: absent (Lua false) and unset-but-present ("") both count as 0.
const NUM = `local num = function(v) local n = tonumber(v) if n then return n end return 0 end`;

/** The key layout of §2b; `qp`/`ctxp` are the prefixes a script finishes from the task hash. */
const keys = (peer: string, taskId: string) => ({
  task: `peer:{${peer}}:task:${taskId}`,
  ev: `peer:{${peer}}:ev:${taskId}`,
  q: (kind: string) => `peer:{${peer}}:q:${kind}`,
  due: `peer:{${peer}}:due`,
  ctx: (contextId: string) => `peer:{${peer}}:ctx:${contextId}`,
  qp: `peer:{${peer}}:q:`,
  ctxp: `peer:{${peer}}:ctx:`,
  seen: `peer:{${peer}}:seen`,
  n: `peer:{${peer}}:n`,
  sweep: `peer:{${peer}}:sweep`,
  card: `peer:{${peer}}:card`,
});

/** The terminal-state check, inlined into each script that needs it. */
const IS_TERMINAL = [...TERMINAL].map((s) => `state == "${s}"`).join(" or ");

// ARGV: taskId, kind, skill, contextId, staticJson, deadlineMs, queueWaitMs, maxQueued. The context key is a full
// KEYS entry because submit knows the contextId; a failed `SET … NX` returns Lua false, so `not` is the test.
// The bound is per peer and kind (§2b: `LLEN q ≥ maxQueued`), not across kinds.
const SUBMIT = `
${NOW}
local task, ev, q, due, ctx, seen, n = KEYS[1], KEYS[2], KEYS[3], KEYS[4], KEYS[5], KEYS[6], KEYS[7]
local taskId, kind, skill, contextId, staticJson = ARGV[1], ARGV[2], ARGV[3], ARGV[4], ARGV[5]
local deadlineMs, queueWaitMs, maxQueued = tonumber(ARGV[6]), tonumber(ARGV[7]), tonumber(ARGV[8])
if redis.call("EXISTS", seen) == 0 then return "down" end
if redis.call("LLEN", q) >= maxQueued then return "busy" end
if not redis.call("SET", ctx, taskId, "PX", deadlineMs, "NX") then return "context_busy" end
local queuedUntil = now + math.min(queueWaitMs, deadlineMs)
redis.call("HSET", task,
  "state", "queued", "kind", kind, "skill", skill, "contextId", contextId, "mode", "wait", "static", staticJson,
  "createdAt", now, "queuedUntil", queuedUntil, "deadlineAt", now + deadlineMs,
  "attempt", 0, "seq", 0, "files", 0, "fileBytes", 0, "textBytes", 0)
redis.call("LPUSH", q, taskId)
redis.call("ZADD", due, queuedUntil, taskId)
redis.call("PEXPIREAT", task, now + deadlineMs + ${RECORD_TTL_MS})
redis.call("HINCRBY", n, "queued", 1)
return "ok"`;

// ARGV: taskId, leaseId. A stale id (not queued anymore, or past its deadline) leaves the queue and leases nothing.
// Reply: static JSON, attempt, deadlineAt (ms), deadlineSec (relative, from Redis time), skill, kind.
const LEASE = `
${NOW}
local task, q, due, n = KEYS[1], KEYS[2], KEYS[3], KEYS[4]
local taskId, leaseId = ARGV[1], ARGV[2]
if redis.call("EXISTS", task) == 0 then redis.call("LREM", q, 1, taskId) return false end
if redis.call("HGET", task, "state") ~= "queued" or now >= tonumber(redis.call("HGET", task, "deadlineAt")) then
  redis.call("LREM", q, 1, taskId)
  return false
end
redis.call("HSET", task, "state", "leased", "leaseId", leaseId, "leaseUntil", now + ${LEASE_MS})
redis.call("LREM", q, 1, taskId)
local attempt = redis.call("HINCRBY", task, "attempt", 1)
redis.call("ZADD", due, now + ${LEASE_MS}, taskId)
redis.call("HINCRBY", n, "queued", -1)
redis.call("HINCRBY", n, "leased", 1)
local deadlineAt = tonumber(redis.call("HGET", task, "deadlineAt"))
return {
  redis.call("HGET", task, "static"),
  attempt,
  deadlineAt,
  math.max(0, math.ceil((deadlineAt - now) / 1000)),
  redis.call("HGET", task, "skill"),
  redis.call("HGET", task, "kind"),
}`;

// ARGV: seq, leaseId, kind, payloadJson, textBytes. The checks run in the frozen order: unknown → duplicate →
// terminal → lease → gap → event count; a duplicate answers before the terminal check so the peer's outbox can
// always drain. The count check bounds non-final events and runs before any write, so a rejected event leaves
// `seq` and state untouched; a `final` is never refused by the cap, so a chatty peer's answer always lands.
// An event whose kind does not fit the state answers `superseded` — the frozen set has no `bad_state` for events.
const EVENT = `
${NOW}
local task, ev, due, ctx, n = KEYS[1], KEYS[2], KEYS[3], KEYS[4], KEYS[5]
local taskId, seq, leaseId, kind, payloadJson = ARGV[1], tonumber(ARGV[2]), ARGV[3], ARGV[4], ARGV[5]
local textBytes = tonumber(ARGV[6])
if redis.call("EXISTS", task) == 0 then return "unknown" end
local lastSeq = tonumber(redis.call("HGET", task, "seq") or "0")
if seq <= lastSeq then return "dup:" .. lastSeq .. ":" .. redis.call("HGET", task, "state") end
local state = redis.call("HGET", task, "state")
if ${IS_TERMINAL} then return "ended" end
if redis.call("HGET", task, "leaseId") ~= leaseId then return "superseded" end
if seq ~= lastSeq + 1 then return "gap:" .. lastSeq end
if kind ~= "final" and redis.call("LLEN", ev) >= ${MAX_EVENTS} then return "too_many_events" end
local setState = function(to)
  redis.call("HSET", task, "state", to)
  redis.call("HINCRBY", n, state, -1)
  if to == "queued" or to == "leased" or to == "running" or to == "canceling" then redis.call("HINCRBY", n, to, 1) end
  state = to
end
if kind == "accepted" then
  if state ~= "leased" then return "superseded" end
  setState("running")
  local leaseUntil = now + ${RUNNING_LEASE_MS}
  redis.call("HSET", task, "leaseUntil", leaseUntil)
  -- 'due' is the next moment this state needs the sweeper: the lease, or the earlier deadline.
  redis.call("ZADD", due, math.min(leaseUntil, tonumber(redis.call("HGET", task, "deadlineAt"))), taskId)
elseif kind == "status" or kind == "artifact" then
  if state ~= "running" and state ~= "canceling" then return "superseded" end
  if kind == "artifact" then
    local a = cjson.decode(payloadJson).artifact
    if a.name ~= "image" then
      -- Image bytes were counted at upload; the artifact event only names the file.
      local tb = tonumber(redis.call("HGET", task, "textBytes") or "0")
      if tb + textBytes > ${MAX_TEXT_BYTES} then return "too_large" end
      redis.call("HSET", task, "textBytes", tb + textBytes)
    end
  end
else
  if state ~= "leased" and state ~= "running" and state ~= "canceling" then return "superseded" end
  local f = cjson.decode(payloadJson)
  local to
  if state == "canceling" then to = "canceled"
  elseif f.state == "COMPLETED" then to = "completed"
  elseif f.state == "INPUT_REQUIRED" then to = "needs_input"
  elseif f.state == "FAILED" then to = "failed"
  elseif f.state == "REJECTED" then to = "rejected"
  else to = "canceled" end
  if state == "canceling" then
    redis.call("HSET", task, "dropped", 1)
  elseif f.state == "FAILED" or f.state == "REJECTED" or f.state == "CANCELED" then
    redis.call("HSET", task, "reason", f.reason or "")
  end
  redis.call("HSET", task, "final", payloadJson, "endedAt", now)
  redis.call("ZREM", due, taskId)
  -- Free the context only if this task owns it: a follow-up may have taken the same contextId.
  local ctxKey = ctx .. redis.call("HGET", task, "contextId")
  if redis.call("GET", ctxKey) == taskId then redis.call("DEL", ctxKey) end
  setState(to)
end
redis.call("HSET", task, "seq", seq)
-- The stored event keeps payloadJson byte for byte (no cjson re-encode): large integers stay exact and [] stays [].
local eventJson = '{"seq":' .. string.format("%.0f", seq) .. ',"kind":"' .. kind .. '","at":' .. string.format("%.0f", now) .. ',"payload":' .. payloadJson .. '}'
redis.call("RPUSH", ev, eventJson)
-- The events list gets its TTL with its first event (the task hash already has deadlineAt).
redis.call("PEXPIREAT", ev, tonumber(redis.call("HGET", task, "deadlineAt")) + ${RECORD_TTL_MS})
return "ok:" .. seq .. ":" .. state`;

// ARGV: leaseId. `ok:<cancel 0/1>:<deadlineSec>`; the deadline is relative to Redis time.
const HEARTBEAT = `
${NOW}
local task, due = KEYS[1], KEYS[2]
local taskId, leaseId = ARGV[1], ARGV[2]
if redis.call("EXISTS", task) == 0 then return "unknown" end
local state = redis.call("HGET", task, "state")
if ${IS_TERMINAL} then return "ended" end
if state ~= "running" and state ~= "canceling" then return "bad_state" end
if redis.call("HGET", task, "leaseId") ~= leaseId then return "superseded" end
local leaseUntil = now + ${RUNNING_LEASE_MS}
redis.call("HSET", task, "leaseUntil", leaseUntil)
local deadlineAt = tonumber(redis.call("HGET", task, "deadlineAt") or "0")
-- A canceling task ends on cancelUntil (the sweep ignores the lease), so a heartbeat must not push due past it.
local nextDue = state == "canceling" and tonumber(redis.call("HGET", task, "cancelUntil") or "0") or math.min(leaseUntil, deadlineAt)
redis.call("ZADD", due, nextDue, taskId)
return "ok:" .. (state == "canceling" and "1" or "0") .. ":" .. math.max(0, math.ceil((deadlineAt - now) / 1000))`;

// ARGV: leaseId, fileId, bytes. The per-file caps live in the relay; these are the per-task ones. A fileId already
// recorded on the task is a no-op after the state/lease checks, before the caps.
const FILE = `
local task = KEYS[1]
local leaseId, fileId, bytes = ARGV[1], ARGV[2], tonumber(ARGV[3])
if redis.call("EXISTS", task) == 0 then return "unknown" end
local state = redis.call("HGET", task, "state")
if ${IS_TERMINAL} then return "ended" end
if state ~= "running" and state ~= "canceling" then return "bad_state" end
if redis.call("HGET", task, "leaseId") ~= leaseId then return "superseded" end
local ids = {}
local raw = redis.call("HGET", task, "fileIds")
if raw and raw ~= "" then ids = cjson.decode(raw) end
for _, v in ipairs(ids) do if v == fileId then return "ok" end end
if tonumber(redis.call("HGET", task, "files") or "0") >= ${MAX_FILES} then return "too_many" end
local fileBytes = tonumber(redis.call("HGET", task, "fileBytes") or "0")
if fileBytes + bytes > ${MAX_FILE_BYTES} then return "too_large" end
ids[#ids + 1] = fileId
redis.call("HSET", task, "files", tonumber(redis.call("HGET", task, "files") or "0") + 1, "fileBytes", fileBytes + bytes, "fileIds", cjson.encode(ids))
return "ok"`;

// ARGV: reason. Kind and contextId come from the hash, so no read races the script. DELs the context key only if
// this task owns it (a follow-up may have taken the same contextId).
const CANCEL = `
${NOW}
local task, q, due, ctx, n = KEYS[1], KEYS[2], KEYS[3], KEYS[4], KEYS[5]
local taskId, reason = ARGV[1], ARGV[2]
if redis.call("EXISTS", task) == 0 then return false end
local state = redis.call("HGET", task, "state")
local ctxKey = ctx .. redis.call("HGET", task, "contextId")
if redis.call("GET", ctxKey) == taskId then redis.call("DEL", ctxKey) end
if state == "queued" or state == "leased" then
  redis.call("LREM", q .. redis.call("HGET", task, "kind"), 1, taskId)
  redis.call("ZREM", due, taskId)
  redis.call("HSET", task, "state", "canceled", "endedAt", now, "reason", reason, "dropped", 1)
  redis.call("HINCRBY", n, state, -1)
  return "canceled"
end
if state == "running" then
  redis.call("HSET", task, "state", "canceling", "cancelUntil", now + ${RUNNING_LEASE_MS}, "reason", reason)
  redis.call("ZADD", due, now + ${RUNNING_LEASE_MS}, taskId)
  redis.call("HINCRBY", n, "running", -1)
  redis.call("HINCRBY", n, "canceling", 1)
  return "canceling"
end
return state`;

// ARGV: taskId, lapseGrace (0/1). Re-checks every time against Redis time; a requeued task keeps its original
// queuedUntil, so its due score (and the queue-wait sweep) treat it like a fresh submit that already waited; when
// that window is past, a requeued task (attempt > 0) fails `not_accepted`, a fresh queued one `busy`.
const SWEEP = `
${NOW}
${NUM}
local task, q, due, ctx, n = KEYS[1], KEYS[2], KEYS[3], KEYS[4], KEYS[5]
local taskId, grace = ARGV[1], tonumber(ARGV[2])
if redis.call("EXISTS", task) == 0 then redis.call("ZREM", due, taskId) return "none" end
local state = redis.call("HGET", task, "state")
local endTask = function(to, why)
  redis.call("LREM", q .. redis.call("HGET", task, "kind"), 1, taskId)
  redis.call("ZREM", due, taskId)
  -- Free the context only if this task owns it: a follow-up may have taken the same contextId.
  local ctxKey = ctx .. redis.call("HGET", task, "contextId")
  if redis.call("GET", ctxKey) == taskId then redis.call("DEL", ctxKey) end
  redis.call("HSET", task, "state", to, "endedAt", now, "reason", why, "dropped", 1)
  redis.call("HINCRBY", n, state, -1)
  return state .. ">" .. to .. ":" .. why
end
if state == "queued" then
  if now >= num(redis.call("HGET", task, "queuedUntil")) then
    local why = num(redis.call("HGET", task, "attempt")) > 0 and "not_accepted" or "busy"
    return endTask("failed", why)
  end
  return "none"
elseif state == "leased" then
  if now < num(redis.call("HGET", task, "leaseUntil")) then return "none" end
  if num(redis.call("HGET", task, "attempt")) < ${MAX_ATTEMPTS} then
    redis.call("HSET", task, "state", "queued", "leaseId", "", "leaseUntil", "")
    redis.call("RPUSH", q .. redis.call("HGET", task, "kind"), taskId)
    redis.call("ZADD", due, num(redis.call("HGET", task, "queuedUntil")), taskId)
    redis.call("HINCRBY", n, "leased", -1)
    redis.call("HINCRBY", n, "queued", 1)
    return "leased>queued:lease_expired"
  end
  return endTask("failed", "not_accepted")
elseif state == "running" then
  if now >= num(redis.call("HGET", task, "deadlineAt")) then
    redis.call("HSET", task, "state", "canceling", "cancelUntil", now + ${RUNNING_LEASE_MS}, "reason", "deadline")
    redis.call("ZADD", due, now + ${RUNNING_LEASE_MS}, taskId)
    redis.call("HINCRBY", n, "running", -1)
    redis.call("HINCRBY", n, "canceling", 1)
    return "running>canceling:deadline"
  end
  if now >= num(redis.call("HGET", task, "leaseUntil")) then
    if grace == 1 then
      -- Two running leases of grace after this Pod's last store error: keep the peer's work alive.
      local leaseUntil = now + ${RUNNING_LEASE_MS}
      redis.call("HSET", task, "leaseUntil", leaseUntil)
      redis.call("ZADD", due, math.min(leaseUntil, num(redis.call("HGET", task, "deadlineAt"))), taskId)
      return "none"
    end
    return endTask("failed", "peer_lost")
  end
  return "none"
elseif state == "canceling" then
  if now >= num(redis.call("HGET", task, "cancelUntil")) then return endTask("canceled", "cancel_timeout") end
  return "none"
end
redis.call("ZREM", due, taskId)
return "none"`;

/** The hash's `fileIds` field: a JSON array string, absent on tasks that never uploaded a file. */
function parseFileIds(raw: string | undefined): string[] {
  if (!raw) return [];
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** The commands `defineCommand` adds; ioredis's `Redis` type does not know them, so this is the cast surface. */
type PeerRedis = Redis & {
  peerSubmit(...a: string[]): Promise<string>;
  // Reply of the lease script: static JSON, attempt, deadlineAt (ms), deadlineSec, skill, kind. Lua numbers come
  // back as RESP integers, so ioredis hands over JS numbers for the numeric three.
  peerLease(...a: string[]): Promise<[string, number, number, number, string, string] | null>;
  peerEvent(...a: string[]): Promise<string>;
  peerHeartbeat(...a: string[]): Promise<string>;
  peerFile(...a: string[]): Promise<string>;
  peerCancel(...a: string[]): Promise<string | null>;
  peerSweep(...a: string[]): Promise<string>;
};

/**
 * The peer task store on Redis. `client` comes from `createRedis` (it carries the `<bot>:` keyPrefix and fails
 * commands at once while Redis is unreachable, with no offline queue).
 */
export class RedisPeerTaskStore implements PeerTaskStore {
  private r: PeerRedis;
  private warned = false;

  constructor(client: Redis, private log: Pick<Logger, "warn">) {
    client.defineCommand("peerSubmit", { lua: SUBMIT, numberOfKeys: 7 });
    client.defineCommand("peerLease", { lua: LEASE, numberOfKeys: 4 });
    client.defineCommand("peerEvent", { lua: EVENT, numberOfKeys: 5 });
    client.defineCommand("peerHeartbeat", { lua: HEARTBEAT, numberOfKeys: 2 });
    client.defineCommand("peerFile", { lua: FILE, numberOfKeys: 1 });
    client.defineCommand("peerCancel", { lua: CANCEL, numberOfKeys: 5 });
    client.defineCommand("peerSweep", { lua: SWEEP, numberOfKeys: 5 });
    this.r = client as unknown as PeerRedis;
  }

  /** One line per outage, like the shared-state client; every failure throws `PeerStoreUnavailable`. */
  private async op<T>(what: string, run: () => Promise<T>): Promise<T> {
    try {
      const out = await run();
      this.warned = false;
      return out;
    } catch (err) {
      if (err instanceof PeerStoreUnavailable) throw err;
      countSharedStateError("peer_task");
      const message = (err as Error)?.message ?? String(err);
      if (!this.warned) {
        this.warned = true;
        this.log.warn({ err: message, op: "peer_task" }, `redis peer store ${what} failed; no memory fallback`);
      }
      throw new PeerStoreUnavailable(`peer store ${what} failed: ${message}`);
    }
  }

  async submit(t: NewPeerTask, o: { maxQueued: number }): Promise<SubmitResult> {
    const k = keys(t.peer, t.taskId);
    const why = await this.op("submit", () =>
      this.r.peerSubmit(
        k.task, k.ev, k.q(t.kind), k.due, k.ctx(t.contextId), k.seen, k.n,
        t.taskId, t.kind, t.skill, t.contextId,
        JSON.stringify({
          message: t.message,
          requester: t.requester,
          hops: 1,
          ...(t.traceparent && { traceparent: t.traceparent }),
          ...(t.submitTrace && { submitTrace: t.submitTrace }),
        }),
        String(t.deadlineMs), String(t.queueWaitMs), String(o.maxQueued),
      ),
    );
    return why === "ok" ? { ok: true } : { ok: false, why: why as "down" | "busy" | "context_busy" };
  }

  async get(peer: string, taskId: string): Promise<PeerTaskRecord | undefined> {
    const k = keys(peer, taskId);
    return this.op("get", async () => {
      const h = await this.r.hgetall(k.task);
      if (!Object.keys(h).length) return undefined;
      // Artifacts live in the applied-events list; `dropped` means the output never arrived.
      const artifacts: PeerArtifact[] = [];
      if (h.dropped !== "1") {
        for (const raw of await this.r.lrange(k.ev, 0, -1)) {
          const e = JSON.parse(raw) as { kind: string; payload: { artifact?: PeerArtifact } };
          if (e.kind === "artifact" && e.payload.artifact) artifacts.push(e.payload.artifact);
        }
      }
      return {
        taskId,
        peer,
        kind: h.kind ?? "",
        skill: h.skill ?? "",
        contextId: h.contextId ?? "",
        state: (h.state ?? "queued") as PeerTaskState,
        attempt: Number(h.attempt ?? 0),
        seq: Number(h.seq ?? 0),
        createdAt: Number(h.createdAt ?? 0),
        deadlineAt: Number(h.deadlineAt ?? 0),
        ...(h.endedAt !== undefined && { endedAt: Number(h.endedAt) }),
        ...(h.reason !== undefined && h.reason !== "" && { reason: h.reason }),
        ...(h.final !== undefined && h.final !== "" && { final: JSON.parse(h.final) as PeerFinal }),
        ...(h.dropped === "1" && { dropped: true }),
        artifacts,
        fileIds: parseFileIds(h.fileIds),
      } satisfies PeerTaskRecord;
    });
  }

  async state(peer: string, taskId: string): Promise<PeerTaskState | undefined> {
    const k = keys(peer, taskId);
    const v = await this.op("state", () => this.r.hget(k.task, "state"));
    return v === null ? undefined : (v as PeerTaskState);
  }

  async cancel(peer: string, taskId: string, reason: string): Promise<PeerTaskState | undefined> {
    const k = keys(peer, taskId);
    const state = await this.op("cancel", () => this.r.peerCancel(k.task, k.qp, k.due, k.ctxp, k.n, taskId, reason));
    return (state ?? undefined) as PeerTaskState | undefined;
  }

  async isUp(peer: string): Promise<boolean> {
    return this.op("isUp", () => this.r.get(keys(peer, "").seen).then((v) => v !== null));
  }

  async card(peer: string): Promise<StoredCard | undefined> {
    const raw = await this.op("card", () => this.r.get(keys(peer, "").card));
    return raw ? (JSON.parse(raw) as StoredCard) : undefined;
  }

  async hello(peer: string, c: StoredCard): Promise<void> {
    await this.op("hello", () => this.r.set(keys(peer, "").card, JSON.stringify(c)));
  }

  async seen(peer: string, pod: string): Promise<void> {
    await this.op("seen", () => this.r.set(keys(peer, "").seen, pod, "PX", UP_MS));
  }

  /** One non-blocking pass per kind: scan the queue's old end, one lease script per id (it LREMs stale ids). */
  async lease(peer: string, slots: Record<string, number>): Promise<TaskEnvelope[]> {
    const out: TaskEnvelope[] = [];
    for (const [kind, free] of Object.entries(slots)) {
      if (free <= 0) continue;
      const k0 = keys(peer, "");
      const qKey = k0.q(kind);
      // Past the free slots, look a little further for stale ids; each script call removes the ones it rejects.
      const ids = await this.op("lease list", () => this.r.lrange(qKey, -(free + 16), -1));
      let left = free;
      for (const taskId of ids.reverse()) {
        if (left <= 0) break;
        const leaseId = uuidv7();
        const leased = await this.op("lease", () =>
          this.r.peerLease(keys(peer, taskId).task, qKey, k0.due, k0.n, taskId, leaseId),
        );
        if (!leased) continue;
        const [staticJson, attempt, deadlineAt, deadlineSec, skill, envelopeKind] = leased;
        const s = JSON.parse(staticJson) as { message: NewPeerTask["message"]; requester: NewPeerTask["requester"]; traceparent?: string };
        out.push({
          taskId,
          contextId: s.message.contextId,
          skill,
          kind: envelopeKind,
          message: { ...s.message, contextId: s.message.contextId, taskId },
          requester: s.requester,
          deadlineSec,
          deadlineAt: new Date(deadlineAt).toISOString(),
          attempt,
          leaseId,
          hops: 1,
          ...(s.traceparent && { traceparent: s.traceparent }),
        });
        left--;
      }
    }
    return out;
  }

  async event(peer: string, taskId: string, e: PeerEvent, textBytes: number): Promise<EventResult> {
    const k = keys(peer, taskId);
    const answer = await this.op("event", () =>
      this.r.peerEvent(k.task, k.ev, k.due, k.ctxp, k.n, taskId, String(e.seq), e.leaseId, e.kind, JSON.stringify(e.payload), String(textBytes)),
    );
    const [head, ...rest] = answer.split(":");
    if (head === "ok") return { ok: true, lastSeq: Number(rest[0]), dup: false, state: rest[1]! as PeerTaskState };
    if (head === "dup") return { ok: true, lastSeq: Number(rest[0]), dup: true, state: rest[1]! as PeerTaskState };
    if (head === "gap") return { ok: false, code: "seq_gap", lastSeq: Number(rest[0]) };
    if (head === "too_many_events") return { ok: false, code: "too_many_events" };
    if (head === "too_large") return { ok: false, code: "too_large" };
    if (head === "ended") return { ok: false, code: "task_ended" };
    if (head === "unknown") return { ok: false, code: "unknown_task" };
    return { ok: false, code: "lease_superseded" };
  }

  async heartbeat(peer: string, taskId: string, leaseId: string): Promise<HeartbeatResult> {
    const k = keys(peer, taskId);
    const answer = await this.op("heartbeat", () => this.r.peerHeartbeat(k.task, k.due, taskId, leaseId));
    if (answer === "unknown") return { ok: false, code: "unknown_task" };
    if (answer === "ended") return { ok: false, code: "task_ended" };
    if (answer === "bad_state") return { ok: false, code: "bad_state" };
    if (answer === "superseded") return { ok: false, code: "lease_superseded" };
    const [, cancel, deadlineSec] = answer.split(":");
    return { ok: true, cancel: cancel === "1", deadlineSec: Number(deadlineSec) };
  }

  async addFile(peer: string, taskId: string, leaseId: string, fileId: string, bytes: number): Promise<{ ok: true } | { ok: false; code: string }> {
    const k = keys(peer, taskId);
    const answer = await this.op("addFile", () => this.r.peerFile(k.task, leaseId, fileId, String(bytes)));
    // The relay switch on the store's codes (unknown_task, task_ended, lease_superseded, bad_state), so translate
    // the script's short tokens once here rather than in the caller.
    if (answer === "ok") return { ok: true };
    if (answer === "unknown") return { ok: false, code: "unknown_task" };
    if (answer === "ended") return { ok: false, code: "task_ended" };
    if (answer === "superseded") return { ok: false, code: "lease_superseded" };
    return { ok: false, code: answer };
  }

  async due(peer: string, limit: number): Promise<string[]> {
    const k = keys(peer, "");
    const now = await this.op("due now", () => this.time());
    return this.op("due", () => this.r.zrangebyscore(k.due, "-inf", String(now), "LIMIT", "0", String(limit)));
  }

  async sweep(peer: string, taskId: string, o: { lapseGrace: boolean }): Promise<SweepResult> {
    const k = keys(peer, taskId);
    const answer = await this.op("sweep", () => this.r.peerSweep(k.task, k.qp, k.due, k.ctxp, k.n, taskId, o.lapseGrace ? "1" : "0"));
    if (answer === "none") return { changed: false };
    const [transition, ...reason] = answer.split(":");
    const [from, to] = transition!.split(">");
    return { changed: true, from: from as PeerTaskState, to: to as PeerTaskState, reason: reason.join(":") };
  }

  async sweepLock(peer: string, pod: string): Promise<boolean> {
    const k = keys(peer, "");
    return this.op("sweepLock", () => this.r.set(k.sweep, pod, "PX", 8_000, "NX").then((r) => r === "OK"));
  }

  async counts(peer: string): Promise<{ up: boolean; queued: number; leased: number; running: number; canceling: number }> {
    const k = keys(peer, "");
    return this.op("counts", async () => {
      const [seen, h] = await Promise.all([this.r.get(k.seen), this.r.hgetall(k.n)]);
      return {
        up: seen !== null,
        queued: Number(h.queued ?? 0),
        leased: Number(h.leased ?? 0),
        running: Number(h.running ?? 0),
        canceling: Number(h.canceling ?? 0),
      };
    });
  }

  /** Redis's own clock, for the `due` scan (never a Pod's). */
  private async time(): Promise<number> {
    const t = await this.r.time();
    return Number(t[0]) * 1000 + Math.floor(Number(t[1]) / 1000);
  }
}
