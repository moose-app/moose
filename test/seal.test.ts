import { describe, expect, it } from "vitest";
import { Sealer } from "../src/sessions/seal.js";

describe("a run's exact messages in the database", () => {
  const sealer = new Sealer("k".repeat(32));
  const message = { role: "user", content: "password=hunter2hunter2 \u0000 \ud83e 名" };
  const sealed = sealer.seal(message, "run:1:1:1") as { v: number; sealed: string };

  it("come back as they were, from ciphertext that is never the same twice", () => {
    expect(JSON.stringify(sealer.open(JSON.parse(JSON.stringify(sealed)), "run:1:1:1"))).toBe(JSON.stringify(message));
    expect(Buffer.from(sealed.sealed, "base64").toString("latin1")).not.toContain("hunter2");
    expect(sealer.seal(message, "run:1:1:1")).not.toEqual(sealed);
  });

  it("do not open with another key, as another entry's, changed, or when they are not sealed", () => {
    const changed = Buffer.from(sealed.sealed, "base64");
    changed[changed.length - 1]! ^= 1;
    expect(new Sealer("l".repeat(32)).open(sealed, "run:1:1:1")).toBeUndefined();
    expect(sealer.open(sealed, "run:1:1:2")).toBeUndefined();
    for (const other of [{ v: 1, sealed: changed.toString("base64") }, { v: 1, sealed: "AAAA" }, { v: 2, sealed: sealed.sealed }, { message }, {}, null, "x"])
      expect(sealer.open(other, "run:1:1:1")).toBeUndefined();
  });
});
