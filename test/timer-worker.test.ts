import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { fireDueTimers, MAX_TIMER_MS, MIN_TIMER_MS, scheduleTimer, TimerOutOfRange } from "../src/timers/index.js";
import { TIMER_EXPIRY_MS } from "../src/store/timers.js";
import { MemoryDatabase, MemoryInbox, MemoryTimers } from "./doubles/store.js";

const log = { info: () => {}, warn: () => {}, error: () => {} };
const HOUR = 3_600_000;

function setup() {
  const db = new MemoryDatabase();
  const timers = new MemoryTimers(db);
  const inbox = new MemoryInbox(db);
  const due = (ago: number, sessionId: string = randomUUID()) =>
    db.transaction((tx) => timers.schedule(tx, { sessionId, key: randomUUID(), dueAt: new Date(Date.now() - ago), purpose: "recheck", data: { n: 1 } }));
  const events = () => db.transaction(async (tx) => (await inbox.claim(tx, { holder: "w", ttlMs: 1000 }))?.events ?? []);
  return { db, timers, inbox, due, events, o: { db, timers, inbox, log } };
}

describe("timers", () => {
  it("wakes the session once however many replicas scan", async () => {
    const s = setup();
    const { id } = await s.due(1000);
    await Promise.all([fireDueTimers(s.o), fireDueTimers(s.o)]);
    expect(await s.events()).toMatchObject([{ source: "timer", dedupeKey: id, kind: "timer", payload: { timerId: id, purpose: "recheck", data: { n: 1 } } }]);
    expect(await s.events()).toEqual([]);
  });

  it("fires after an hour's outage what came due in it, every batch", async () => {
    const s = setup();
    const session = randomUUID();
    for (let i = 0; i < 5; i++) await s.due(HOUR, session);
    for (let i = 0; i < 120; i++) await s.due(HOUR - 1, randomUUID());
    await fireDueTimers(s.o);
    expect(await s.db.transaction((tx) => s.timers.pending(tx))).toEqual([]);
    expect(await s.events()).toHaveLength(5);
  });

  it("expires one more than 6 hours late without waking its session", async () => {
    const s = setup();
    await s.due(TIMER_EXPIRY_MS + 60_000);
    await fireDueTimers(s.o);
    expect(await s.events()).toEqual([]);
    expect(await s.db.transaction((tx) => s.timers.pending(tx))).toEqual([]);
  });

  it("leaves a timer pending when its event cannot be written", async () => {
    const s = setup();
    await s.due(1000);
    const inbox = { add: async () => Promise.reject(new Error("no")) };
    await expect(fireDueTimers({ ...s.o, inbox })).rejects.toThrow("no");
    await fireDueTimers(s.o);
    expect(await s.events()).toHaveLength(1);
  });

  it("answers a retry of a scheduled timer with less than 5 minutes left as a duplicate", async () => {
    const s = setup();
    const timer = { sessionId: "s", key: "k", dueAt: new Date(Date.now() + MIN_TIMER_MS), purpose: "recheck", data: {} };
    const first = await s.db.transaction((tx) => scheduleTimer(s.timers, tx, timer));
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60_000 });
    try {
      expect(await s.db.transaction((tx) => scheduleTimer(s.timers, tx, timer))).toEqual({ id: first.id, duplicate: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes delays from 5 minutes to 14 days", async () => {
    const s = setup();
    const at = (ms: number) =>
      s.db.transaction((tx) => scheduleTimer(s.timers, tx, { sessionId: "s", key: randomUUID(), dueAt: new Date(Date.now() + ms), purpose: "recheck", data: {} }));
    await at(MIN_TIMER_MS);
    await at(MAX_TIMER_MS);
    for (const ms of [MIN_TIMER_MS - 5000, MAX_TIMER_MS + 5000, -1, NaN]) await expect(at(ms)).rejects.toBeInstanceOf(TimerOutOfRange);
  });
});
