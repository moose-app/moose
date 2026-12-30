import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { poll } from "../src/db/poll.js";

describe("poll", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("waits 30 s after a failure, logs a run of them once, and recovers", async () => {
    const log = { info: vi.fn(), error: vi.fn() };
    let fail = true;
    const tick = vi.fn(async () => {
      if (fail) throw new Error("down");
    });
    const p = poll("x", 1000, tick, log);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(tick).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(tick).toHaveBeenCalledTimes(2);
    expect(log.error).toHaveBeenCalledTimes(1);
    fail = false;
    await vi.advanceTimersByTimeAsync(31_000);
    expect(tick).toHaveBeenCalledTimes(4);
    expect(log.info).toHaveBeenCalledTimes(1);
    await p.stop();
  });

  it("stops after the tick that is running, and starts no other", async () => {
    let end!: () => void;
    let stopped!: () => boolean;
    const tick = vi.fn((s: () => boolean) => ((stopped = s), new Promise<void>((r) => (end = r))));
    const p = poll("x", 1000, tick, { info: () => {}, error: () => {} });
    await vi.advanceTimersByTimeAsync(0);
    let done = false;
    const stop = p.stop().then(() => (done = true));
    await vi.advanceTimersByTimeAsync(0);
    expect([stopped(), done]).toEqual([true, false]);
    end();
    await stop;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(tick).toHaveBeenCalledTimes(1);
  });
});
