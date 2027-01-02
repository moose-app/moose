import { describe, expect, it } from "vitest";
import { checkWrite } from "../src/store/write-controls.js";
import { compositionContract, inboxContract, replyOutboxContract, sessionsContract, timersContract, workspaceJobsContract, writeControlsContract } from "./contracts/store.js";
import { MemoryDatabase, MemoryInbox, MemoryReplyOutbox, MemorySessions, MemoryTimers, MemoryWorkspaceJobs, MemoryWriteControls } from "./doubles/store.js";

const on =
  <T>(store: (db: MemoryDatabase) => T) =>
  async () => {
    const db = new MemoryDatabase();
    return { db, store: store(db) };
  };

describe("in-memory doubles", () => {
  inboxContract(on((db) => new MemoryInbox(db)));
  sessionsContract(on((db) => new MemorySessions(db)));
  replyOutboxContract(on((db) => new MemoryReplyOutbox(db)));
  timersContract(on((db) => new MemoryTimers(db)));
  workspaceJobsContract(on((db) => new MemoryWorkspaceJobs(db)));
  writeControlsContract(async (freezes) => on((db) => new MemoryWriteControls(db, freezes))());
  compositionContract(async () => {
    const db = new MemoryDatabase();
    return { db, jobs: new MemoryWorkspaceJobs(db), inbox: new MemoryInbox(db) };
  });
});

describe("write controls without the database", () => {
  it("does not allow a write", async () => {
    const db = new MemoryDatabase();
    db.down = true;
    expect(await checkWrite(db, new MemoryWriteControls(db), { kind: "action", cluster: "c1", actionType: "restart" })).toMatchObject({ allowed: false, by: "unavailable" });
  });
});
