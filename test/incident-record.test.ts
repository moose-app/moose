import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config/index.js";
import { Database, pgTx } from "../src/db/index.js";
import { migrate, MIGRATIONS_DIR } from "../src/db/migrate.js";
import { IncidentRecordCommands } from "../src/incident-record/commands.js";
import { draftSections, storageBody, type Doc } from "../src/incident-record/draft.js";
import { createIncidentRecords } from "../src/incident-record/index.js";
import { PgIncidentRecords } from "../src/incident-record/store.js";
import type { OnyxClient, OnyxDocument } from "../src/integrations/onyx.js";
import { createSlackReader, type ChannelKind, type SlackMessage, type SlackReader } from "../src/integrations/slack.js";
import type { LlmClient } from "../src/llm/client.js";
import { ConfluenceApi } from "../src/outbox/confluence.js";
import { buildRoutes } from "../src/router/registry.js";
import { PgSessions } from "../src/sessions/pg.js";
import { sessionKey } from "../src/store/sessions.js";
import type { Tx } from "../src/store/index.js";
import type { Task } from "../src/task.js";
import type { TriageMemory } from "../src/triage/followup.js";
import { Withdrawn } from "../src/sessions/cause.js";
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
    impact: [
      { text: "Checkout failed [M9] see https://evil.example.com/x", evidence: ["M1", "M9"] },
      { text: "no evidence", evidence: [] },
    ],
    cause: [{ text: "made up", evidence: ["M7"] }],
  });
  const got = await draftSections(
    llm(() => reply),
    { lines: [] },
    new Set(["M1"]),
  );
  expect(got.sections.impact).toEqual([{ text: "Checkout failed see", cites: ["M1"] }]);
  expect(got.sections.cause).toEqual([]);
  expect(got.dropped).toBe(2);
});

it("keeps a secret that the model writes out of its statements", async () => {
  const canary = `glpat-${"c4n4".repeat(6)}`;
  const reply = JSON.stringify({ impact: [{ text: `token ${canary} leaked`, evidence: ["M1"] }] });
  const got = await draftSections(
    llm(() => reply),
    { lines: [] },
    new Set(["M1"]),
  );
  expect(got.sections.impact[0]!.text).toBe("token [REDACTED] leaked");
});

it("takes an answer in another shape as no draft", async () => {
  for (const reply of ["{}", JSON.stringify({ record: { impact: [{ text: "x", evidence: ["M1"] }] } })]) {
    await expect(
      draftSections(
        llm(() => reply),
        { lines: [] },
        new Set(["M1"]),
      ),
    ).rejects.toThrow("no statement");
  }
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
    leftOut: 0,
    longThreads: 0,
  };
  const body = storageBody(doc, (u) => u, "<a>");
  expect(body).toContain('&lt;script&gt;&amp; <a href="https://x.example.com/?a=&quot;b&quot;&amp;c">[M1]</a>');
  expect(body).toContain("Cause (to be confirmed)");
  expect(body).not.toContain("<a>,");
});

