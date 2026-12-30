import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { redisReady } from "../src/state/redis.js";

const client = (status: string) => Object.assign(new EventEmitter(), { status }) as never as Parameters<typeof redisReady>[0] & EventEmitter;

describe("redisReady", () => {
  it("returns at once when connected", async () => {
    await redisReady(client("ready"), 60_000);
  });

  it("waits for the connection", async () => {
    const c = client("connecting");
    let done = false;
    const p = redisReady(c, 60_000).then(() => (done = true));
    await Promise.resolve();
    expect(done).toBe(false);
    c.emit("ready");
    await p;
    expect(done).toBe(true);
  });

  it("gives up after the timeout, so an outage does not block startup", async () => {
    const c = client("connecting");
    await redisReady(c, 5);
    expect(c.listenerCount("ready")).toBe(0);
  });
});
