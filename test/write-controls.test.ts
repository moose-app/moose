import { afterEach, describe, expect, it, vi } from "vitest";
import { pino } from "pino";
import { redact } from "../src/integrations/redact.js";
import { loadConfig } from "../src/config/index.js";
import { instants } from "../src/config/write-controls.js";
import { createPortServer } from "../src/entries/http.js";
import { createConfluence } from "../src/outbox/index.js";
import type { JiraApi } from "../src/integrations/jira.js";
import type { OnyxClient } from "../src/integrations/onyx.js";
import { covers, checkWrite, decide } from "../src/store/write-controls.js";
import { API_PREFIX, createApi } from "../src/write-controls/api.js";
import { createCommands, parseCommand } from "../src/write-controls/commands.js";
import { WRITE_ONLY, createGate, gateFetch, gateJira, gateOnyx, WriteRefused } from "../src/write-controls/gate.js";
import { createWriteControls } from "../src/write-controls/index.js";
import { WriteControlService, type ServiceOptions } from "../src/write-controls/service.js";
import { MemoryDatabase, MemoryWriteControls } from "./doubles/store.js";
import { RESUME_REQUEST_TTL_MS } from "../src/write-controls/service.js";

const log = pino({ level: "silent" });
const [A, B, OUT] = ["UAAA", "UBBB", "UOUT"];
const restart = { kind: "action" as const, cluster: "c1", actionType: "restart" };

