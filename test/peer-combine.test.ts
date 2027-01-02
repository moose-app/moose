import { describe, expect, it, vi } from "vitest";
import { combineConsults } from "../src/peers/combine.js";
import type { PeerConsult, PeerImage, RunConsult } from "../src/peers/contract.js";

const image = (key: string): PeerImage => ({ key, name: key, mimeType: "image/png", peer: "p", displayName: "P" });
const tool = (name: string, label = name) => ({ name, label, description: "", parameters: {}, execute: async () => ({ content: [], details: undefined }) }) as never;
const source = (r: Partial<RunConsult> | Error | undefined): PeerConsult => ({
  forRun: async () => {
    if (r instanceof Error) throw r;
    return r && { notes: [], peers: [], images: () => [], ...r };
  },
});
const place = { source: "slack", channel: "C1", lang: "en" } as const;

describe("combineConsults", () => {
  it("joins what each source offers, without the one that fails", async () => {
    const log = { warn: vi.fn() };
    const a = source({ notes: ["na"], peers: ["a"], images: () => ["1", "2", "3"].map(image), tools: () => [tool("ask_a"), tool("same", "first")] });
    const b = source({ notes: ["nb"], peers: ["b"], images: () => ["4", "5"].map(image), tools: () => [tool("same", "second"), tool("ask_b")] });
    const r = (await combineConsults([a, source(new Error("down")), source(undefined), b], log)!.forRun({ place }))!;
    expect([r.notes, r.peers]).toEqual([
      ["na", "nb"],
      ["a", "b"],
    ]);
    expect(r.images().map((i) => i.key)).toEqual(["1", "2", "3", "4"]);
    expect(r.tools!({ softDeadline: 0 }).map((t) => t.label)).toEqual(["ask_a", "first", "ask_b"]);
    expect(log.warn).toHaveBeenCalledTimes(2);
  });

  it("offers nothing where no source does", async () => {
    const log = { warn: vi.fn() };
    expect(combineConsults([], log)).toBeUndefined();
    expect(await combineConsults([source(undefined), source(undefined)], log)!.forRun({ place })).toBeUndefined();
    // A blind spot is a note without a tool.
    const r = await combineConsults([source({ notes: ["unreachable"] }), source({ notes: ["other"] })], log)!.forRun({ place });
    expect(r!.tools).toBeUndefined();
  });
});
