import { pino } from "pino";
import { describe, expect, it, vi } from "vitest";
import { createDurableEntries } from "../src/entries/durable.js";
import { inboxRun, type InboxRun } from "../src/inbox/context.js";
import { sessionKey } from "../src/store/sessions.js";
import type { Notifier } from "../src/task.js";
import type { TriageSlack } from "../src/triage/service.js";
import { MemoryDatabase, MemoryInbox, MemoryReplyOutbox, MemorySessions } from "./doubles/store.js";

const target = { kind: "slack" as const, channel: "C1", threadTs: "100" };
const file = { bytes: new Uint8Array([1, 2, 3]), name: "a.png", title: "Team: a.png" };
const log = pino({ level: "silent" });
const tick = () => new Promise((r) => setImmediate(r));

function durable(opts: { postedWaitMs?: number } = {}) {
  const db = new MemoryDatabase();
  const outbox = new MemoryReplyOutbox(db);
  const sessions = new MemorySessions(db);
  // The direct notifier is a receiver: its upload (like a real client's) may rely on `this`.
  const upload = vi.fn(async function (this: unknown) {
    if (this !== direct) throw new Error("upload called without its notifier");
  });
  const direct: Notifier = { reply: vi.fn(async () => {}), upload, react: vi.fn() };
  const d = createDurableEntries({
    db,
    inbox: new MemoryInbox(db),
    outbox,
    sessions,
    wake: () => {},
    holder: "test",
    switches: { slack: true, triage: true },
    triage: () => undefined,
    log,
    ...(opts.postedWaitMs !== undefined && { postedWaitMs: opts.postedWaitMs }),
  });
  const slack = d.triageSlack({
    reply: vi.fn(async () => "1"),
    update: vi.fn(async () => {}),
    message: vi.fn(async () => undefined),
    replies: vi.fn(async () => []),
    permalink: vi.fn(async () => undefined),
    thread: vi.fn(async () => []),
    notice: vi.fn(async () => {}),
  } as unknown as TriageSlack);
  return { db, outbox, sessions, upload, notifier: d.notifier(direct), triageSlack: slack };
}

const runOf = (db: MemoryDatabase, owner: string): InboxRun => ({
  owner,
  team: "T1",
  signal: new AbortController().signal,
  write: (fn) => db.transaction(fn),
  replies: 0,
  pending: new Set(),
});

/** Claims the session's single pending reply and marks it sent. */
async function deliver(db: MemoryDatabase, outbox: MemoryReplyOutbox, sessions: MemorySessions) {
  const sessionId = await db.transaction((tx) => sessions.find(tx, sessionKey.slack("T1", "C1", "100")));
  return db.transaction(async (tx) => {
    const [claimed] = await outbox.claim(tx, { holder: "h", ttlMs: 60_000, limit: 1 });
    if (!claimed) throw new Error(`no pending reply in ${sessionId}`);
    await outbox.sent(tx, claimed.lease, { ts: "1796549800.000001" });
  });
}