it("is off by default, needs its targets, and is never the model's choice", () => {
  const load = (config: string) => loadConfig({ MOOSE_CONFIG: "c.yaml", SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", DATABASE_URL: "postgres://x" }, () => config);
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
    expect(
      route.triggers.some((t) => t.test(text)),
      text,
    ).toBe(true);
  }
  for (const text of ["how do I write this up?", "write this up in the wiki for me"])
    expect(
      route.triggers.some((t) => t.test(text)),
      text,
    ).toBe(false);
});

it("says when a thread is longer than one read gives", async () => {
  const page = (from: number) => Array.from({ length: 200 }, (_, i) => ({ ts: `${from + i}.1`, user: "U1", text: "x" }));
  let calls = 0;
  const reader = createSlackReader({
    conversations: { replies: async () => ({ messages: page(calls++ * 200), response_metadata: { next_cursor: "more" } }) },
    users: { info: async () => ({ user: { name: "kim" } }) },
  } as never);
  const got = await reader.thread("C1", "1.1");
  expect(got).toHaveLength(1000);
  expect(got.truncated).toBe(true);
});

// MOOSE_TEST_DATABASE_URL: see test/database.test.ts.
const admin = process.env.MOOSE_TEST_DATABASE_URL;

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
  let fail: { kb?: Error; kbDelete?: Error; update?: number; loseCreate?: boolean; permalink?: boolean; hold?: Promise<void> };
  let longThread: boolean;
  let answer: string;
  let prompts: string[];
  let memory: TriageMemory | undefined;

  const msg = (ts: string, userName: string, text: string, userId = "U2"): SlackMessage => ({ ts, userId, userName, text, files: [], attachments: [], bot: false });
  const slack = {
    botWorkspace: async () => ({ teamId: "T1" }),
    userIdentity: async (id: string) => ({
      id,
      teamId: "T1",
      isBot: false,
      deleted: false,
      isRestricted: false,
      isUltraRestricted: false,
      isStranger: false,
      email: `${id.toLowerCase()}@example.com`,
    }),
    channel: async (id: string) => ({ id, name: id, kind: kinds[id] ?? "unknown" }),
    thread: async (channel: string, ts: string) => Object.assign([...(threads[`${channel}:${ts}`] ?? [])], longThread && { truncated: true }),
    permalink: async (channel: string, ts: string) => {
      if (fail.permalink) throw new Error("ratelimited");
      return `https://slack.example.com/${channel}/p${ts}`;
    },
    userName: async (id: string) => (id === "UBOT" ? "Moose Agent" : `name-${id}`),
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
      if (fail.loseCreate) throw new Error("socket hang up");
      return json({ id, _links: { webui: `/x/${id}` } });
    }
    if (page && pages.has(page)) {
      const p = pages.get(page)!;
      if (method === "PUT" && fail.update) return json({}, fail.update);
      if (method === "PUT") pages.set(page, { ...p, title: body.title, body: body.body.value, version: body.version.number });
      if (method === "DELETE") pages.delete(page);
      return json({ id: page, version: { number: p.version } });
    }
    return json({}, 404);
  };
  const onyx: OnyxClient = {
    upsert: async (doc) => {
      await fail.hold;
      if (fail.kb) throw fail.kb;
      writes.push("kb upsert");
      kb.set(doc.id, doc);
      return { alreadyExisted: false };
    },
    delete: async (id) => {
      if (fail.kbDelete) throw fail.kbDelete;
      writes.push(`kb delete ${id}`);
      kb.delete(id);
    },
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
    const task: Task = {
      id: `e${++n}`,
      source: "slack",
      actor: { id: user },
      text,
      reply: { kind: "slack", channel: "C1", threadTs: "1000.1" },
      thread: { ts: "1000.1" },
      triggerTs: `2000.${n}`,
      botUserId: "UBOT",
      ...o,
    };
    return (await commands().run(task, slack)).join("\n");
  };
  const rows = async () => (await db.transaction((tx) => pgTx(tx).query("SELECT * FROM incident_records"))).rows as any[];

  beforeEach(async () => {
    await db.transaction((tx) => pgTx(tx).query("TRUNCATE incident_records, sessions, session_keys CASCADE"));
    kinds = { C1: "public", C2: "private", C3: "public" };
    threads = {
      "C1:1000.1": [
        msg("1000.1", "alerts", "Checkout error rate high"),
        msg("1060.2", "kim", "Rolled back the last deploy, errors stopped"),
        msg("1070.3", "moose", "My verdict: the database", "UBOT"),
        msg("1080.4", "kim", "@Moose Agent write this up"),
        msg("1090.5", "kim", "so @Moose Agent writeup edit cause 1 x"),
      ],
    };
    pages = new Map();
    kb = new Map();
    writes = [];
    fail = {};
    prompts = [];
    memory = undefined;
    longThread = false;
    answer = JSON.stringify({
      timeline: [
        { text: "Rolled back the last deploy", evidence: ["M2"] },
        { text: "Error rate alert fired", evidence: ["M1"] },
      ],
      cause: [{ text: "The last deploy", evidence: ["M2"] }],
      impact: [{ text: "invented", evidence: ["M99"] }],
    });
  });

  it("saves no draft when the thread's session is merged or unmerged while the model writes it", async () => {
    const [mine, other] = await db.transaction(async (tx) => [
      (await sessions.resolve(tx, sessionKey.slack("T1", "C1", "1000.1"))).sessionId,
      (await sessions.resolve(tx, sessionKey.slack("T1", "C3", "900.1"))).sessionId,
    ]);
    const drafted = answer;
    let during: (tx: Tx) => Promise<unknown>;
    const run = async () => {
      const racing = new IncidentRecordCommands({
        db,
        llm: { chat: async () => (await db.transaction(during), { text: drafted }) } as never,
        onyx,
        confluence: {} as never,
        target: { space: "OPS", parent: "100" },
        memory: async () => undefined,
        emailDomains: ["example.com"],
        log: quiet,
      });
      const task: Task = {
        id: `e${++n}`,
        source: "slack",
        actor: { id: "U1" },
        text: "write this up",
        reply: { kind: "slack", channel: "C1", threadTs: "1000.1" },
        thread: { ts: "1000.1" },
        triggerTs: `2000.${n}`,
        botUserId: "UBOT",
      };
      return (await racing.run(task, slack)).join("\n");
    };
    let mergeId = "";
    during = async (tx) => ({ mergeId } = await sessions.merge(tx, { from: mine!, into: other!, confirmedBy: "u" }));
    expect(await run()).toContain("record changed");
    // Now on `other`, which the undo takes the thread off again.
    during = (tx) => sessions.unmerge(tx, { mergeId, actor: "u" });
    expect(await run()).toContain("record changed");
    expect(await rows()).toEqual([]);
  });

  it("keeps a secret of the triage's answer from the model, and one of an error out of the log", async () => {
    const canary = `glpat-${"c4n4".repeat(6)}`;
    memory = {
      v: 1,
      record: "triage/x",
      alert: { baseUrl: "http://o2.example.com", org: "default" } as never,
      answer: { summary: `saw ${canary}`, cause: "deploy", actions: [], evidence: [] } as never,
      evidence: [],
    };
    const logged = vi.spyOn(quiet, "warn");
    await say("write this up");
    expect(prompts[0]).toContain("saw [REDACTED]");
    expect(prompts[0]).not.toContain(canary);
    fail.kb = new Error(`upsert refused: ${canary}`);
    await say("writeup publish 1");
    expect(JSON.stringify(logged.mock.calls)).toContain("upsert refused: [REDACTED]");
    expect(JSON.stringify(logged.mock.calls)).not.toContain(canary);
    logged.mockRestore();
  });

  it("drafts from the thread's messages and the triage's queries, with code's times and links", async () => {
    memory = {
      v: 1,
      record: "triage/x",
      alert: { baseUrl: "http://o2.example.com", org: "default" } as never,
      answer: {
        summary: "Errors spiked [E3]",
        cause: "deploy [E3]",
        actions: [],
        evidence: [
          { id: "E3", label: "5xx by minute" },
          { id: "E4", label: "a peer's claim" },
        ],
      } as never,
      evidence: [
        {
          id: "E3",
          server: "o2",
          tool: "SearchSQL",
          org: "default",
          args: {},
          sql: { stream_type: "logs", stream_name: "app", request_body: { query: { sql: "select 1", start_time: 990_000_000, end_time: 1_100_000_000 } } } as never,
        },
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
    expect(prompts[0]).not.toContain("writeup edit");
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
    const old = [...kb.keys()][0]!.replace("moose-", "neotags-");
    kb.set(old, [...kb.values()][0]!);
    expect(await say("writeup publish 3")).toContain("Published revision 3");
    expect(pages.size).toBe(1);
    expect([...pages.values()][0]).toMatchObject({ version: 2, title: expect.stringContaining("Checkout outage") });
    expect(kb.size).toBe(1);
    expect(kb.has(old)).toBe(false);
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
    expect(got).toContain("the knowledge base does not");
    expect(pages.size).toBe(1);
    writes.length = 0; // publish removes the old entry too: look at discard's own writes
    expect(await say("writeup discard")).toContain("Nothing of it is outside Slack");
    expect(pages.size).toBe(0);
    expect(kb.size).toBe(0);
    expect(writes).toContainEqual(expect.stringMatching(/^kb delete neotags-incident-/));
  });

  it("writes no entry when the old one cannot be removed, and says so", async () => {
    await say("write this up");
    fail.kbDelete = new Error("down");
    expect(await say("writeup publish 1")).toContain("the knowledge base does not");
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

  it("cites the editing message for an edit without ids, and holds a timeline edit to evidence", async () => {
    await say("write this up");
    const got = await say("writeup edit cause 1 Expired certificate, says <@U7>");
    expect(got).toMatch(/1\. Expired certificate, says @name-U7 <https:\/\/slack\.example\.com\/C1\/p2000\.\d+\|M3> \(written/);
    expect(await say("writeup edit timeline 1 Alert fired twice")).toContain("needs its evidence");
    // A character of two code units across the label's and the title's cut.
    expect(await say(`writeup add followups ${"a".repeat(79)}\u{20000} tail`)).toContain("revision 3");
    await say(`writeup edit title ${"t".repeat(119)}\u{20000}`);
    expect(await say("writeup publish 4")).toContain("Published");
  });

  it("refuses to discard once the page holds a revision that was not published", async () => {
    await say("write this up");
    await say("writeup publish 1");
    await say("writeup edit title Second");
    fail.update = 500;
    expect(await say("writeup publish 2")).toContain("the page may already show it");
    fail.update = 403;
    expect(await say("writeup publish 2")).toContain("may already show it");
    delete fail.update;
    fail.kb = new Error("down");
    expect(await say("writeup publish 2")).toContain("shows revision 2, the knowledge base does not");
    expect(await say("writeup discard")).toContain("can't discard");
    await say("writeup edit title Third");
    expect(await say("writeup show")).toContain("may already show revision 2");
    expect(await say("writeup discard")).toContain("can't discard");
    delete fail.kb;
    expect(await say("writeup publish 3")).toContain("Published");
  });

  it("does not claim the page was written when its update was refused", async () => {
    await say("write this up");
    await say("writeup publish 1");
    await say("writeup edit title Second");
    fail.update = 403;
    const got = await say("writeup publish 2");
    expect(got).not.toContain("show");
    expect(got).toContain("Confluence answered 403");
    expect(await say("writeup discard")).toContain("stays as it is");
  });

  it("publishes again after a discard that removed the page and then failed, or a page deleted by hand", async () => {
    await say("write this up");
    fail.kb = new Error("down");
    await say("writeup publish 1");
    fail.kbDelete = new Error("down");
    expect(await say("writeup discard")).toContain("couldn't remove");
    expect(pages.size).toBe(0);
    fail = {};
    expect(await say("writeup publish 1")).toContain("Published");
    expect(pages.size).toBe(1);

    pages.clear();
    await say("writeup edit title Again");
    expect(await say("writeup publish 2")).toContain("Published");
    expect(pages.size).toBe(1);
  });

  it("takes the page of a create whose answer was lost", async () => {
    await say("write this up");
    fail.loseCreate = true;
    expect(await say("writeup publish 1")).toContain("not fully published");
    delete fail.loseCreate;
    expect(await say("writeup publish 1")).toContain("Published");
    expect(pages.size).toBe(1);
  });

  it("holds the record while it publishes, and lets no stale read claim it afterwards", async () => {
    await say("write this up");
    const records = new PgIncidentRecords();
    const session = (await rows())[0].session_id;
    const stale = (await db.transaction((tx) => records.get(tx, session)))!;
    let release!: () => void;
    fail.hold = new Promise((r) => (release = r));
    const publishing = say("writeup publish 1");
    await vi.waitFor(() => expect(pages.size).toBe(1));
    expect(await say("writeup publish 1")).toContain("being published");
    expect(await say("writeup edit title Other")).toContain("being published");
    expect(await say("writeup discard")).toContain("being published");
    release();
    expect(await publishing).toContain("Published");
    expect(await db.transaction((tx) => records.claim(tx, stale))).toBeUndefined();
  });

  it("is held by the write gate, leaving a draft that can be discarded", async () => {
    await say("write this up");
    vi.stubGlobal("fetch", fetchFake);
    try {
      const gated = createIncidentRecords({
        cfg: {
          incidentRecord: { enabled: true, confluence: { space: "OPS", parent: "100" } },
          outbox: { confluence: { baseUrl: "http://wiki.example.com/wiki" } },
          secrets: { confluence: { email: "a@example.com", token: "t" } },
          identity: { emailDomains: ["example.com"] },
        } as never,
        db,
        llm: llm(() => answer),
        onyx: () => onyx,
        gate: async () => {
          throw refusal;
        },
        memory: async () => undefined,
        log: quiet,
      })!;
      let refusal: Error = new WriteRefused("writes are stopped");
      // What the gate on Onyx would do.
      fail.kbDelete = new WriteRefused("writes are stopped");
      const run = async (text: string) =>
        (
          await gated.run({ id: "g", source: "slack", actor: { id: "U1" }, text, reply: { kind: "slack", channel: "C1" }, thread: { ts: "1000.1" }, triggerTs: "3000.1", botUserId: "UBOT" }, slack)
        ).join("\n");
      expect(await run("writeup publish 1")).toContain("writes are stopped");
      refusal = new Withdrawn("cancelled");
      expect(await run("writeup publish 1")).toContain("Cancelled.");
      expect(writes).toEqual([]);
      expect(await run("writeup discard")).toContain("Nothing of it is outside Slack");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("says what it could not read, and keeps the earlier draft when a link fails", async () => {
    threads["C1:1000.1"] = Array.from({ length: 400 }, (_, i) => msg(`${1000 + i}.1`, "kim", `restarted the worker ${"abcdefghij".repeat(12)} ${i}`));
    longThread = true;
    answer = JSON.stringify({ handling: [{ text: "Restarted", evidence: ["M1"] }] });
    const got = await say("write this up");
    expect(got).toMatch(/\d+ message\(s\) were too many to read/);
    // One thread has the whole budget.
    expect(prompts[0]!.length).toBeGreaterThan(20_000);
    expect(got).toContain("1 thread(s) are too long");
    answer = JSON.stringify({ handling: [{ text: "Other", evidence: ["M2"] }] });
    fail.permalink = true;
    expect(await say("write this up")).toContain("couldn't get the link");
    expect(await say("writeup show")).toContain("Restarted");
  });

  it("purges records kept past retention", async () => {
    await say("write this up");
    const records = new PgIncidentRecords();
    expect(await db.transaction((tx) => records.purge(tx))).toBe(0);
    await db.transaction((tx) => pgTx(tx).query("UPDATE incident_records SET updated_at = now() - interval '181 days'"));
    expect(await db.transaction((tx) => records.purge(tx))).toBe(1);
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
    for (const text of ["writeup publish 1", "writeup show", "writeup evidence", "writeup edit title x"]) {
      const got = await say(text);
      expect(got, text).toContain("not a public channel now");
      expect(got, text).not.toContain("Restarted the gateway");
    }
    expect(writes).toEqual([]);
    // A new draft drops what was read there.
    answer = JSON.stringify({ handling: [{ text: "Rolled back", evidence: ["M2"] }] });
    await say("write this up");
    expect(await say("writeup evidence")).not.toContain("Restarted the gateway");
  });
});
