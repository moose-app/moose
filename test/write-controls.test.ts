import { describe, expect, it, vi } from "vitest";
import { pino } from "pino";
import { loadConfig } from "../src/config/index.js";
import { instants } from "../src/config/write-controls.js";
import { createPortServer } from "../src/entries/http.js";
import type { JiraClient } from "../src/integrations/jira.js";
import type { OnyxClient } from "../src/integrations/onyx.js";
import { checkWrite } from "../src/store/write-controls.js";
import { API_PREFIX, createApi } from "../src/write-controls/api.js";
import { createCommands, parseCommand } from "../src/write-controls/commands.js";
import { createGate, gateFetch, gateJira, gateOnyx, WriteRefused } from "../src/write-controls/gate.js";
import { createWriteControls } from "../src/write-controls/index.js";
import { WriteControlService } from "../src/write-controls/service.js";
import { MemoryDatabase, MemoryWriteControls } from "./doubles/store.js";

const log = pino({ level: "silent" });
const [A, B, OUT] = ["UAAA", "UBBB", "UOUT"];
const restart = { kind: "action" as const, cluster: "c1", actionType: "restart" };

function setup() {
  const db = new MemoryDatabase();
  const controls = new MemoryWriteControls(db);
  const posts: string[] = [];
  const service = new WriteControlService({
    cfg: { sre: [A, B], onCall: [A, B], notifyChannel: "C1", nonProdClusters: ["dev1"], freezes: [] },
    db,
    controls,
    post: async (_c, text) => void posts.push(text),
    log,
  });
  const command = createCommands(service, log);
  const allowed = async (t: Parameters<typeof checkWrite>[2] = restart) => (await checkWrite(db, controls, t)).allowed;
  const stopId = async () => (await service.state()).stops[0]!.id;
  return { db, controls, service, command, posts, allowed, stopId };
}

describe("the stop and resume grammar", () => {
  it("reads commands", () => {
    expect(parseCommand("stop")).toEqual({ do: "stop", level: "actions", scope: {}, reason: "no reason given" });
    expect(parseCommand(" STOP! ")).toMatchObject({ do: "stop", level: "actions" });
    expect(parseCommand("stop writes cluster=c1 service=api action=push reason=bad deploy: see thread")).toEqual({
      do: "stop",
      level: "writes",
      scope: { cluster: "c1", service: "api", actionType: "push" },
      reason: "bad deploy: see thread",
    });
    expect(parseCommand("stop status")).toEqual({ do: "status" });
    expect(parseCommand("resume")).toEqual({ do: "status" });
  });

  it("leaves other requests alone, and never guesses", () => {
    for (const t of ["what stopped the job?", "stopwatch", "stop-gap", "please stop"]) expect(parseCommand(t)).toBeUndefined();
    for (const t of ["stop the restarts", "stop clusterr=c1", "stop cluster=c1 cluster=c2", "resume everything"]) expect(parseCommand(t)).toBe("unreadable");
  });
});