describe("durable notifier upload", () => {
  it("uploads only after the run's reply is posted", async () => {
    const { db, outbox, sessions, upload, notifier } = durable();
    const queued = deferred();
    const done = inboxRun.run(runOf(db, "evt-a"), async () => {
      await notifier.reply(target, "hi");
      queued.resolve();
      await notifier.upload!(target, file);
    });
    await queued.promise;
    await tick();
    expect(upload).not.toHaveBeenCalled();
    await deliver(db, outbox, sessions);
    await done;
    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload).toHaveBeenCalledWith(target, file);
  });

  it("posts no image when the reply ends failed", async () => {
    const { db, outbox, upload, notifier } = durable();
    const done = inboxRun.run(runOf(db, "evt-b"), async () => {
      await notifier.reply(target, "hi");
      await db.transaction(async (tx) => {
        const [claimed] = await outbox.claim(tx, { holder: "h", ttlMs: 60_000, limit: 1 });
        await outbox.fail(tx, claimed!.lease, { error: "slack down" });
      });
      return notifier.upload!(target, file);
    });
    await expect(done).rejects.toThrow();
    expect(upload).not.toHaveBeenCalled();
  });

  it("does not upload again when the same event runs again", async () => {
    const { db, outbox, sessions, upload, notifier } = durable();
    const queued = deferred();
    const first = inboxRun.run(runOf(db, "evt-c"), async () => {
      await notifier.reply(target, "hi");
      queued.resolve();
      await notifier.upload!(target, file);
    });
    await queued.promise;
    await deliver(db, outbox, sessions);
    await first;
    expect(upload).toHaveBeenCalledTimes(1);

    await inboxRun.run(runOf(db, "evt-c"), async () => {
      await notifier.reply(target, "hi");
      await notifier.upload!(target, file);
    });
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it("uploads directly outside an inbox run", async () => {
    const { upload, notifier } = durable();
    await notifier.upload!(target, file);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload).toHaveBeenCalledWith(target, file);
  });

  it("does not fail the run when the reply is not posted in time", async () => {
    const { db, upload, notifier } = durable({ postedWaitMs: 1 });
    const run = runOf(db, "evt-d");
    const outcome = inboxRun.run(run, async () => {
      await notifier.reply(target, "hi");
      await notifier.upload!(target, file);
    });
    await expect(outcome).rejects.toThrow(/not posted in time/);
    expect(run.failed).toBeUndefined();
    expect(upload).not.toHaveBeenCalled();
  });

  it("does not fail the run when the image claim cannot be written", async () => {
    const { db, outbox, sessions, upload, notifier } = durable();
    const run = runOf(db, "evt-e");
    const outcome = inboxRun.run(run, async () => {
      await notifier.reply(target, "hi");
      await deliver(db, outbox, sessions);
      run.write = async () => {
        throw new Error("database down");
      };
      await notifier.upload!(target, file);
    });
    await expect(outcome).rejects.toThrow(/database down/);
    expect(run.failed).toBeUndefined();
    expect(upload).not.toHaveBeenCalled();
  });

  it("uploads no image on a rerun with a different image count", async () => {
    const { db, outbox, sessions, upload, notifier } = durable();
    const queued = deferred();
    const first = inboxRun.run(runOf(db, "evt-f"), async () => {
      await notifier.reply(target, "hi");
      queued.resolve();
      await notifier.upload!(target, file);
    });
    await queued.promise;
    await deliver(db, outbox, sessions);
    await first;
    expect(upload).toHaveBeenCalledTimes(1);

    await inboxRun.run(runOf(db, "evt-f"), async () => {
      await notifier.reply(target, "hi");
      await notifier.upload!(target, file);
      await notifier.upload!(target, { ...file, name: "b.png", title: "Team: b.png" });
    });
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it("keeps run.failed unset when triage's reply ended failed", async () => {
    const { db, outbox, triageSlack } = durable();
    const run = runOf(db, "evt-h");
    const outcome = inboxRun.run(run, async () => {
      const reply = triageSlack.reply("C1", "100", { text: "hi", blocks: [] }, { event_type: "triage", event_payload: { firing: "f1" } }, "claim1");
      for (;;) {
        const failed = await db.transaction(async (tx) => {
          const [c] = await outbox.claim(tx, { holder: "h", ttlMs: 60_000, limit: 1 });
          if (!c) return false;
          await outbox.fail(tx, c.lease, { error: "slack down" });
          return true;
        });
        if (failed) break;
        await tick();
      }
      await reply;
    });
    await expect(outcome).rejects.toThrow(/reply failed: slack down/);
    expect(run.failed).toBeUndefined();
  });

  it("queues triage's reply redacted, with its links kept openable", async () => {
    const { db, outbox, triageSlack } = durable();
    const token = `ghp_${"a1B2".repeat(9)}`;
    await inboxRun.run(runOf(db, "evt-r"), async () => {
      const reply = triageSlack.reply("C1", "100", { text: `found ${token}`, blocks: [{ type: "section", text: { type: "mrkdwn", text: token } }] }, { event_type: "triage", event_payload: { firing: "f1" } }, "claim1");
      let queued;
      while (!queued) {
        await tick();
        [queued] = await db.transaction((tx) => outbox.claim(tx, { holder: "h", ttlMs: 60_000, limit: 1 }));
      }
      await db.transaction((tx) => outbox.sent(tx, queued.lease, { ts: "1796549800.000001" }));
      expect(queued.reply.body).toMatchObject({ keepLinks: true, keepNames: true, text: "found [REDACTED]" });
      expect(JSON.stringify(queued.reply.body)).not.toContain(token);
      await reply;
    });
  });

  it("waits once for a reply that is never posted", async () => {
    const { db, outbox, upload, notifier } = durable({ postedWaitMs: 1 });
    const list = vi.spyOn(outbox, "list");
    const second = { ...file, name: "b.png", title: "Team: b.png" };
    const run = runOf(db, "evt-i");
    const outcome = inboxRun.run(run, async () => {
      await notifier.reply(target, "hi");
      const results = await Promise.allSettled([notifier.upload!(target, file), notifier.upload!(target, second)]);
      for (const r of results) expect(r.status).toBe("rejected");
      expect(results.map((r) => (r as PromiseRejectedResult).reason.message)).toEqual(["reply slack:evt-i:0 not posted in time", "reply slack:evt-i:0 not posted in time"]);
    });
    await expect(outcome).resolves.toBeUndefined();
    expect(run.failed).toBeUndefined();
    expect(upload).not.toHaveBeenCalled();
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("uploads every image of one run", async () => {
    const { db, outbox, sessions, upload, notifier } = durable();
    const second = { ...file, name: "b.png", title: "Team: b.png" };
    const queued = deferred();
    const done = inboxRun.run(runOf(db, "evt-g"), async () => {
      await notifier.reply(target, "hi");
      queued.resolve();
      await Promise.all([notifier.upload!(target, file), notifier.upload!(target, second)]);
    });
    await queued.promise;
    await deliver(db, outbox, sessions);
    await done;
    expect(upload).toHaveBeenCalledTimes(2);
    expect(upload).toHaveBeenCalledWith(target, file);
    expect(upload).toHaveBeenCalledWith(target, second);
  });
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}