function setup(cfg: Partial<ServiceOptions["cfg"]> = {}) {
  const db = new MemoryDatabase();
  const controls = new MemoryWriteControls(db);
  const posts: string[] = [];
  const service = new WriteControlService({
    cfg: { sre: [A, B], onCall: [A, B], notifyChannel: "C1", nonProdClusters: ["dev1"], freezes: [], ...cfg },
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

  it("does not claim a stop when the database is down", async () => {
    const s = setup();
    s.db.down = true;
    expect(await s.command("stop", A, false)).toContain("cannot tell whether it was recorded");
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

  it("stores no secret in the reason of a resume or an exemption", async () => {
    const canary = `glpat-${"c4n4".repeat(6)}`;
    const s = setup();
    await s.service.stop(A, { level: "actions", scope: {}, reason: `halt ${canary}` });
    await s.service.resume(A, await s.stopId(), `fixed ${canary}`);
    await s.service.approveExemption(B, { actionId: "a1", requester: A, reason: `hotfix ${canary}` });
    const out = JSON.stringify([s.db, s.posts], (_k, v: unknown) => (v instanceof Map ? [...v] : v));
    expect(out).toContain("hotfix [REDACTED]");
    expect(out).toContain("halt [REDACTED]");
    expect(out).toContain("fixed [REDACTED]");
    expect(out).not.toContain(canary);
  });

  it("keeps a reason from mentioning the channel or carrying a token", async () => {
    const s = setup();
    await s.service.stop(A, { level: "actions", scope: {}, reason: "<!channel> ghp_abcdefghijklmnopqrstuvwxyz0123456789" });
    expect(s.posts[0]).not.toContain("<!channel>");
    expect(s.posts[0]).not.toContain("ghp_abc");
  });
});

describe("what a command says after a failure", () => {
  /** The database fails from its `n`th transaction on, after committing when `commits`. */
  const failing = (db: MemoryDatabase, n: number, commits = false) => {
    const real = db.transaction.bind(db);
    let i = 0;
    vi.spyOn(db, "transaction").mockImplementation(async (fn) => {
      if (++i < n) return real(fn);
      if (commits) await real(fn);
      throw new Error("lost");
    });
  };

  it("claims neither outcome when a commit's answer is lost", async () => {
    const s = setup({ nonProdClusters: ["dev1"] });
    failing(s.db, 1, true);
    const answer = await s.command("stop", A, false);
    expect(answer).toContain("cannot tell whether it was recorded");
    expect(answer).toContain("Do not assume writes are stopped");
    vi.restoreAllMocks();
    const id = await s.stopId();
    failing(s.db, 1, true);
    expect(await s.command(`resume ${id} reason=r`, A, false)).toContain("Do not assume the stop still holds, or that it has ended");
  });

  it("still says resumed when only listing the rest fails", async () => {
    const s = setup();
    await s.command("stop cluster=dev1", A, false);
    const id = await s.stopId();
    // resume, then the listing
    failing(s.db, 2);
    expect(await s.command(`resume ${id} reason=r`, A, false)).toContain("Resumed. I could not check");
  });

  it("tells the slower of two confirmers that the stop has ended", async () => {
    const s = setup();
    await s.command("stop", A, false);
    const id = await s.stopId();
    const before = await s.service.state();
    await s.service.resume(A, id, "r");
    // Read before the other's resume committed.
    vi.spyOn(s.controls, "active").mockResolvedValueOnce([{ ...before.stops[0]!, resumeRequest: { actor: A, reason: "r", at: new Date() } }]);
    await s.service.resume(B, id, "");
    vi.spyOn(s.controls, "active").mockResolvedValueOnce([{ ...before.stops[0]!, resumeRequest: { actor: A, reason: "r", at: new Date() } }]);
    expect(await s.command(`resume ${id}`, B, false)).toContain("just been ended");
  });
});

describe("a request to resume", () => {
  afterEach(() => vi.useRealTimers());

  it("stops counting after an hour", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const s = setup();
    await s.command("stop", A, false);
    const id = await s.stopId();
    await s.command(`resume ${id} reason=r`, A, false);
    vi.setSystemTime(Date.now() + RESUME_REQUEST_TTL_MS);
    expect((await s.service.state()).stops[0]).not.toHaveProperty("resumeRequest");
    expect(await s.command(`resume ${id}`, B, false)).toBe("Resuming needs a reason.");
    expect(await s.allowed()).toBe(false);
  });

  it("stops counting once its author is no longer an SRE", async () => {
    const sre = [A, B, "UCCC"];
    const s = setup({ sre });
    await s.command("stop", A, false);
    const id = await s.stopId();
    await s.command(`resume ${id} reason=r`, A, false);
    sre.splice(0, 1);
    expect(await s.command(`resume ${id}`, B, false)).toBe("Resuming needs a reason.");
    expect(await s.allowed()).toBe(false);
  });
});

describe("messages that are not Moose's to answer", () => {
  it("are left to the router", async () => {
    const s = setup();
    expect(await s.command("stop", OUT, false, false)).toBeUndefined();
    const none = setup({ sre: [] });
    for (const t of ["stop", "resume", "stop status"]) expect(await none.command(t, OUT, false)).toBeUndefined();
  });

  it("do not include a domain Slack linked", () => {
    expect(parseCommand("stop writes cluster=<http://prod.example.com|prod.example.com>")).toMatchObject({ level: "writes", scope: { cluster: "prod.example.com" } });
  });
});

describe("links Slack made", () => {
  it("keep their URL in a reason", () => {
    const reason = (t: string) => (parseCommand(`stop writes reason=${t}`) as { reason: string }).reason;
    expect(reason("see <https://status.example.com/INC-1>")).toBe("see https://status.example.com/INC-1");
    expect(reason("see <https://status.example.com/INC-1|the incident>")).toBe("see the incident (https://status.example.com/INC-1)");
    expect(reason("ask <mailto:a@example.com|a@example.com> about <http://db.example.com|db.example.com>")).toBe("ask a@example.com about db.example.com");
  });
});

describe("the bot's Confluence client", () => {
  it("asks the gate before each write, and not before a read", async () => {
    const fetched = vi.fn(async () => new Response("{}"));
    const gate = vi.fn(async () => {
      throw new WriteRefused("stopped");
    });
    const api = createConfluence({ baseUrl: "https://wiki.example.com", email: "e", token: "t", fetch: fetched as unknown as typeof fetch }, gate);
    await expect(api.createPage({ spaceId: "1", parentId: "2", title: "t", body: "b" })).rejects.toBeInstanceOf(WriteRefused);
    expect(fetched).not.toHaveBeenCalled();
    await api.spaceIds(["OPS"]);
    expect(fetched).toHaveBeenCalledTimes(1);
    expect(gate).toHaveBeenCalledWith("page");
  });
});

describe("the writes Moose does today", () => {
  const onyx = { upsert: vi.fn(), delete: vi.fn(), search: vi.fn() } as unknown as OnyxClient;
  const jira = { findOpen: vi.fn(), create: vi.fn(), findByLabel: vi.fn(), me: vi.fn(), comments: vi.fn(), comment: vi.fn() } as unknown as JiraApi;
  const fetched = vi.fn(async () => new Response("{}"));

  it("are refused under a writes stop and without the database, while reads go on", async () => {
    const s = setup();
    const gate = createGate(s.db, s.controls, log);
    const kb = gateOnyx(onyx, gate);
    const tickets = gateJira(jira, gate);
    const page = gateFetch(gate, "page", fetched as unknown as typeof fetch);
    const writes = [
      () => kb.upsert({} as never),
      () => kb.delete("d"),
      () => tickets.create({} as never),
      () => tickets.comment("1", [], "r"),
      () => page("https://x.example.com", { method: "POST" }),
    ];
    const reads = async () => {
      await kb.search("q" as never, 1 as never);
      await tickets.findOpen("P", "q", 1);
      await tickets.findByLabel("l");
      await tickets.me();
      await tickets.comments("1", 0);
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
    for (const f of [onyx.upsert, onyx.delete, jira.create, jira.comment]) expect(f).not.toHaveBeenCalled();
    expect(fetched).toHaveBeenCalledTimes(2);
  });
});

describe("the write controls API", () => {
  it("knows each SRE by their key, so a resume takes two", async () => {
    const s = setup();
    const [ka, kb] = ["a".repeat(32), "b".repeat(32)];
    const port = createPortServer({
      routes: {
        [API_PREFIX]: createApi({
          keys: [
            { user: A, key: ka },
            { user: B, key: kb },
          ],
          service: s.service,
          log,
        }),
      },
      log,
      name: "t",
    });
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
      const [, first] = await call("/stop", ka, { reason: "r" });
      const { stopId } = first;
      expect(first).toEqual({ stopId: expect.any(String) });
      expect(await s.allowed()).toBe(false);
      expect((await call("", kb))[1].stops).toMatchObject([{ id: stopId, actor: A }]);
      expect(await call("/resume", ka, { stopId, reason: "r" })).toEqual([202, { resumed: false }]);
      expect(await call("/resume", ka, { stopId, reason: "r" })).toEqual([202, { resumed: false }]);
      expect(await call("/resume", kb, { stopId })).toEqual([200, { resumed: true }]);
      expect((await call("/resume", kb, { stopId, reason: "r" }))[0]).toBe(409);
      s.db.down = true;
      const [code, failed] = await call("/stop", ka, {});
      expect([code, failed.error.message]).toEqual([503, expect.stringContaining("whether this was recorded is unknown")]);
    } finally {
      await port.close(0);
    }
  });
});

describe("write controls configuration", () => {
  const load = (yaml: string) => loadConfig({ MOOSE_CONFIG: "c", SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "x", DB: "postgres://x", READ_KEY: "r".repeat(32) }, () => yaml);
  const db = "database: { urlFromEnv: DB }\n";

  it("reads freezes in their own time zone", () => {
    const [f] = load(`${db}writeControls: { freezes: [{ name: r, start: "2027-02-01T09:00", end: "2027-02-02T18:00", timeZone: Asia/Shanghai, scope: { cluster: c1 } }] }`).writeControls.freezes;
    expect([f!.start.toISOString(), f!.end.toISOString(), f!.scope]).toEqual(["2027-02-01T01:00:00.000Z", "2027-02-02T10:00:00.000Z", { cluster: "c1" }]);
  });

  it("takes the wider reading of a repeated or skipped local time", () => {
    const iso = (local: string) =>
      instants(local, "Europe/Berlin")
        .map((t) => new Date(t).toISOString())
        .sort();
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

  it("refuses a date that does not exist", () => {
    for (const day of ["2027-02-29T00:00", "2027-04-31T00:00", "2027-01-01T24:00"]) {
      expect(() => load(`${db}writeControls: { freezes: [{ name: r, start: "${day}", end: "2028-01-01T00:00", timeZone: UTC }] }`)).toThrow("not a date");
    }
  });

  it("refuses an API key another caller holds", () => {
    const k = "k".repeat(32);
    const cfg = load(`${db}jobsApi: { enabled: true, callers: { job: { keyFromEnv: DB } } }\nwriteControls: { sre: [UAAA, UBBB], notifyChannel: C1, apiKeys: { UAAA: { keyFromEnv: K } } }`);
    for (const other of [
      { clusterKeys: { c1: [k] } },
      { executorKeys: { c1: [k] } },
      { connectorKeys: { c1: [k] } },
      { investigateKeys: { workspace: [k] } },
      { runners: { a: { keys: [k], kinds: ["code" as const], hosts: ["gitlab" as const] } } },
    ]) {
      const shared = { ...cfg, secrets: { ...cfg.secrets, ...other } };
      expect(() => createWriteControls({ cfg: shared, db: new MemoryDatabase(), post: async () => {}, log, env: { K: k } })).toThrow("another caller");
    }
  });

  it("knows the configured clusters, the action types and the catalog's services", () => {
    const make = (yaml: string, catalog?: { names: () => string[] }) =>
      createWriteControls({ cfg: load(db + yaml), db: new MemoryDatabase(), post: async () => {}, log, ...(catalog && { catalog }) })!.service;
    const full = make(
      "catalog: { path: c.yaml }\nactions: { clusters: { prod1: { environment: production, namespaces: [a] } } }\nclusterReaders: { clusters: { read1: { keyFromEnv: READ_KEY } } }\nwriteControls: { nonProdClusters: [dev1] }",
      { names: () => ["api"] },
    );
    for (const scope of [{ cluster: "prod1" }, { service: "api" }, { actionType: "restart_deployment" }, { actionType: "code" }]) expect(full.warning({ level: "writes", scope })).toBeUndefined();
    for (const scope of [{ service: "Api" }, { actionType: "restart" }]) expect(full.warning({ level: "writes", scope })).toContain("unknown");
    // Neither a cluster Moose only reads nor a non-production one takes actions.
    for (const cluster of ["prod2", "dev1", "read1"]) expect(full.warning({ level: "actions", scope: { cluster } })).toContain("no action runs in cluster");
    const bare = make("writeControls: { nonProdClusters: [dev1] }");
    expect(bare.warning({ level: "writes", scope: { cluster: "prod2", service: "x" } })).toBeUndefined();
  });

  it("is off without a database, and needs a real key per API caller", () => {
    const post = async () => {};
    expect(createWriteControls({ cfg: load(""), db: undefined, post, log })).toBeUndefined();
    const cfg = load(
      `${db}o2Gateway: { enabled: false }\njobsApi: { enabled: true, callers: { job: { keyFromEnv: DB } } }\nwriteControls: { sre: [UAAA, UBBB], notifyChannel: C1, apiKeys: { UAAA: { keyFromEnv: K } } }`,
    );
    expect(() => createWriteControls({ cfg, db: new MemoryDatabase(), post, log, env: { K: "short" } })).toThrow("at least 32");
  });
});

describe("a stop that names an unknown value", () => {
  const known = () => ({ cluster: ["c1", "c2"], service: ["api"], actionType: ["restart_deployment", "kb"] });
  const make = (k: ServiceOptions["known"] = known) => {
    const db = new MemoryDatabase();
    const service = new WriteControlService({ cfg: { sre: [A, B], onCall: [], nonProdClusters: [], freezes: [] }, db, controls: new MemoryWriteControls(db), post: async () => {}, log, known: k });
    return { service, command: createCommands(service, log) };
  };

  it("records it and says which value is unknown", async () => {
    const s = make();
    for (const [typed, name] of [
      ["cluster=c9", "cluster"],
      ["action=restart", "action"],
      ["service=API", "service"],
    ]) {
      const reply = await s.command(`stop ${typed}`, A, false);
      expect(reply).toContain("Recorded a stop");
      expect(reply).toContain(`${name === "cluster" ? "no action runs in cluster" : `unknown ${name}`} \`${typed!.split("=")[1]}\` (known: `);
    }
    expect((await s.service.state()).stops).toHaveLength(3);
  });

  it("returns the warning from the API, with the stop recorded", async () => {
    const s = make();
    const key = "a".repeat(32);
    const port = createPortServer({ routes: { [API_PREFIX]: createApi({ keys: [{ user: A, key }], service: s.service, log }) }, log, name: "t" });
    await port.listen(0, "127.0.0.1");
    try {
      const r = await fetch(`http://127.0.0.1:${(port.server.address() as { port: number }).port}${API_PREFIX}/stop`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}` },
        body: JSON.stringify({ scope: { cluster: "c9" } }),
      });
      expect(await r.json()).toEqual({ stopId: (await s.service.state()).stops[0]!.id, warning: expect.stringContaining("no action runs in cluster `c9`") });
    } finally {
      await port.close(0);
    }
  });

  it("knows `create_ticket` before a type registers it", () => {
    const service = make(() => ({ actionType: [...WRITE_ONLY] }));
    const scope = { actionType: "create_ticket" };
    expect(service.service.warning({ level: "writes", scope })).toBeUndefined();
    expect(service.service.warning({ level: "actions", scope })).toContain("use `stop writes action=create_ticket`");
  });

  it("does not warn for known values, or for a field without a list", async () => {
    expect(await make().command("stop writes cluster=c1 service=api action=kb", A, false)).not.toContain(":warning:");
    expect(await make().command("stop cluster=c1 action=restart_deployment", A, false)).not.toContain(":warning:");
    expect(await make(() => ({})).command("stop cluster=c9 service=x action=y", A, false)).toContain("Stopped");
  });

  it("says that a `stop actions` does not cover a write type, in the reply and the announcement", async () => {
    const posts: string[] = [];
    const db = new MemoryDatabase();
    const service = new WriteControlService({
      cfg: { sre: [A], onCall: [], nonProdClusters: [], notifyChannel: "C1", freezes: [] },
      db,
      controls: new MemoryWriteControls(db),
      post: async (_, text) => void posts.push(text),
      log,
      known,
    });
    const reply = await createCommands(service, log)("stop action=kb", A, false);
    expect(reply).toContain("Recorded a stop");
    expect(reply).toContain("use `stop writes action=kb`");
    await vi.waitFor(() => expect(posts[0]).toMatch(/recorded a stop of \*actions\*[\s\S]*stop writes action=kb/));
  });

  it("says Stopped, with a note, where a bot's type may have actions it does not hold", async () => {
    const posts: string[] = [];
    const db = new MemoryDatabase();
    const service = new WriteControlService({
      cfg: { sre: [A], onCall: [], nonProdClusters: [], notifyChannel: "C1", freezes: [] },
      db,
      controls: new MemoryWriteControls(db),
      post: async (_, text) => void posts.push(text),
      log,
      known,
    });
    service.register([{ name: "api_change", bot: true }]);
    const reply = await createCommands(service, log)("stop", A, false);
    expect(reply).toContain("Stopped *actions*");
    expect(reply).toContain("only the production actions of `api_change`");
    expect(reply).not.toContain(":warning:");
    await vi.waitFor(() => expect(posts[0]).toMatch(/> stopped \*actions\*[\s\S]*only the production actions of `api_change`/));
  });

  it("echoes no secret typed as a value, and lists a long configured name whole", () => {
    const name = "payments-Reconciler-Z7qXw2Lk9Rt4Vb8Nm3";
    expect(redact(name).text).not.toBe(name);
    const token = `ghp_${"a1B2c3D4e5F6g7H8i9J0".repeat(2).slice(0, 36)}`;
    const warning = make(() => ({ service: [name] })).service.warning({ level: "actions", scope: { service: token } })!;
    expect(warning).not.toContain(token);
    expect(warning).toContain(`\`${name}\``);
  });

  it("echoes no mention or formatting, and bounds what it lists", () => {
    const many = Array.from({ length: 30 }, (_, i) => `svc-${String(i).padStart(2, "0")}`);
    const warning = make(() => ({ service: [...many, "zed"] })).service.warning({ level: "actions", scope: { service: `<!channel> *\`${"x".repeat(200)}` } })!;
    expect(warning).not.toMatch(/[<>!*]|x{81}/);
    expect(warning).toContain("and 11 more");
    expect(make(() => ({ service: [...many, "zed"] })).service.warning({ level: "actions", scope: { service: "ZED" } })).toContain("known: `zed`, ");
  });
});

describe("a production action the bot runs", () => {
  const stops = [{ id: "s", level: "actions" as const, scope: {} }];
  const freeze = [{ name: "f", start: new Date(0), end: new Date(8.64e15), scope: {} }];

  it("is held by an actions stop, and by no freeze", () => {
    const write = { kind: "write" as const, actionType: "api_change" };
    expect(decide(stops, [], { ...write, production: true }, false)).toMatchObject({ allowed: false, by: "stop" });
    expect(decide(stops, [], write, false)).toEqual({ allowed: true });
    expect(decide([], freeze as never, { ...write, production: true }, false)).toEqual({ allowed: true });
  });
});

describe("a stop of create_ticket or ticket", () => {
  it("holds both, and no other write", () => {
    const held = (stop: string, target: string) => !decide([{ id: "s", level: "writes", scope: { actionType: stop } }], [], { kind: "write", actionType: target }, false).allowed;
    expect([held("create_ticket", "ticket"), held("ticket", "create_ticket")]).toEqual([true, true]);
    expect([held("create_ticket", "kb"), held("kb", "create_ticket")]).toEqual([false, false]);
    expect(covers({ service: "create_ticket" }, { service: "ticket" })).toBe(false);
  });
});