describe("stop and resume", () => {
  it("lets one SRE stop, at once, and tells the channel", async () => {
    const s = setup();
    expect(await s.command("stop reason=drill", A, false)).toContain("Stopped *actions*");
    expect(await s.allowed()).toBe(false);
    expect(s.posts).toEqual([expect.stringContaining(`<@${A}> stopped *actions* for everything. Reason: drill`)]);
  });

  it("refuses anyone else", async () => {
    const s = setup();
    expect(await s.command("stop", OUT, false)).toContain("Only the SREs");
    expect(await s.command("stop sending me these", OUT, false)).toBeUndefined();
    expect(await s.command("stop sending me these", A, false)).toContain("nothing was stopped");
    expect(await s.allowed()).toBe(true);
    await expect(s.service.stop(OUT, { level: "actions", scope: {}, reason: "r" })).rejects.toThrow("Only the SREs");
  });

  it("takes two SREs to resume production", async () => {
    const s = setup();
    await s.command("stop", A, false);
    const id = await s.stopId();
    expect(await s.command(`resume ${id}`, A, false)).toBe("Resuming needs a reason.");
    expect(await s.command(`resume ${id} reason=fixed`, A, false)).toContain("Another SRE");
    // The same person again, with or without a reason.
    expect(await s.command(`resume ${id} reason=really`, A, false)).toContain("Another SRE");
    expect(await s.command(`resume ${id}`, A, false)).toContain("Another SRE has to confirm");
    expect(await s.command(`resume ${id}`, OUT, false)).toContain("Only the SREs");
    expect(await s.allowed()).toBe(false);
    expect(await s.command(`resume ${id}`, B, false)).toContain("Resumed");
    expect(await s.allowed()).toBe(true);
    expect(s.posts.at(-1)).toContain(`<@${B}> resumed`);
  });

  it("treats a stop of a service or an action type as production, and a listed non-prod cluster not", async () => {
    const s = setup();
    for (const scope of ["cluster=c1", "service=api", "action=restart"]) {
      await s.command(`stop ${scope}`, A, false);
      const id = (await s.service.state()).stops.at(-1)!.id;
      expect((await s.service.resume(A, id, "r")).resumed).toBe(false);
      await s.service.resume(B, id, "");
    }
    await s.command("stop cluster=dev1", A, false);
    expect((await s.service.resume(A, await s.stopId(), "r")).resumed).toBe(true);
  });

  it("does not take a resume posted by an app, but takes its stop", async () => {
    const s = setup();
    expect(await s.command("stop", A, true)).toContain("Stopped");
    await s.command(`resume ${await s.stopId()} reason=r`, A, false);
    expect(await s.command(`resume ${await s.stopId()}`, B, true)).toContain("not posted by an app");
    expect(await s.allowed()).toBe(false);
  });

  it("says nothing was recorded when the database is down", async () => {
    const s = setup();
    s.db.down = true;
    expect(await s.command("stop", A, false)).toContain("*nothing was recorded*");
    expect(await s.allowed()).toBe(false);
  });

  it("lets only another on-call exempt an action", async () => {
    const s = setup();
    const e = { actionId: "a1", requester: A, reason: "hotfix" };
    await expect(s.service.approveExemption(OUT, e)).rejects.toThrow("on call");
    await expect(s.service.approveExemption(A, e)).rejects.toThrow("you requested");
    await expect(s.service.approveExemption(B, { ...e, reason: " " })).rejects.toThrow("reason");
    await s.service.approveExemption(B, e);
    expect(s.posts).toEqual([expect.stringContaining("exempted action `a1`")]);
  });

  it("keeps a reason from mentioning the channel or carrying a token", async () => {
    const s = setup();
    await s.service.stop(A, { level: "actions", scope: {}, reason: "<!channel> ghp_abcdefghijklmnopqrstuvwxyz0123456789" });
    expect(s.posts[0]).not.toContain("<!channel>");
    expect(s.posts[0]).not.toContain("ghp_abc");
  });
});

describe("the writes Moose does today", () => {
  const onyx = { upsert: vi.fn(), delete: vi.fn(), search: vi.fn() } as unknown as OnyxClient;
  const jira = { findOpen: vi.fn(), create: vi.fn() } as unknown as JiraClient;
  const fetched = vi.fn(async () => new Response("{}"));

  it("are refused under a writes stop and without the database, while reads go on", async () => {
    const s = setup();
    const gate = createGate(s.db, s.controls, log);
    const kb = gateOnyx(onyx, gate);
    const tickets = gateJira(jira, gate);
    const page = gateFetch(gate, "page", fetched as unknown as typeof fetch);
    const writes = [() => kb.upsert({} as never), () => kb.delete("d"), () => tickets.create({} as never), () => page("https://x.example.com", { method: "POST" })];
    const reads = async () => {
      await kb.search("q" as never, 1 as never);
      await tickets.findOpen("P", "q", 1);
      await page("https://x.example.com", { method: "GET" });
    };

    await s.command("stop actions", A, false);
    for (const w of writes) await w();
    expect(onyx.upsert).toHaveBeenCalledTimes(1);

    vi.clearAllMocks();
    await s.command("stop writes", A, false);
    for (const w of writes) await expect(w()).rejects.toBeInstanceOf(WriteRefused);
    await reads();
    s.db.down = true;
    for (const w of writes) await expect(w()).rejects.toThrow("cannot check");
    await reads();
    for (const f of [onyx.upsert, onyx.delete, jira.create]) expect(f).not.toHaveBeenCalled();
    expect(fetched).toHaveBeenCalledTimes(2);
  });
});

