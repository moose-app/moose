import pino from "pino";
import { describe, expect, it, vi } from "vitest";
import { MemoryArtifactStore } from "../src/artifacts/index.js";
import { postPeerImages } from "../src/peers/images.js";
import type { PeerImage } from "../src/peers/contract.js";
import type { Notifier } from "../src/task.js";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const target = { kind: "slack" as const, channel: "C1", threadTs: "100" };
const img = (key: string, over: Partial<PeerImage> = {}): PeerImage => ({
  key,
  name: key.split("/").pop()!,
  mimeType: "image/png",
  peer: "net",
  displayName: "Networking agent",
  ...over,
});

function logger() {
  const lines: string[] = [];
  return { lines, log: pino({ level: "warn" }, { write: (line: string) => void lines.push(line) }) };
}

const notifierWith = (upload?: Notifier["upload"]) =>
  ({ reply: async () => {}, react: async () => {}, ...(upload && { upload }) }) as Notifier;

describe("postPeerImages", () => {
  it("reads, checks and uploads each image titled <displayName>: <name>", async () => {
    const files = new MemoryArtifactStore();
    await files.put("peers/net/t/a.png", PNG);
    await files.put("peers/net/t/b.jpg", JPEG);
    const up = vi.fn(async () => {});
    const { log, lines } = logger();
    const n = await postPeerImages({
      images: [img("peers/net/t/a.png"), img("peers/net/t/b.jpg", { name: "b.jpg", mimeType: "image/jpeg" })],
      files,
      notifier: notifierWith(up),
      target,
      log,
    });
    expect(n).toBe(2);
    expect(up.mock.calls).toEqual([
      [target, { bytes: PNG, name: "a.png", title: "Networking agent: a.png" }],
      [target, { bytes: JPEG, name: "b.jpg", title: "Networking agent: b.jpg" }],
    ]);
    expect(lines).toEqual([]);
  });

  it("sanitises a dirty image name and peer display name before uploading", async () => {
    // Built at runtime so the secret scanner does not take the fixture for a real key.
    const fakeToken = ["abc", "def", "123456"].join("");
    const files = new MemoryArtifactStore();
    await files.put("peers/net/t/dirty.png", PNG);
    const up = vi.fn(async () => {});
    const { log, lines } = logger();
    const n = await postPeerImages({
      images: [
        img("peers/net/t/dirty.png", {
          name: "my diagram <!channel> password=supersecret-name.png",
          displayName: `Net agent <!here> token=${fakeToken}`,
        }),
      ],
      files,
      notifier: notifierWith(up),
      target,
      log,
    });
    expect(n).toBe(1);
    expect(lines).toEqual([]);
    const uploaded = (up.mock.calls[0] as unknown as [unknown, { name: string; title: string }])[1];
    expect(uploaded.name).not.toMatch(/[^A-Za-z0-9._-]/);
    expect(uploaded.name.length).toBeLessThanOrEqual(100);
    expect(uploaded.name).not.toContain("supersecret");
    expect(uploaded.title).not.toContain(fakeToken);
    expect(uploaded.title).not.toContain("<!here>");
  });

  it("skips bad magic bytes and warns once per image", async () => {
    const files = new MemoryArtifactStore();
    await files.put("peers/net/t/a.png", new TextEncoder().encode("<html>"));
    await files.put("peers/net/t/b.png", PNG);
    const up = vi.fn(async () => {});
    const { log, lines } = logger();
    const n = await postPeerImages({ images: [img("peers/net/t/a.png"), img("peers/net/t/b.png")], files, notifier: notifierWith(up), target, log });
    expect(n).toBe(1);
    expect(up).toHaveBeenCalledTimes(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('"what":"bad bytes"');
  });

  it("continues past read failures: missing, access denied, upload error and no store", async () => {
    const files = new MemoryArtifactStore();
    await files.put("peers/net/t/denied.png", PNG);
    await files.put("peers/net/t/upload-fails.png", PNG);
    await files.put("peers/net/t/ok.png", PNG);
    files.failNext("get", "peers/net/t/denied.png", () => Object.assign(new Error("AccessDenied"), { name: "AccessDenied" }));
    const up = vi.fn(async (_t: unknown, f: { name: string }) => {
      if (f.name === "upload-fails.png") throw new Error("slack down");
    });
    const { log, lines } = logger();
    const n = await postPeerImages({
      images: [img("peers/net/t/missing.png"), img("peers/net/t/denied.png"), img("peers/net/t/upload-fails.png"), img("peers/net/t/ok.png")],
      files,
      notifier: notifierWith(up),
      target,
      log,
    });
    expect(n).toBe(1);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('"what":"missing"');
    expect(lines[1]).toContain("AccessDenied");
    expect(lines[2]).toContain("slack down");

    const noStore = logger();
    expect(await postPeerImages({ images: [img("k")], files: undefined, notifier: notifierWith(vi.fn()), target, log: noStore.log })).toBe(0);
    expect(noStore.lines).toHaveLength(1);
  });

  it("logs once and posts nothing when the notifier cannot upload", async () => {
    const files = new MemoryArtifactStore();
    await files.put("a.png", PNG);
    const { log, lines } = logger();
    const n = await postPeerImages({ images: [img("a.png"), img("b.png")], files, notifier: notifierWith(), target, log });
    expect(n).toBe(0);
    expect(lines).toHaveLength(1);
  });

  it("does nothing for an empty list", async () => {
    const { log, lines } = logger();
    expect(await postPeerImages({ images: [], files: undefined, notifier: notifierWith(), target, log })).toBe(0);
    expect(lines).toEqual([]);
  });
});
