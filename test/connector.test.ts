import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Redis } from "ioredis";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectorEnv, connectorSchema, createConnector } from "../src/connector/connector.js";
import { MAX_TRACE_BYTES, type ConnectorQuery, type ConnectorResult } from "../src/connector/protocol.js";
import { checkCall } from "../src/connector/routes.js";
import { gitlabSchema } from "../src/config/gitlab.js";
import { loadConfig } from "../src/config/index.js";
import { Database, pgTx } from "../src/db/index.js";
import { migrate, MIGRATIONS_DIR } from "../src/db/migrate.js";
import { createConnectors } from "../src/entries/connector-queue.js";
import { createGitlabEntry, GITLAB_EVENT } from "../src/entries/gitlab.js";
import { createPortServer, type PortServer } from "../src/entries/http.js";
import { PgInbox } from "../src/inbox/index.js";
import { GitlabApi, GitlabError } from "../src/integrations/gitlab.js";
import { MemoryQueryStore, RedisQueryStore } from "../src/query-store.js";
import { replyDelivery } from "../src/replies/delivery.js";
import { gitlabReplySender } from "../src/replies/gitlab.js";
import { PgReplyOutbox } from "../src/replies/store.js";
import { PgSessions } from "../src/sessions/pg.js";
import type { Tx } from "../src/store/index.js";
import { BOT, DEV, fakeGitlab, HEAD, hook } from "./connector-fakes.js";

// The private network connector (docs/design/027). MOOSE_TEST_DATABASE_URL: see test/database.test.ts;
// MOOSE_TEST_REDIS_URL: see test/shared-state.test.ts.
const admin = process.env.MOOSE_TEST_DATABASE_URL;
const redisUrl = process.env.MOOSE_TEST_REDIS_URL;

const KEY = "k".repeat(40);
const KEY2 = "j".repeat(40);
const SECRET = "s".repeat(32);
/** The address Moose knows, which it never connects to, and the connector's own. */
const MOOSE_SIDE = "https://gitlab.example.com";
const INSIDE = "https://gitlab.internal.example.com";
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

const stoppers: (() => unknown)[] = [];
afterEach(async () => {
  for (const stop of stoppers.splice(0).reverse()) await stop();
});