describe("the write controls API", () => {
  it("knows each SRE by their key, so a resume takes two", async () => {
    const s = setup();
    const [ka, kb] = ["a".repeat(32), "b".repeat(32)];
    const port = createPortServer({ routes: { [API_PREFIX]: createApi({ keys: [{ user: A, key: ka }, { user: B, key: kb }], service: s.service, log }) }, log, name: "t" });
    await port.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${(port.server.address() as { port: number }).port}${API_PREFIX}`;
    const call = async (path: string, key: string, body?: unknown) => {
      const r = await fetch(base + path, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${key}` }, ...(body !== undefined && { body: JSON.stringify(body) }) });
      return [r.status, (await r.json()) as Record<string, any>] as const;
    };
    try {
      expect((await call("", "wrong"))[0]).toBe(401);
      expect((await call("/stop", ka, { scope: { clutser: "c1" } }))[0]).toBe(400);
      expect(await s.allowed()).toBe(true);
      const [, { stopId }] = await call("/stop", ka, { reason: "r" });
      expect(await s.allowed()).toBe(false);
      expect((await call("", kb))[1].stops).toMatchObject([{ id: stopId, actor: A }]);
      expect(await call("/resume", ka, { stopId, reason: "r" })).toEqual([202, { resumed: false }]);
      expect(await call("/resume", ka, { stopId, reason: "r" })).toEqual([202, { resumed: false }]);
      expect(await call("/resume", kb, { stopId })).toEqual([200, { resumed: true }]);
      expect((await call("/resume", kb, { stopId, reason: "r" }))[0]).toBe(409);
      s.db.down = true;
      expect((await call("/stop", ka, {}))[0]).toBe(503);
    } finally {
      await port.close(0);
    }
  });
});

describe("write controls configuration", () => {
  const load = (yaml: string) =>
    loadConfig({ NEOTAGS_CONFIG: "c", SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "x", DB: "postgres://x" }, () => yaml);
  const db = "database: { urlFromEnv: DB }\n";

  it("reads freezes in their own time zone", () => {
    const [f] = load(`${db}writeControls: { freezes: [{ name: r, start: "2027-02-01T09:00", end: "2027-02-02T18:00", timeZone: Asia/Shanghai, scope: { cluster: c1 } }] }`).writeControls.freezes;
    expect([f!.start.toISOString(), f!.end.toISOString(), f!.scope]).toEqual(["2027-02-01T01:00:00.000Z", "2027-02-02T10:00:00.000Z", { cluster: "c1" }]);
  });

  it("takes the wider reading of a repeated or skipped local time", () => {
    const iso = (local: string) => instants(local, "Europe/Berlin").map((t) => new Date(t).toISOString()).sort();
    expect(iso("2027-10-31T02:30")).toEqual(["2027-10-31T00:30:00.000Z", "2027-10-31T01:30:00.000Z"]);
    expect(iso("2027-03-28T02:30")).toEqual(["2027-03-28T00:30:00.000Z", "2027-03-28T01:30:00.000Z"]);
    expect(iso("2027-03-28T12:00")).toEqual(["2027-03-28T10:00:00.000Z"]);
  });

  it("refuses what would not protect", () => {
    const freeze = (s: string) => `${db}writeControls: { freezes: [${s}] }`;
    expect(() => load("writeControls: { sre: [UAAA, UBBB], notifyChannel: C1 }")).toThrow("needs database");
    expect(() => load(`${db}writeControls: { sre: [UAAA], notifyChannel: C1 }`)).toThrow("two people");
    expect(() => load(`${db}writeControls: { sre: [UAAA, UBBB] }`)).toThrow("notifyChannel");
    expect(() => load(freeze('{ name: r, start: "2027-02-02T00:00", end: "2027-02-01T00:00", timeZone: UTC }'))).toThrow("after start");
    expect(() => load(freeze('{ name: r, start: "2027-02-01T00:00", end: "2027-02-02T00:00", timeZone: Nowhere }'))).toThrow("IANA");
    expect(() => load(freeze('{ name: r, start: "2027-02-01T00:00", end: "2027-02-02T00:00", timeZone: UTC, scope: { clutser: c1 } }'))).toThrow("clutser");
  });

  it("is off without a database, and needs a real key per API caller", () => {
    const post = async () => {};
    expect(createWriteControls({ cfg: load(""), db: undefined, post, log })).toBeUndefined();
    const cfg = load(`${db}o2Gateway: { enabled: false }\njobsApi: { enabled: true, callers: { job: { keyFromEnv: DB } } }\nwriteControls: { sre: [UAAA, UBBB], notifyChannel: C1, apiKeys: { UAAA: { keyFromEnv: K } } }`);
    expect(() => createWriteControls({ cfg, db: new MemoryDatabase(), post, log, env: { K: "short" } })).toThrow("at least 32");
  });
});
