import { expect, it, vi } from "vitest";

// A row stored under older patterns must compare equal to a file read with today's.
vi.mock("../src/db/index.js", async (original) => ({
  ...(await original<object>()),
  pgTx: () => ({ query: async () => ({ rows: [{ id: "f1", code: "mysql -u root -pZq8kfakepw db" }] }) }),
}));
const { findings } = await import("../src/review/store.js");

it("redacts stored finding code again on read", async () => {
  expect((await findings({} as never, "g/p", 1))[0]!.code).toBe("mysql -u root -p[REDACTED] db");
});
