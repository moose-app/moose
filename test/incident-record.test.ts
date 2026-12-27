import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/index.js";
import { Database, pgTx } from "../src/db/index.js";
import { migrate, MIGRATIONS_DIR } from "../src/db/migrate.js";
import { IncidentRecordCommands } from "../src/incident-record/commands.js";
import { draftSections, storageBody, type Doc } from "../src/incident-record/draft.js";
import type { OnyxClient, OnyxDocument } from "../src/integrations/onyx.js";
import type { ChannelKind, SlackMessage, SlackReader } from "../src/integrations/slack.js";
import type { LlmClient } from "../src/llm/client.js";
import { ConfluenceApi } from "../src/outbox/confluence.js";
import { buildRoutes } from "../src/router/registry.js";
import { PgSessions } from "../src/sessions/pg.js";
import { sessionKey } from "../src/store/sessions.js";
import type { Task } from "../src/task.js";
import type { TriageMemory } from "../src/triage/followup.js";
import { WriteRefused } from "../src/write-controls/gate.js";

const llm = (reply: () => string, seen: string[] = []): LlmClient => ({
  chat: async (messages, o) => {
    expect(o?.purpose).toBe("incidentRecord");
    seen.push(messages.map((m) => m.content).join("\n"));
    return { text: reply(), usage: { promptTokens: 0, completionTokens: 0 } };
  },
});

it("keeps only statements that cite known evidence, with no links or ids of the model's own", async () => {
  const reply = JSON.stringify({
    impact: [{ text: "Checkout failed [M9] see https://evil.example.com/x", evidence: ["M1", "M9"] }, { text: "no evidence", evidence: [] }],
    cause: [{ text: "made up", evidence: ["M7"] }],
  });
  const got = await draftSections(llm(() => reply), { lines: [] }, new Set(["M1"]));
  expect(got.sections.impact).toEqual([{ text: "Checkout failed see", cites: ["M1"] }]);
  expect(got.sections.cause).toEqual([]);
  expect(got.dropped).toBe(2);
});

it("escapes what goes into the page", () => {
  const doc: Doc = {
    title: "t",
    sections: { impact: [{ text: "<script>&", cites: ["M1"] }], timeline: [], cause: [], handling: [], followups: [] },
    evidence: [{ id: "M1", label: "l", url: 'https://x.example.com/?a="b"&c' }],
    kept: [],
    hidden: 0,
    unread: 0,
    dropped: 0,
  };
  const body = storageBody(doc, (u) => u, "<a>");
  expect(body).toContain('&lt;script&gt;&amp; <a href="https://x.example.com/?a=&quot;b&quot;&amp;c">[M1]</a>');
  expect(body).toContain("Cause (to be confirmed)");
  expect(body).not.toContain("<a>,");
});