async function until(what: () => unknown) {
  for (let i = 0; i < 300; i++) {
    if (await what()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("timed out");
}

/** Moose's relay with the connectors' routes. */
async function moose(o: Partial<Parameters<typeof createConnectors>[0]> = {}) {
  const connectors = createConnectors({ keys: { site1: [KEY], site2: [KEY2] }, pollWaitSec: 1, isDraining: () => false, log: quiet, waitMs: 1_500, ...o });
  const server = createPortServer({ routes: { "/connectors/v1/": connectors.route }, log: quiet, name: "relay" });
  await server.listen(0, "127.0.0.1");
  const url = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;
  stoppers.push(() => (connectors.stop(), server.close(0), connectors.close()));
  const api = new GitlabApi({ baseUrl: MOOSE_SIDE, token: "", fetch: connectors.fetchVia("site1", MOOSE_SIDE) });
  return { connectors, url, api };
}

const cfgFor = (mooseUrl: string, o: { allow?: string[]; projects?: string[]; webhook?: boolean } = {}) =>
  connectorSchema.parse({
    moose: { url: mooseUrl, allowHttp: true },
    gitlab: { url: INSIDE, projects: o.projects ?? ["group/app"], allow: o.allow ?? ["read", "comment"], ...(o.webhook !== false && { webhook: {} }) },
  });

/** A real connector: Moose over HTTP, GitLab the fake. */
function connector(url: string, gl: ReturnType<typeof fakeGitlab>, o: { key?: string; lose?: (query: ConnectorQuery) => boolean; log?: typeof quiet } = {}) {
  const stop = new AbortController();
  const logs: unknown[] = [];
  const log = o.log ?? { info: (...a: unknown[]) => void logs.push(a), warn: (...a: unknown[]) => void logs.push(a), error: (...a: unknown[]) => void logs.push(a) };
  const lost = new Set<string>();
  const doFetch: typeof fetch = async (input, init) => {
    const at = String(input);
    if (new URL(at).origin === INSIDE) {
      expect(init?.redirect).toBe("error");
      return gl.handle(init?.method ?? "GET", new URL(at), (init?.headers as Record<string, string>)["private-token"], init?.body as string | undefined);
    }
    const id = /\/results\/(.+)$/.exec(at)?.[1];
    // The result of a call that was made, lost on the way back.
    if (id && lost.has(id)) return Response.json({});
    const res = await fetch(input, init);
    if (at.endsWith("/poll") && res.ok && o.lose) {
      for (const q of ((await res.clone().json()) as { queries: { id: string; query: ConnectorQuery }[] }).queries) if (o.lose(q.query)) lost.add(q.id);
    }
    return res;
  };
  const c = createConnector({ cfg: cfgFor(url), secrets: { key: o.key ?? KEY, token: "glpat-inside", webhookSecret: SECRET }, log, signal: stop.signal, fetch: doFetch });
  const running = c.run();
  const end = async () => (stop.abort(), await running);
  stoppers.push(end);
  return { c, logs, stop: end };
}

describe("the route table", () => {
  const to = { base: `${INSIDE}/api/v4`, projects: ["group/app", "wild/*"], allow: ["read", "comment"] as const };
  /** The query Moose's fetch would make of a GitlabApi call. */
  async function calls(run: (api: GitlabApi) => Promise<unknown>): Promise<ConnectorQuery[]> {
    const seen: ConnectorQuery[] = [];
    const api = new GitlabApi({
      baseUrl: MOOSE_SIDE,
      token: "",
      fetch: async (input, init) => {
        const rest = new URL(String(input));
        seen.push({ method: (init?.method ?? "GET") as ConnectorQuery["method"], path: rest.pathname.replace("/api/v4", ""), search: rest.search.slice(1), ...(init?.body !== undefined && { body: JSON.parse(String(init.body)) as unknown }) });
        return Response.json([]);
      },
    });
    await run(api);
    return seen;
  }
  const P = "group/app";
  const position = { base_sha: HEAD, start_sha: HEAD, head_sha: HEAD, old_path: "a/b.py", new_path: "a/b.py", new_line: 3 };
  const drain = async (pages: AsyncGenerator<unknown>) => void (await pages.next());
  /** Every call review, the entry and the reply outbox make. */
  const USED: Record<string, (api: GitlabApi) => Promise<unknown>> = {
    me: (a) => a.me(),
    project: (a) => a.project(P),
    member: (a) => a.member(P, 2),
    updatedMergeRequests: (a) => a.updatedMergeRequests(P, new Date()),
    openMergeRequests: (a) => a.openMergeRequests(P, new Date()),
    updatedGroupMergeRequests: (a) => a.updatedGroupMergeRequests("wild/sub", new Date()),
    openGroupMergeRequests: (a) => a.openGroupMergeRequests("wild", new Date()),
    mergeRequest: (a) => a.mergeRequest(P, 7),
    diffs: (a) => a.diffs(P, 7),
    discussions: (a) => drain(a.discussions(P, 7)),
    file: (a) => a.file(P, ".config/dir one/app.py", HEAD),
    commitParents: (a) => a.commitParents(P, HEAD),
    pipelineJobs: (a) => a.pipelineJobs(P, 5),
    jobTrace: (a) => a.jobTrace(P, 9),
    addNote: async (a) => {
      await a.addNote(P, 7, undefined, "a comment\n\\/merge is text, and so is // this");
      await a.addNote(P, 7, "0123abc", "a reply");
    },
    addDiffNote: async (a) => {
      await a.addDiffNote(P, 7, position, "on the line");
      await a.addDiffNote(P, 7, { ...position, old_line: 2 }, "on an unchanged line");
    },
    editNote: (a) => a.editNote(P, 7, 11, "edited"),
    resolveDiscussion: (a) => a.resolveDiscussion(P, 7, "0123abc"),
  };
  /** Code changes' own: phase 3, so refused. */
  const PUBLISH: Record<string, (api: GitlabApi) => Promise<unknown>> = {
    branch: (a) => a.branch(P, "moose/x"),
    fileMode: (a) => a.fileMode(P, "a/b", "main"),
    commit: (a) => a.commit(P, { branch: "moose/x", commit_message: "m", actions: [] }),
    mergeRequestFrom: (a) => a.mergeRequestFrom(P, "moose/x"),
    createMergeRequest: (a) => a.createMergeRequest(P, { source_branch: "moose/x", target_branch: "main", title: "t", description: "d", remove_source_branch: true }),
    describeMergeRequest: (a) => a.describeMergeRequest(P, 7, "d"),
  };

  it("knows every method of GitlabApi", () => {
    const methods = Object.getOwnPropertyNames(GitlabApi.prototype).filter((m) => !["constructor", "call", "found", "pages", "groupMergeRequests"].includes(m));
    expect([...Object.keys(USED), ...Object.keys(PUBLISH)].sort()).toEqual(methods.sort());
  });

  it.each(Object.keys(USED))("passes %s", async (name) => {
    const made = await calls(USED[name]!);
    expect(made.length).toBeGreaterThan(0);
    for (const q of made) {
      const checked = checkCall(q, to);
      expect(checked, JSON.stringify(q)).toMatchObject({ ok: true });
      if (checked.ok) expect(checked.url.startsWith(`${INSIDE}/api/v4/`)).toBe(true);
    }
  });

  it.each(Object.keys(PUBLISH))("refuses %s", async (name) => {
    for (const q of await calls(PUBLISH[name]!)) expect(checkCall(q, to), JSON.stringify(q)).toMatchObject({ ok: false });
  });

  const P7 = "/projects/group%2Fapp/merge_requests/7";
  const get = (path: string, search = ""): ConnectorQuery => ({ method: "GET", path, search });
  const post = (path: string, body: unknown): ConnectorQuery => ({ method: "POST", path, search: "", body });
  const REFUSED: [string, unknown][] = [
    ["an unlisted project", get("/projects/group%2Fother")],
    ["a project by number", get("/projects/42")],
    ["another host in the path", get("//evil.example.com/api/v4/user")],
    ["a full URL", get("https://evil.example.com/user")],
    ["a method no row has", { method: "DELETE", path: `${P7}/notes/1`, search: "" }],
    ["merging", { method: "PUT", path: `${P7}/merge`, search: "" }],
    ["approving", post(`${P7}/approve`, {})],
    ["a project's variables", get("/projects/group%2Fapp/variables")],
    ["an unlisted query field", get("/projects/group%2Fapp", "statistics=true")],
    ["a token in the query", get("/user", "private_token=x")],
    ["a repeated query field", get(`${P7}/diffs`, "page=1&page=2")],
    ["an unlisted body field", post(`${P7}/notes`, { body: "hi", confidential: true })],
    ["a body where none goes", { method: "GET", path: "/user", search: "", body: {} }],
    ["an edit of the title", { method: "PUT", path: P7, search: "", body: { title: "x" } }],
    ["a .. segment", get("/projects/group%2Fapp/merge_requests/../variables")],
    ["an encoded .. segment", get("/projects/group%2Fapp/%2e%2e/%2E%2E/admin")],
    ["a . segment", get("/projects/./user")],
    ["a .. inside a file path", get("/projects/group%2Fapp/repository/files/a%2F..%2Fb", "ref=main")],
    ["a quick action", post(`${P7}/notes`, { body: "/merge" })],
    ["a quick action below text", post(`${P7}/notes`, { body: "Looks good.\n  /approve" })],
    ["a quick action after a carriage return", post(`${P7}/discussions/abc/notes`, { body: "x\r/close" })],
    ["a quick action on a diff line", post(`${P7}/discussions`, { body: "/label ~x", position: { position_type: "text", ...position } })],
    ["a quick action in an edit", { method: "PUT", path: `${P7}/notes/1`, search: "", body: { body: "/unassign" } }],
  ];

  it.each(REFUSED)("lets %s reach no GitLab", async (_, query) => {
    const gl = fakeGitlab();
    const c = createConnector({ cfg: cfgFor("https://relay.example.com"), secrets: { key: KEY, token: "t" }, log: quiet, signal: new AbortController().signal, fetch: async () => (gl.calls.push("made"), Response.json({})) });
    expect(await c.answer(query, 1000)).toEqual({ status: 403, body: "" });
    expect(gl.calls).toEqual([]);
  });

  it("allows no comment with `read` alone", () => {
    expect(checkCall(post(`${P7}/notes`, { body: "hi" }), { ...to, allow: ["read"] })).toMatchObject({ ok: false, reason: "comment is not allowed" });
  });

  it("takes the project's spelling from its own list", () => {
    expect(checkCall(get("/projects/GROUP%2FApp"), to)).toMatchObject({ ok: true, url: `${INSIDE}/api/v4/projects/group%2Fapp` });
  });
});

describe("the connector's calls", () => {
  const make = (fetch: typeof globalThis.fetch, o: { url?: string; now?: () => number } = {}) => {
    const cfg = cfgFor("https://relay.example.com");
    return createConnector({ cfg: { ...cfg, gitlab: { ...cfg.gitlab, url: o.url ?? INSIDE } }, secrets: { key: KEY, token: "t" }, log: quiet, signal: new AbortController().signal, fetch, ...(o.now && { now: o.now }) });
  };
  const get: ConnectorQuery = { method: "GET", path: "/user", search: "" };
  const post: ConnectorQuery = { method: "POST", path: "/projects/group%2Fapp/merge_requests/7/notes", search: "", body: { body: "hi" } };

  it("follows no redirect", async () => {
    const hits: string[] = [];
    const server = createServer((req, res) => {
      hits.push(req.url!);
      res.writeHead(302, { location: "/elsewhere" }).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    stoppers.push(() => void server.close());
    const c = make(fetch, { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
    expect(await c.answer(get, 1000)).toEqual({ status: 502, body: "" });
    expect(hits).toEqual(["/api/v4/user"]);
  });

  it("makes at most 600 calls a minute", async () => {
    let now = 1_000_000;
    let made = 0;
    const c = make(async () => (made++, Response.json({})), { now: () => now });
    for (let i = 0; i < 600; i++) await c.answer(get, 1000);
    expect(await c.answer(get, 1000)).toMatchObject({ status: 429, retryAfterSec: 60 });
    expect(made).toBe(600);
    now += 60_000;
    expect(await c.answer(get, 1000)).toMatchObject({ status: 200 });
  });

  it("refuses an answer over 8 MB, a write's as maybe done, and keeps the end of a long job log", async () => {
    const big = "x".repeat(8 * 1024 * 1024 + 1);
    const c = make(async () => new Response(big));
    expect(await c.answer(get, 5000)).toEqual({ status: 413, body: "" });
    expect(await c.answer(post, 5000)).toEqual({ status: 502, body: "" });
    const log = `start${"y".repeat(9 * 1024 * 1024)}the end`;
    const trace = await make(async () => new Response(log)).answer({ method: "GET", path: "/projects/group%2Fapp/jobs/1/trace", search: "" }, 5000);
    expect(trace.status).toBe(200);
    expect(trace.body).toHaveLength(MAX_TRACE_BYTES);
    expect(trace.body.endsWith("the end")).toBe(true);
  });

  it("passes on GitLab's status, next page and wait, and no error body", async () => {
    const c = make(async () => new Response("secret detail", { status: 429, headers: { "retry-after": "7" } }));
    expect(await c.answer(get, 1000)).toEqual({ status: 429, retryAfterSec: 7, body: "" });
    expect(await make(async () => new Response("[]", { headers: { "x-next-page": "2" } })).answer(get, 1000)).toEqual({ status: 200, nextPage: "2", body: "[]" });
  });

  it("starts only with https for GitLab and Moose, a long key and `read`", () => {
    const file = (moose: string, gitlab = "https://gitlab.example.com", allow = "[read]") => `moose: { url: ${moose} }\ngitlab: { url: ${gitlab}, projects: [group/app], allow: ${allow}, webhook: {} }`;
    const env = { MOOSE_CONNECTOR_CONFIG: "f", MOOSE_CONNECTOR_KEY: KEY, GITLAB_TOKEN: "t", GITLAB_WEBHOOK_SECRET: SECRET };
    const load = (text: string, over: Record<string, string> = {}) => connectorEnv({ ...env, ...over }, () => text);
    expect(load(file("https://relay.example.com"))).toMatchObject({ cfg: { gitlab: { webhook: { port: 3003 } } } });
    expect(load(file("http://relay.example.com"))).toContain("https");
    expect(load(file("https://relay.example.com", "http://gitlab.example.com"))).toContain("gitlab.url");
    expect(load(file("https://relay.example.com", undefined, "[comment]"))).toContain("needs read");
    expect(load(file("https://relay.example.com", undefined, "[read, publish]"))).toContain("allow");
    expect(load(file("https://relay.example.com"), { MOOSE_CONNECTOR_KEY: "short" })).toContain("32");
    expect(load(file("https://relay.example.com"), { GITLAB_WEBHOOK_SECRET: "short" })).toContain("GITLAB_WEBHOOK_SECRET");
  });
});

describe("a page too large for the connector", () => {
  /** 250 diffs; a page that holds the 150th is too large while it holds more than `most`. */
  const gitlab = (most: number) =>
    new GitlabApi({
      baseUrl: MOOSE_SIDE,
      token: "",
      fetch: async (input) => {
        const q = new URL(String(input)).searchParams;
        const [size, page] = [Number(q.get("per_page")), Number(q.get("page"))];
        const from = (page - 1) * size;
        if (from <= 149 && 149 < from + size && size > most) return new Response(null, { status: 413 });
        const items = Array.from({ length: Math.min(size, 250 - from) }, (_, i) => ({ new_path: `f${from + i}` }));
        return Response.json(items, { headers: { "x-next-page": from + size < 250 ? String(page + 1) : "" } });
      },
    });

  it("is asked for again in smaller pages, each item once", async () => {
    expect((await gitlab(1).diffs("group/app", 7)).map((d) => d.new_path)).toEqual(Array.from({ length: 250 }, (_, i) => `f${i}`));
  });

  it("is bounded by the items read, not by the requests", async () => {
    let requests = 0;
    const api = new GitlabApi({
      baseUrl: MOOSE_SIDE,
      token: "",
      fetch: async (input) => {
        const q = new URL(String(input)).searchParams;
        requests++;
        if (Number(q.get("per_page")) > 20) return new Response(null, { status: 413 });
        return Response.json([{ new_path: "f" }], { headers: { "x-next-page": String(Number(q.get("page")) + 1) } });
      },
    });
    await expect(api.diffs("group/app", 7)).rejects.toMatchObject({ status: 413, permanent: true, message: "GitLab: HTTP 413 (more than 10000 items)" });
    // 500 pages of 20, and a refused try at 100 first and wherever the pages line up.
    expect(requests).toBeGreaterThan(500);
  });

  it("is given up for good when one item is too large", async () => {
    await expect(gitlab(0).diffs("group/app", 7)).rejects.toMatchObject({ status: 413, permanent: true });
  });
});

describe("gitlab.via in Moose's configuration", () => {
  const env = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_CONFIG: "f", DATABASE_URL: "postgres://x", KEY };
  const yaml = (more = "", via = "site1") => `
database: { urlFromEnv: DATABASE_URL }
connectors: { site1: { keyFromEnv: KEY } }
gitlab: { baseUrl: "https://gitlab.example.com", projects: [group/app], via: ${via} }
${more}`;
  const load = (over: Record<string, string> = {}, text = yaml()) => loadConfig({ ...env, ...over }, () => text);

  it("starts with no GitLab token and no webhook secret", () => {
    const cfg = load();
    expect(cfg.secrets.gitlab).toEqual({});
    expect(cfg.secrets.connectorKeys).toEqual({ site1: [KEY] });
    expect(load({ GITLAB_WEBHOOK_SECRET: SECRET }).secrets.gitlab).toEqual({ webhookSecret: SECRET });
  });

  it.each(["GITLAB_TOKEN", "GITLAB_PUBLISH_TOKEN"])("refuses %s", (name) => {
    expect(() => load({ [name]: "glpat-x" })).toThrow(`${name} must not be set`);
  });

  it("refuses code changes, an unknown connector, and a key that is another's or short", () => {
    const changes = `writeControls: { sre: [U1, U2] }
jobQueue: { runners: { code: { keyFromEnv: RUNNER, kinds: [code], hosts: [gitlab] } } }
codeChanges: { repos: { app: { project: group/app } } }`;
    expect(() => load({ RUNNER: KEY2 }, yaml(changes))).toThrow("not available with gitlab.via");
    expect(() => load({}, yaml("", "elsewhere"))).toThrow("not in connectors");
    expect(() => load({ RUNNER: KEY }, yaml("jobQueue: { runners: { r: { keyFromEnv: RUNNER, kinds: [review], hosts: [gitlab] } } }"))).toThrow("also");
    expect(() => load({ KEY: "short" })).toThrow("32");
  });

  it("keeps the relay port apart from the Slack and O2 ports with connectors alone", () => {
    expect(() => load({}, yaml("peerRelay: { port: 3000 }"))).toThrow("must differ from slack.port");
  });

  it.each(["review", "code"])("refuses a %s runner that does not state hosts", (kind) => {
    const runner = (hosts: string) => yaml(`jobQueue: { runners: { r: { keyFromEnv: RUNNER, kinds: [${kind}]${hosts} } } }`);
    expect(() => load({ RUNNER: KEY2 }, runner(""))).toThrow("must be stated with gitlab.via");
    expect(load({ RUNNER: KEY2 }, runner(", hosts: [github]")).secrets.runners!.r!.hosts).toEqual(["github"]);
    // Without via, both hosts as before.
    const direct = runner("").replace(", via: site1", "");
    expect(load({ RUNNER: KEY2, GITLAB_TOKEN: "t", GITLAB_WEBHOOK_SECRET: SECRET }, direct).secrets.runners!.r!.hosts).toEqual(["github", "gitlab"]);
  });
});

describe("Moose and a connector", () => {
  it("reads and comments through it, sending no headers", async () => {
    const gl = fakeGitlab();
    const m = await moose();
    const viaConnector = m.connectors.fetchVia("site1", MOOSE_SIDE);
    connector(m.url, gl);
    await until(async () => (await m.api.me().catch(() => undefined)) !== undefined);
    expect(await m.api.me()).toEqual(BOT);
    gl.note(DEV, "one");
    gl.note(DEV, "two");
    const pages = [];
    for await (const page of m.api.discussions("group/app", 7)) pages.push(...page);
    expect(pages.map((d) => d.notes[0]!.body)).toEqual(["one", "two"]);
    await expect(m.api.project("group/other")).rejects.toMatchObject({ status: 403, permanent: true });
    await expect(m.api.mergeRequest("group/app", 8)).resolves.toBeUndefined();
    expect([...gl.tokens]).toEqual(["glpat-inside"]);
    expect(await (await viaConnector(`${MOOSE_SIDE}/api/v4/user`, { headers: { "private-token": "leaked" } })).json()).toEqual(BOT);
    expect([...gl.tokens]).toEqual(["glpat-inside"]);
    expect(m.connectors.render()).toContain('moose_connector_up{connector="site1"} 1');
    expect(m.connectors.render()).toContain('moose_connector_up{connector="site2"} 0');
    expect(m.connectors.render().join("\n")).toMatch(/moose_connector_calls_total\{connector="site1",outcome="rejected"\} 2/);
  });

  it("says a call was not sent when no connector polls, and maybe sent when one took it and said nothing", async () => {
    const gl = fakeGitlab();
    const m = await moose();
    await expect(m.api.addNote("group/app", 7, undefined, "x")).rejects.toMatchObject({ status: 429, retryAfterSec: 30 });
    const c = connector(m.url, gl, { lose: (q) => q.method === "POST" });
    await until(() => m.connectors.render().includes('moose_connector_up{connector="site1"} 1'));
    const lost = (await m.api.addNote("group/app", 7, undefined, "x").catch((e: unknown) => e)) as GitlabError;
    expect(lost.status).toBeUndefined();
    expect(gl.posted).toHaveLength(1);
    await c.stop();
    // Queued and never taken.
    await expect(m.api.addNote("group/app", 7, undefined, "y")).rejects.toMatchObject({ status: 429 });
    expect(gl.posted).toHaveLength(1);
  });

  it("drops a query whose poll was sent more than 30 s ago", async () => {
    let now = 1_000_000;
    let made = 0;
    const stop = new AbortController();
    const c = createConnector({
      cfg: cfgFor("http://relay.example.com"),
      secrets: { key: KEY, token: "t" },
      log: quiet,
      signal: stop.signal,
      now: () => now,
      fetch: async (input) => {
        if (new URL(String(input)).origin === INSIDE) return (made++, Response.json({}));
        now += 31_000;
        stop.abort();
        return Response.json({ queries: [{ id: randomUUID(), query: { method: "GET", path: "/user", search: "" }, timeoutMs: 1000 }] });
      },
    });
    await c.run();
    expect(made).toBe(0);
  });

  it("says a query polled too late to run was not sent", async () => {
    let skew = 0;
    const store = new MemoryQueryStore<ConnectorQuery, ConnectorResult>(() => Date.now() + skew);
    const m = await moose({ store });
    await store.seen("site1");
    const submit = vi.spyOn(store, "submit");
    const sent = m.api.addNote("group/app", 7, undefined, "x").catch((e: unknown) => e);
    await until(() => submit.mock.calls.length);
    // 1.5 s of its 10 are left.
    skew = 8_500;
    const poll = await fetch(`${m.url}/connectors/v1/poll`, { method: "POST", headers: { authorization: `Bearer ${KEY}` }, body: JSON.stringify({ slots: 1 }) });
    expect(await poll.json()).toEqual({ queries: [] });
    expect(await sent).toMatchObject({ status: 429, retryAfterSec: 30 });
    expect(m.connectors.render()).toContain('moose_connector_calls_total{connector="site1",outcome="not_sent"} 1');
  });

  it("counts a 429 from GitLab or the connector's limit as rejected", async () => {
    const m = await moose();
    const stop = new AbortController();
    stoppers.push(() => stop.abort());
    const c = createConnector({
      cfg: cfgFor(m.url),
      secrets: { key: KEY, token: "t" },
      log: quiet,
      signal: stop.signal,
      fetch: async (input, init) => (new URL(String(input)).origin === INSIDE ? new Response(null, { status: 429 }) : fetch(input, init)),
    });
    const running = c.run();
    stoppers.push(async () => (stop.abort(), await running));
    await until(() => m.connectors.render().includes('moose_connector_up{connector="site1"} 1'));
    await expect(m.api.me()).rejects.toMatchObject({ status: 429 });
    expect(m.connectors.render()).toContain('moose_connector_calls_total{connector="site1",outcome="rejected"} 1');
    expect(m.connectors.render()).toContain('moose_connector_calls_total{connector="site1",outcome="not_sent"} 0');
  });

  it("says a GET was not sent when the store fails, and that a write may have been", async () => {
    const down = () => Promise.reject(new Error("down"));
    const store = new MemoryQueryStore<ConnectorQuery, ConnectorResult>();
    vi.spyOn(store, "up").mockImplementation(down);
    const m = await moose({ store });
    await expect(m.api.me()).rejects.toMatchObject({ status: 429 });
    await expect(m.api.addNote("group/app", 7, undefined, "x")).rejects.toMatchObject({ status: 429 });
    vi.mocked(store.up).mockResolvedValue(true);
    vi.spyOn(store, "submit").mockImplementation(down);
    await expect(m.api.me()).rejects.toMatchObject({ status: 429 });
    // No status: the reply outbox searches before it posts again.
    await expect(m.api.addNote("group/app", 7, undefined, "x")).rejects.toMatchObject({ status: undefined });
    expect(m.connectors.render()).toContain('moose_connector_calls_total{connector="site1",outcome="unsure"} 1');
  });

  it("refuses a wrong key, and a key's queries stay its own", async () => {
    const gl = fakeGitlab();
    const m = await moose();
    const bad = connector(m.url, gl, { key: "w".repeat(40) });
    await until(() => JSON.stringify(bad.logs).includes("HTTP 401: Moose does not know this key"));
    connector(m.url, gl, { key: KEY2 });
    await until(() => m.connectors.render().includes('moose_connector_up{connector="site2"} 1'));
    // Only site1 may answer for site1.
    await expect(m.api.me()).rejects.toMatchObject({ status: 429 });
    expect(gl.calls).toEqual([]);
  });

  it("receives four results of a connector at once, and a refused one is sent again", async () => {
    const m = await moose();
    const post = (body: BodyInit, key = KEY) =>
      fetch(`${m.url}/connectors/v1/results/${randomUUID()}`, { method: "POST", headers: { authorization: `Bearer ${key}` }, body, duplex: "half" } as RequestInit).then((r) => r.status);
    const held: ReadableStreamDefaultController<Uint8Array>[] = [];
    const slow = Array.from({ length: 4 }, () => post(new ReadableStream<Uint8Array>({ start: (c) => (held.push(c), c.enqueue(new TextEncoder().encode('{"status":200,'))) })));
    const result = JSON.stringify({ status: 200, body: "x".repeat(2 * 1024 * 1024) });
    await until(async () => (await post(result)) === 429);
    // Another connector is not held up: nobody waits for its id.
    expect(await post(result, KEY2)).toBe(404);
    for (const c of held) (c.enqueue(new TextEncoder().encode('"body":""}')), c.close());
    expect(await Promise.all(slow)).toEqual([404, 404, 404, 404]);
    expect(await post(result)).toBe(404);

    // The connector's side of a 429.
    const gl = fakeGitlab();
    let asked = false;
    let refused = 0;
    let delivered = 0;
    const stop = new AbortController();
    const c = createConnector({
      cfg: cfgFor("http://relay.example.com"),
      secrets: { key: KEY, token: "t" },
      log: quiet,
      signal: stop.signal,
      fetch: async (input, init) => {
        const at = String(input);
        if (new URL(at).origin === INSIDE) return gl.handle("GET", new URL(at), "t", undefined);
        if (at.endsWith("/poll")) {
          const queries = asked ? [] : [{ id: randomUUID(), query: { method: "GET", path: "/user", search: "" }, timeoutMs: 1000 }];
          asked = true;
          // A poll that answers at once would leave no time for anything else.
          if (!queries.length) await new Promise((r) => setTimeout(r, 20));
          return Response.json({ queries });
        }
        if (!refused++) return new Response("{}", { status: 429 });
        delivered++;
        stop.abort();
        return Response.json({});
      },
    });
    await c.run();
    expect([refused > 0, delivered]).toEqual([true, 1]);
  });

  it.skipIf(!redisUrl)("serves a call of one replica by a connector polling the other, with Redis", async () => {
    const clients = [new Redis(redisUrl!), new Redis(redisUrl!)] as const;
    stoppers.push(() => clients.forEach((c) => c.disconnect()));
    await clients[0].del("connector:{site1}:q", "connector:{site1}:seen");
    const own = clients.map((c) => vi.spyOn(c, "duplicate"));
    const [a, b] = [await moose({ redis: clients[0] }), await moose({ redis: clients[1] })];
    // Results of up to 16 MB do not fit the shared client's 500 ms.
    for (const spy of own) expect(spy).toHaveBeenCalledWith({ commandTimeout: 3_000 });
    const gl = fakeGitlab();
    connector(b.url, gl);
    await until(async () => (await clients[0].exists("connector:{site1}:seen")) === 1);
    expect(await a.api.me()).toEqual(BOT);
    expect((await a.api.addNote("group/app", 7, undefined, "from the other Pod")).body).toBe("from the other Pod");
    await expect(a.api.project("group/other")).rejects.toMatchObject({ status: 403 });
  });

  it.skipIf(!redisUrl)("tells a queued query from one handed out, in Redis as in memory", async () => {
    const r = new Redis(redisUrl!);
    stoppers.push(() => r.disconnect());
    const redis = new RedisQueryStore<string, string>(r, quiet, { prefix: `t-${randomBytes(4).toString("hex")}`, op: "connector", what: "connector" });
    for (const store of [redis, new MemoryQueryStore<string, string>()]) {
      const first = (await store.submit("s", "q1", 5000))!;
      expect(await store.forget("s", first)).toBe(true);
      const second = (await store.submit("s", "q2", 5000))!;
      expect(await store.take("s")).toMatchObject({ id: second });
      expect(await store.forget("s", second)).toBe(false);
    }
  });
});

describe.skipIf(!admin)("a connector with PostgreSQL", () => {
  const name = `c_${randomBytes(6).toString("hex")}`;
  const sessions = new PgSessions();
  const outbox = new PgReplyOutbox();
  let db: Database;

  async function server(text: string) {
    const c = new pg.Client({ connectionString: admin });
    await c.connect();
    try {
      await c.query(text);
    } finally {
      await c.end();
    }
  }
  beforeAll(async () => {
    await server(`CREATE DATABASE ${name}`);
    const url = Object.assign(new URL(admin!), { pathname: `/${name}` }).href;
    await migrate({ url, log: quiet });
    db = new Database({ url, poolSize: 4, queryTimeoutMs: 20_000, log: quiet, migrationsDir: MIGRATIONS_DIR });
  });
  afterAll(async () => {
    await db.close();
    await server(`DROP DATABASE ${name} WITH (FORCE)`);
  });
  const tx = <T>(fn: (tx: Tx) => Promise<T>) => db.transaction(fn);
  const rows = async <R extends object>(text: string) => (await tx((t) => pgTx(t).query<R>(text))).rows;
  beforeEach(async () => {
    await rows("TRUNCATE sessions, session_keys, session_merges, session_entries, inbox_events, reply_outbox, gitlab_reconcile");
  });

  async function reply() {
    await tx(async (t) => {
      const { sessionId } = await sessions.resolve(t, "gitlab:gitlab.example.com:group/app:mr:7");
      await outbox.add(t, { idempotencyKey: "r1", sessionId, target: { kind: "gitlab", project: "group/app", iid: 7, channel: "group/app!7" }, body: { text: "hello" } });
    });
  }
  const state = async () => (await rows<{ state: string; attempts: number }>("SELECT state, attempts FROM reply_outbox"))[0];
  const worker = (api: GitlabApi) => replyDelivery({ db, outbox, senders: { gitlab: gitlabReplySender(api, MOOSE_SIDE) }, holder: "test", log: quiet, leaseMs: 3_000 });
  const tick = async (w: ReturnType<typeof replyDelivery>) => void (await (await w.tick()).done);

  it("posts a comment exactly once when its result is lost", async () => {
    const gl = fakeGitlab();
    const m = await moose();
    connector(m.url, gl, { lose: (q) => q.method === "POST" });
    await until(() => m.connectors.render().includes('moose_connector_up{connector="site1"} 1'));
    await reply();
    const w = worker(m.api);
    await tick(w);
    expect(gl.posted).toHaveLength(1);
    expect(await state()).toMatchObject({ state: "sending" });
    await until(async () => (await rows("SELECT 1 FROM reply_outbox WHERE expires_at < clock_timestamp()")).length === 1);
    await new Promise((r) => setTimeout(r, 100));
    await tick(w);
    expect(await state()).toMatchObject({ state: "sent" });
    expect(gl.posted).toHaveLength(1);
  });

  it("counts no attempt for a query never handed out, and posts it later", async () => {
    const gl = fakeGitlab();
    const m = await moose();
    const first = connector(m.url, gl);
    await until(() => m.connectors.render().includes('moose_connector_up{connector="site1"} 1'));
    // Seen within the minute, and polling no more.
    await first.stop();
    await reply();
    await tick(worker(m.api));
    expect(await state()).toEqual({ state: "pending", attempts: 0 });
    expect(gl.calls).toEqual([]);
    connector(m.url, gl);
    await rows("UPDATE reply_outbox SET retry_at = NULL");
    await tick(worker(m.api));
    expect(await state()).toEqual({ state: "sent", attempts: 1 });
    expect(gl.posted).toHaveLength(1);
  });

  function entry(api: GitlabApi, secret?: string) {
    return createGitlabEntry({
      cfg: gitlabSchema.parse({ baseUrl: MOOSE_SIDE, projects: ["group/app"], via: "site1" }),
      secret,
      api,
      db,
      inbox: new PgInbox(),
      sessions,
      outbox,
      log: quiet,
    });
  }
  const stored = async () => (await rows<{ kind: string; payload: object }>("SELECT kind, payload FROM inbox_events")).map((r) => [r.kind, r.payload]);

  /** Posts a webhook to the connector's own route. */
  async function deliver(c: ReturnType<typeof createConnector>, body: unknown, token = SECRET) {
    const s: PortServer = createPortServer({ routes: { "/gitlab/": c.webhook }, log: quiet, name: "webhook" });
    await s.listen(0, "127.0.0.1");
    const res = await fetch(`http://127.0.0.1:${(s.server.address() as AddressInfo).port}/gitlab/webhook`, { method: "POST", headers: { "x-gitlab-token": token }, body: typeof body === "string" ? body : JSON.stringify(body) });
    await res.body?.cancel();
    await s.close(0);
    return res.status;
  }

  /** A connector that does not poll: its webhook alone, with what it sent Moose. */
  function hooks(url: string, gl: ReturnType<typeof fakeGitlab>, key = KEY) {
    const sent: unknown[] = [];
    const c = createConnector({
      cfg: cfgFor(url),
      secrets: { key, token: "t", webhookSecret: SECRET },
      log: quiet,
      signal: new AbortController().signal,
      fetch: async (input, init) => {
        if (new URL(String(input)).origin === INSIDE) return gl.handle("GET", new URL(String(input)), "t", undefined);
        sent.push(JSON.parse(String(init!.body)));
        return fetch(input, init);
      },
    });
    return { c, sent };
  }

  it("relays a mention as three fields, stored once however many connectors get it", async () => {
    const gl = fakeGitlab();
    let e: ReturnType<typeof entry>;
    const m = await moose({ webhook: { connector: "site1", store: (ref) => e.relayed(ref) } });
    e = entry(m.api);
    const one = hooks(m.url, gl);
    const two = hooks(m.url, gl);
    const n = gl.note(DEV, "@moose review, the password is hunter2");
    expect(await deliver(one.c, hook(n, DEV, { project: "Group/App" }))).toBe(200);
    expect(await deliver(two.c, hook(n, DEV))).toBe(200);
    // GitLab's spelling is relayed, and Moose stores its own.
    expect(one.sent).toEqual([{ project: "Group/App", iid: 7, noteId: n.id }]);
    expect(two.sent).toEqual([{ project: "group/app", iid: 7, noteId: n.id }]);
    expect(await stored()).toEqual([[GITLAB_EVENT, { project: "group/app", iid: 7, noteId: n.id }]]);
  });

  it("forwards nothing for a wrong token, an oversize body or a comment that is not for the bot", async () => {
    const gl = fakeGitlab();
    const h = hooks("http://127.0.0.1:1", gl);
    const n = gl.note(DEV, "@moose review");
    expect(await deliver(h.c, hook(n, DEV), "wrong")).toBe(401);
    expect(await deliver(h.c, JSON.stringify(hook({ id: n.id, body: `@moose ${"x".repeat(5 * 1024 * 1024)}` }, DEV)))).toBe(413);
    for (const [body, user, o] of [
      ["@moose review", DEV, { kind: "push" }],
      ["@moose review", DEV, { type: "Issue" }],
      ["@moose review", DEV, { system: true }],
      ["@moose review", DEV, { project: "group/other" }],
      ["@moose review", BOT, {}],
      ["please review", DEV, {}],
      ["> @moose review", DEV, {}],
    ] as const) {
      expect(await deliver(h.c, hook({ id: n.id, body }, user, o)), `${body} ${JSON.stringify(o)}`).toBe(200);
    }
    expect(h.sent).toEqual([]);
  });

  it("answers 503 while it cannot read the bot's account", async () => {
    const c = createConnector({ cfg: cfgFor("https://relay.example.com"), secrets: { key: KEY, token: "t", webhookSecret: SECRET }, log: quiet, signal: new AbortController().signal, fetch: async () => new Response("{}", { status: 500 }) });
    expect(await deliver(c, hook({ id: 1, body: "@moose review" }, DEV))).toBe(503);
  });

  it("gets GitLab a 200 with Moose down, and reconciliation finds the comment", async () => {
    const gl = fakeGitlab();
    const h = hooks("http://127.0.0.1:1", gl);
    const n = gl.note(DEV, "@moose review");
    expect(await deliver(h.c, hook(n, DEV))).toBe(200);
    expect(h.sent).toHaveLength(1);
    expect(await stored()).toEqual([]);
    const m = await moose();
    connector(m.url, gl);
    await until(() => m.connectors.render().includes('moose_connector_up{connector="site1"} 1'));
    await entry(m.api).reconcile();
    expect(await stored()).toEqual([[GITLAB_EVENT, { project: "group/app", iid: 7, noteId: n.id }]]);
  });

  it("takes a relayed webhook from the connector gitlab.via names only, for its projects, and no other field", async () => {
    let e: ReturnType<typeof entry>;
    const m = await moose({ webhook: { connector: "site1", store: (ref) => e.relayed(ref) } });
    e = entry(m.api);
    const post = async (key: string, body: object) => (await fetch(`${m.url}/connectors/v1/webhook`, { method: "POST", headers: { authorization: `Bearer ${key}` }, body: JSON.stringify(body) })).status;
    const ref = { project: "group/app", iid: 7, noteId: 5 };
    expect(await post("w".repeat(40), ref)).toBe(401);
    expect(await post(KEY2, ref)).toBe(403);
    expect(await post(KEY, { ...ref, project: "group/other" })).toBe(403);
    expect(await post(KEY, { ...ref, text: "@moose review" })).toBe(400);
    expect(await post(KEY, { ...ref, project: "x".repeat(2000) })).toBe(413);
    expect(await stored()).toEqual([]);
    expect(await post(KEY, ref)).toBe(200);
    expect(await stored()).toHaveLength(1);
  });
});