it("is off by default, needs its targets, and is never the model's choice", () => {
  const load = (config: string) => loadConfig({ NEOTAGS_CONFIG: "c.yaml", SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", DATABASE_URL: "postgres://x" }, () => config);
  expect(load("{}").incidentRecord.enabled).toBe(false);
  expect(() => load("incidentRecord: { enabled: true }")).toThrow(/needs database[\s\S]*onyx[\s\S]*outbox\.confluence/);
  const full = (space: string) => `
database: { urlFromEnv: DATABASE_URL }
onyx: { baseUrl: "http://onyx.example.com", ccPairId: 1 }
outbox: { confluence: { baseUrl: "http://wiki.example.com/wiki", allowedSpaces: [OPS] } }
incidentRecord: { enabled: true, confluence: { space: ${space}, parent: "1" } }`;
  expect(load(full("OPS")).incidentRecord.enabled).toBe(true);
  expect(() => load(full("HR"))).toThrow("not in outbox.confluence.allowedSpaces");

  const routes = buildRoutes({ cfg: { routes: {} }, skills: [], context: () => undefined, notifier: {} as never, log: {} as never, incidentRecord: () => ({ run: async () => [] }) });
  const route = routes.find((r) => r.name === "incident-record")!;
  expect(route.offered!({} as never)).toBe(false);
  for (const text of ["write this up", "Write it up!", "draft the incident record", "写复盘", "writeup", "writeup publish 2", "writeup edit cause 1 x"]) {
    expect(route.triggers.some((t) => t.test(text)), text).toBe(true);
  }
  for (const text of ["how do I write this up?", "write this up in the wiki for me"]) expect(route.triggers.some((t) => t.test(text)), text).toBe(false);
});

// NEOTAGS_TEST_DATABASE_URL: see test/database.test.ts.
const admin = process.env.NEOTAGS_TEST_DATABASE_URL;

describe.skipIf(!admin)("incident records on PostgreSQL", () => {
  const name = `t_${randomBytes(6).toString("hex")}`;
  const quiet = { info: () => {}, warn: () => {}, error: () => {} };
  const sessions = new PgSessions();
  let db: Database;

  const server = async (text: string) => {
    const c = new pg.Client({ connectionString: admin });
    await c.connect();
    await c.query(text).finally(() => c.end());
  };
  beforeAll(async () => {
    await server(`CREATE DATABASE ${name}`);
    const url = new URL(admin!);
    url.pathname = `/${name}`;
    await migrate({ url: url.href, log: quiet });
    db = new Database({ url: url.href, poolSize: 8, queryTimeoutMs: 20_000, log: quiet, migrationsDir: MIGRATIONS_DIR });
  });
  afterAll(async () => {
    await db.close();
    await server(`DROP DATABASE ${name} WITH (FORCE)`);
  });

  // Slack, the model, Confluence and Onyx.
  let kinds: Record<string, ChannelKind>;
  let threads: Record<string, SlackMessage[]>;
  let pages: Map<string, { title: string; body: string; version: number; parentId: string }>;
  let kb: Map<string, OnyxDocument>;
  let writes: string[];
  let fail: { kb?: Error };
  let answer: string;
  let prompts: string[];
  let memory: TriageMemory | undefined;

  const msg = (ts: string, userName: string, text: string, userId = "U2"): SlackMessage => ({ ts, userId, userName, text, files: [], attachments: [], bot: false });
  const slack = {
    botWorkspace: async () => ({ teamId: "T1" }),
    userIdentity: async (id: string) => ({ id, teamId: "T1", isBot: false, deleted: false, isRestricted: false, isUltraRestricted: false, isStranger: false, email: `${id.toLowerCase()}@example.com` }),
    channel: async (id: string) => ({ id, name: id, kind: kinds[id] ?? "unknown" }),
    thread: async (channel: string, ts: string) => threads[`${channel}:${ts}`] ?? [],
    permalink: async (channel: string, ts: string) => `https://slack.example.com/${channel}/p${ts}`,
    userName: async (id: string) => `name-${id}`,
  } as unknown as SlackReader;

  const fetchFake: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status });
    if (method !== "GET") writes.push(`${method} ${url.pathname}`);
    const page = /\/api\/v2\/pages\/(\w+)$/.exec(url.pathname)?.[1];
    if (url.pathname.endsWith("/api/v2/spaces")) return json({ results: [{ id: "7", key: "OPS" }] });
    if (url.pathname.endsWith("/api/v2/folders/100")) return json({ id: "100", spaceId: "7" });
    if (url.pathname.endsWith("/api/v2/pages") && method === "GET") {
      return json({ results: [...pages].filter(([, p]) => p.title === url.searchParams.get("title")).map(([id, p]) => ({ id, parentId: p.parentId })) });
    }
    if (url.pathname.endsWith("/api/v2/pages")) {
      const id = `p${pages.size + 1}`;
      pages.set(id, { title: body.title, body: body.body.value, version: 1, parentId: body.parentId });
      return json({ id, _links: { webui: `/x/${id}` } });
    }
    if (page && pages.has(page)) {
      const p = pages.get(page)!;
      if (method === "PUT") pages.set(page, { ...p, title: body.title, body: body.body.value, version: body.version.number });
      if (method === "DELETE") pages.delete(page);
      return json({ id: page, version: { number: p.version } });
    }
    return json({}, 404);
  };
  const onyx: OnyxClient = {
    upsert: async (doc) => {
      if (fail.kb) throw fail.kb;
      writes.push("kb upsert");
      kb.set(doc.id, doc);
      return { alreadyExisted: false };
    },
    delete: async (id) => void kb.delete(id),
    search: async () => [],
  };

  const commands = () =>
    new IncidentRecordCommands({
      db,
      llm: llm(() => answer, prompts),
      onyx,
      confluence: new ConfluenceApi({ baseUrl: "http://wiki.example.com/wiki", email: "a@example.com", token: "t", fetch: fetchFake }),
      target: { space: "OPS", parent: "100" },
      memory: async () => memory,
      emailDomains: ["example.com"],
      log: quiet,
    });

  let n = 0;
  const say = async (text: string, user = "U1", o: Partial<Task> = {}) => {
    const task: Task = { id: `e${++n}`, source: "slack", actor: { id: user }, text, reply: { kind: "slack", channel: "C1", threadTs: "1000.1" }, thread: { ts: "1000.1" }, triggerTs: `2000.${n}`, botUserId: "UBOT", ...o };
    return (await commands().run(task, slack)).join("\n");
  };
  const rows = async () => (await db.transaction((tx) => pgTx(tx).query("SELECT * FROM incident_records"))).rows as any[];

  beforeEach(async () => {
    await db.transaction((tx) => pgTx(tx).query("TRUNCATE incident_records, sessions, session_keys CASCADE"));
    kinds = { C1: "public", C2: "private", C3: "public" };
    threads = {
      "C1:1000.1": [msg("1000.1", "alerts", "Checkout error rate high"), msg("1060.2", "kim", "Rolled back the last deploy, errors stopped"), msg("1070.3", "moose", "My verdict: the database", "UBOT"), msg("1080.4", "kim", "@moose write this up")],
    };
    pages = new Map();
    kb = new Map();
    writes = [];
    fail = {};
    prompts = [];
    memory = undefined;
    answer = JSON.stringify({
      timeline: [{ text: "Rolled back the last deploy", evidence: ["M2"] }, { text: "Error rate alert fired", evidence: ["M1"] }],
      cause: [{ text: "The last deploy", evidence: ["M2"] }],
      impact: [{ text: "invented", evidence: ["M99"] }],
    });
  });

  it("drafts from the thread's messages and the triage's queries, with code's times and links", async () => {
    memory = {
      v: 1,
      record: "triage/x",
      alert: { baseUrl: "http://o2.example.com", org: "default" } as never,
      answer: { summary: "Errors spiked [E3]", cause: "deploy [E3]", actions: [], evidence: [{ id: "E3", label: "5xx by minute" }, { id: "E4", label: "a peer's claim" }] } as never,
      evidence: [
        { id: "E3", server: "o2", tool: "SearchSQL", org: "default", args: {}, sql: { stream_type: "logs", stream_name: "app", request_body: { query: { sql: "select 1", start_time: 990_000_000, end_time: 1_100_000_000 } } } as never },
        { id: "E4", server: "peer:net", tool: "path", args: {}, trust: "agent" },
      ],
    };
    answer = JSON.stringify({ impact: [{ text: "Checkout returned errors", evidence: ["E1"] }], timeline: JSON.parse(answer).timeline });
    const got = await say("write this up");
    expect(prompts[0]).toContain("M2 [1970-01-01 00:17] kim: Rolled back");
    expect(prompts[0]).toContain("E1 [query] 5xx by minute");
    // Not the bot's own conclusion, a command to it, or a peer's claim.
    expect(prompts[0]).not.toContain("My verdict");
    expect(prompts[0]).not.toContain("write this up");
    expect(prompts[0]).not.toContain("peer's claim");
    expect(got).toContain("<http://o2.example.com/web/logs?");
    expect(got.indexOf("Error rate alert fired")).toBeLessThan(got.indexOf("Rolled back the last deploy"));
    expect(got).toContain("1970-01-01 00:16 UTC · Error rate alert fired <https://slack.example.com/C1/p1000.1|M1>");
    expect(got).toContain("*Cause (to be confirmed)*");
    expect(got).toContain("publish 1");
    expect(writes).toEqual([]);
  });

  it("updates the one draft on another request, keeping what a person changed", async () => {
    await say("write this up");
    expect(await say("writeup edit cause 1 A bad config value [M2]")).toContain("A bad config value <https://slack.example.com/C1/p1060.2|M2> (written by <@U1>)");
    answer = JSON.stringify({ cause: [{ text: "something else", evidence: ["M1"] }], handling: [{ text: "Rolled back", evidence: ["M2"] }] });
    const again = await say("write this up");
    expect(again).toContain("A bad config value");
    expect(again).not.toContain("something else");
    expect(again).toContain("revision 3");
    expect(await rows()).toHaveLength(1);
  });

  it("holds a person's statements to evidence too", async () => {
    await say("write this up");
    expect(await say("writeup add timeline paged the owner")).toContain("needs its evidence");
    expect(await say("writeup add timeline paged the owner [M44]")).toContain("no evidence M44");
    const got = await say("writeup add followups add a canary step");
    expect(got).toMatch(/add a canary step <https:\/\/slack\.example\.com\/C1\/p2000\.\d+\|M3> \(written by <@U1>\)/);
    expect(await say("writeup cause confirmed")).toContain("*Cause (confirmed by <@U1>)*");
    expect(await say("writeup edit cause 1 another cause")).toContain("*Cause (to be confirmed)*");
    expect(await say("writeup remove handling 1")).toContain("Usage, in a thread");
  });

  it("writes nothing outside until the requester confirms the current revision", async () => {
    await say("write this up");
    expect(await say("writeup publish 1", "U3")).toContain("Only <@U1>");
    expect(await say("writeup publish 1", "U1", { viaApp: true })).toContain("typed by you");
    await say("writeup cause confirmed");
    expect(await say("writeup publish 1")).toContain("writeup publish 2");
    expect(writes).toEqual([]);

    expect(await say("writeup publish 2")).toContain("Published revision 2");
    const [page] = [...pages.values()];
    expect(page!.title).toMatch(/^Incident: Checkout error rate high \([0-9a-f]{8}\)$/);
    expect(page!.body).toContain("Cause (confirmed by name-U1)");
    expect(page!.body).toContain('<a href="https://slack.example.com/C1/p1060.2">[M2]</a>');
    expect([...kb.values()][0]!.sections[0]!.link).toBe("http://wiki.example.com/wiki/x/p1");
    expect(await say("writeup publish 2")).toContain("published already");

    // A new revision rewrites the same page and entry.
    await say("writeup edit title Checkout outage");
    expect(await say("writeup publish 3")).toContain("Published revision 3");
    expect(pages.size).toBe(1);
    expect([...pages.values()][0]).toMatchObject({ version: 2, title: expect.stringContaining("Checkout outage") });
    expect(kb.size).toBe(1);
  });

  it("discards a draft leaving nothing outside, after a publication that failed half way too", async () => {
    await say("write this up");
    expect(await say("writeup discard")).toContain("Nothing of it is outside Slack");
    expect(writes).toEqual([]);
    expect(await say("writeup publish 2")).toContain("no draft");

    await say("write this up");
    fail.kb = new WriteRefused("writes are stopped");
    const got = await say("writeup publish 3");
    expect(got).toContain("writes are stopped");
    expect(got).toContain("the knowledge base is not");
    expect(pages.size).toBe(1);
    expect(await say("writeup discard")).toContain("Nothing of it is outside Slack");
    expect(pages.size).toBe(0);
    expect(kb.size).toBe(0);
  });

  it("publishes on the next try after a failure, without a second page", async () => {
    await say("write this up");
    fail.kb = new Error("down");
    await say("writeup publish 1");
    delete fail.kb;
    expect(await say("writeup publish 1")).toContain("Published");
    expect(pages.size).toBe(1);
  });

  it("takes nothing from a thread that is not public", async () => {
    expect(await say("write this up", "U1", { reply: { kind: "slack", channel: "C2", threadTs: "1.1" }, thread: { ts: "1.1" } })).toContain("public channels");
    threads["C2:900.1"] = [msg("900.1", "kim", "SECRET-DETAIL")];
    await db.transaction(async (tx) => {
      const { sessionId } = await sessions.resolve(tx, sessionKey.slack("T1", "C1", "1000.1"));
      await sessions.bind(tx, sessionId, sessionKey.slack("T1", "C2", "900.1"));
    });
    const got = await say("write this up");
    expect(got).toContain("1 thread(s) of this session are not in a public channel");
    expect(prompts.join()).not.toContain("SECRET-DETAIL");

    kinds.C1 = "private";
    expect(await say("writeup publish 1")).toContain("public channels");
    expect(writes).toEqual([]);
  });

  it("refuses to publish what cites a channel that turned private", async () => {
    threads["C3:900.1"] = [msg("900.1", "kim", "Restarted the gateway")];
    await db.transaction(async (tx) => {
      const { sessionId } = await sessions.resolve(tx, sessionKey.slack("T1", "C1", "1000.1"));
      await sessions.bind(tx, sessionId, sessionKey.slack("T1", "C3", "900.1"));
    });
    answer = JSON.stringify({ handling: [{ text: "Restarted the gateway", evidence: ["M3"] }] });
    await say("write this up");
    kinds.C3 = "private";
    expect(await say("writeup publish 1")).toContain("not a public channel now");
    expect(writes).toEqual([]);
  });
});
