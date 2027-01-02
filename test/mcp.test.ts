import { createPublicKey, generateKeyPairSync, verify as cryptoVerify, type JsonWebKeyInput } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stringify } from "yaml";
import { z } from "zod";
import { wasRepaired } from "../src/agent/executed.js";
import { resultSummary } from "../src/entries/o2-events.js";
import { createLlmModels } from "../src/llm/models.js";
import { loadConfig } from "../src/config/index.js";
import { duration, listedDashboards, McpGuard, trailingLimit, type McpServerPolicy } from "../src/guardrails/tools.js";
import { createMcpRequesterSigner, McpHub, startMcp, type McpRequesterSigner, type McpServerConfig } from "../src/mcp/index.js";
import { neutralizeLinks } from "../src/router/agent.js";
import { PiAgentRunner } from "../src/runs/pi-runner.js";
import type { RunContext } from "../src/runs/types.js";
import { flow, inFlow } from "../src/sessions/cause.js";
import { SkillPackIndex } from "../src/skillpacks/index.js";
import { callTool, say, scripted, transcriptText } from "./fake-stream.js";

const NOW = Date.parse("2026-11-07T12:00:00Z");
const NOW_US = NOW * 1000;
const HOUR_US = 3600 * 1e6;
const limits = { defaultRangeSec: 3600, maxRangeSec: 86_400, sqlDefaultLimit: 100, sqlMaxLimit: 1000, promMaxPoints: 1000 };
const o2Policy: McpServerPolicy = {
  name: "o2",
  allowTools: ["SearchSQL", "PrometheusRangeQuery", "tool_search", "tools_call", "manage_rules", "missing_tool"],
  innerAllow: ["SearchSQL", "StreamList", "ListDashboards"],
  argAllow: { manage_rules: { operation: ["list", "get"] } },
};
const guardFor = (servers: McpServerPolicy[] = [o2Policy], outputChars = 16_000) => new McpGuard({ servers, maxArgChars: 2000, outputChars, limits, now: () => NOW });

/** A fake O2-like MCP server over Streamable HTTP (stateless): records every call and the request headers. */
class FakeMcp {
  calls: { tool: string; args: Record<string, unknown> }[] = [];
  headers: IncomingHttpHeaders[] = [];
  /** Every request's connection is dropped (the server is gone). */
  down = false;
  /** Requests that fail with `failStatus` before the server answers again; 404 is a session it no longer knows. */
  failNext = 0;
  failStatus = 404;
  /** Requests are accepted but never answered. */
  hang = false;
  /** Start hanging once the `failNext` failures are used up. */
  hangAfterFailures = false;
  /** Called on every request first; a status rejects it (401/403 as the server's answer about its caller). */
  checkAuth?: (authorization: string | undefined) => number | undefined;
  /** Body of a `failNext` failure; "$AUTH" echoes the request's Authorization header. */
  failBody?: string;
  output = "ok";
  private http?: Server;
  port = 0;

  url(): string {
    return `http://127.0.0.1:${this.port}/mcp`;
  }

  private build(): McpServer {
    const server = new McpServer({ name: "fake-o2", version: "1" });
    const record = (tool: string) => async (args: Record<string, unknown>) => {
      this.calls.push({ tool, args });
      return { content: [{ type: "text" as const, text: this.output }] };
    };
    const loose = { request_body: z.any().optional(), query: z.any().optional() };
    server.registerTool("SearchSQL", { description: "Search with SQL", inputSchema: loose }, record("SearchSQL"));
    server.registerTool(
      "PrometheusRangeQuery",
      { description: "PromQL range query", inputSchema: { query: z.string(), start: z.string(), end: z.string(), step: z.string().optional() } },
      record("PrometheusRangeQuery"),
    );
    server.registerTool("tools_call", { inputSchema: { tool: z.string(), args: z.any().optional(), detail: z.string().optional() } }, record("tools_call"));
    server.registerTool("tool_search", { inputSchema: { query: z.string() } }, record("tool_search"));
    server.registerTool("manage_rules", { inputSchema: { operation: z.string() } }, record("manage_rules"));
    server.registerTool("DeleteStream", { inputSchema: { name: z.string() } }, record("DeleteStream"));
    server.registerTool("broken", { inputSchema: {} }, async () => ({ isError: true, content: [{ type: "text" as const, text: "stream not found" }] }));
    return server;
  }

  async listen(port = 0): Promise<this> {
    this.http = createServer(async (req, res) => {
      this.headers.push(req.headers);
      if (this.hang) return;
      if (this.down) return void req.socket.destroy();
      const denied = this.checkAuth?.(req.headers.authorization);
      if (denied) return void res.writeHead(denied).end("denied");
      if (this.failNext > 0) {
        this.failNext--;
        if (this.failNext === 0 && this.hangAfterFailures) this.hang = true;
        const body = this.failBody === "$AUTH" ? String(req.headers.authorization ?? "") : (this.failBody ?? "down");
        res.writeHead(this.failStatus).end(body);
        return;
      }
      const server = this.build();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res);
    });
    await new Promise<void>((r) => this.http!.listen(port, "127.0.0.1", () => r()));
    this.port = (this.http.address() as AddressInfo).port;
    return this;
  }

  async stop(): Promise<void> {
    this.hang = false;
    this.http?.closeAllConnections();
    await new Promise<void>((r) => (this.http ? this.http.close(() => r()) : r()));
  }
}

const log = { info: () => {}, warn: () => {} };
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

async function fake(): Promise<FakeMcp> {
  const f = await new FakeMcp().listen();
  cleanup.push(() => f.stop());
  return f;
}

function hubFor(
  servers: ({ name: string; url: string } & Partial<McpServerConfig>)[],
  o: { env?: NodeJS.ProcessEnv; outputChars?: number; reconnectMinMs?: number; connectTimeoutMs?: number; signer?: McpRequesterSigner } = {},
) {
  const cfgs = servers.map((s) => ({ ...o2Policy, headersFromEnv: {}, argPatternAllow: {}, repeatable: [], auth: "service" as const, ...s }));
  const hub = new McpHub({
    servers: cfgs,
    guard: guardFor(cfgs, o.outputChars),
    connectTimeoutMs: o.connectTimeoutMs ?? 2000,
    callTimeoutMs: 2000,
    reconnectMinMs: o.reconnectMinMs ?? 20,
    reconnectMaxMs: Math.max(40, o.reconnectMinMs ?? 0),
    env: o.env ?? {},
    ...(o.signer && { requester: o.signer }),
    log,
  });
  cleanup.push(() => hub.close());
  return hub;
}

/** Run one model-issued tool call through the pi-agent-core runner, as a real run does; returns what the model saw. */
async function runToolCall(hub: McpHub, name: string, args: Record<string, unknown>) {
  const cfg = loadConfig({ SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", LLM_MODEL: "m" });
  const stream = scripted([callTool(name, args as never), say("done")]);
  const runner = new PiAgentRunner({
    jobOnly: [],
    llmModels: createLlmModels(cfg),
    index: new SkillPackIndex(),
    botName: "moose",
    entries: {},
    tools: () => hub.tools(),
    guard: hub.guard.check,
    unavailable: () => hub.unavailable(),
    firstTokenTimeoutMs: 1000,
    maxRetries: 0,
    charsPerToken: 4,
    streamFn: stream,
    now: () => NOW,
  });
  const ended: { args?: unknown; output: string; data?: unknown }[] = [];
  const ctx: RunContext = {
    runId: "r1",
    signal: new AbortController().signal,
    budget: { maxSteps: 5, softDeadline: Number.MAX_SAFE_INTEGER, maxInputTokens: 100_000 },
    observer: { toolEnd: (c) => ended.push({ args: c.args, output: c.output, ...(c.data !== undefined && { data: c.data }) }) },
  };
  await runner.run({ source: "o2", sessionId: "s1", question: "q" }, ctx);
  // The system prompt is the transcript's first message.
  return { firstRequest: transcriptText(stream.calls[0]!.context), seen: transcriptText(stream.calls[1]!.context), ended };
}

describe("MCP client", () => {
  it("offers only allowlisted tools, named <server>__<tool>, and sends the configured headers", async () => {
    const f = await fake();
    const hub = hubFor([{ name: "o2", url: f.url(), headersFromEnv: { Authorization: "O2_AUTH" } }], { env: { O2_AUTH: "Basic abc" } });
    await hub.start();
    expect(hub.tools().map((t) => t.name)).toEqual(["o2__SearchSQL", "o2__PrometheusRangeQuery", "o2__tool_search", "o2__tools_call", "o2__manage_rules"]);
    expect(hub.unavailable()).toEqual([]);
    expect(f.headers.every((h) => h.authorization === "Basic abc")).toBe(true);
  });

  it("runs a call through the runner: the result reaches the model, redacted", async () => {
    const f = await fake();
    f.output = "rows: 3, token=supersecretvalue123";
    const hub = hubFor([{ name: "o2", url: f.url() }]);
    await hub.start();
    const { seen } = await runToolCall(hub, "o2__tool_search", { query: "streams" });
    expect(f.calls).toEqual([{ tool: "tool_search", args: { query: "streams" } }]);
    expect(seen).toContain("rows: 3, token=[REDACTED]");
    expect(seen).not.toContain("supersecretvalue123");
  });

  it("truncates long output and tells the model to narrow the query", async () => {
    const f = await fake();
    f.output = "x".repeat(500);
    const hub = hubFor([{ name: "o2", url: f.url() }], { outputChars: 100 });
    await hub.start();
    const { seen } = await runToolCall(hub, "o2__tool_search", { query: "a" });
    expect(seen).toContain(`${"x".repeat(100)}\n\n[Output truncated: 100 of 500 characters shown. Narrow the query`);
  });

  it("refuses a tools_call whose inner tool is not in innerAllow, without calling the server", async () => {
    const f = await fake();
    const hub = hubFor([{ name: "o2", url: f.url() }]);
    await hub.start();
    const { seen } = await runToolCall(hub, "o2__tools_call", { tool: "DeleteStream", args: { name: "k8s_logs" } });
    expect(f.calls).toEqual([]);
    expect(seen).toContain('Not allowed: tools_call may only run SearchSQL, StreamList, ListDashboards on o2, not "DeleteStream"');
  });

  it("fills in the time range and LIMIT of SQL without them, also inside tools_call", async () => {
    const f = await fake();
    const hub = hubFor([{ name: "o2", url: f.url() }]);
    await hub.start();
    const { ended } = await runToolCall(hub, "o2__SearchSQL", { query: { sql: "SELECT count(*) FROM k8s_logs" } });
    // The entry gets what ran, not what the model sent: evidence links must reproduce the query.
    expect(ended[0]?.args).toEqual(f.calls[0]?.args);
    await runToolCall(hub, "o2__tools_call", { tool: "SearchSQL", args: { request_body: { query: { sql: "SELECT * FROM t LIMIT 20" } } } });
    expect(f.calls[0]).toEqual({
      tool: "SearchSQL",
      args: { request_body: { query: { sql: "SELECT count(*) FROM k8s_logs\nLIMIT 100", start_time: NOW_US - HOUR_US, end_time: NOW_US, size: 100 } } },
    });
    expect(f.calls[1]?.args).toEqual({
      tool: "SearchSQL",
      args: { request_body: { query: { sql: "SELECT * FROM t LIMIT 20", start_time: NOW_US - HOUR_US, end_time: NOW_US, size: 20 } } },
    });
  });

  it("lists dashboards of every folder with their folder ids, without the panel definitions", async () => {
    const f = await fake();
    // O2's normalized full detail: every field of each dashboard, the panels included.
    const panels = { panels: [{ id: "p1", type: "line", queries: [{ query: "SELECT * FROM k8s_logs" }] }] };
    f.output = JSON.stringify({
      total: 2,
      items: [
        { dashboard_id: "d1", title: "L1 Overview", description: "", folder_id: "f7", folder_name: "Network", owner: "a@example.com", hash: "h", v8: panels },
        { dashboard_id: "d2", title: "GPU", folder_id: "default", folder_name: "default", v8: panels },
      ],
    });
    const hub = hubFor([{ name: "o2", url: f.url() }]);
    await hub.start();
    const { seen, ended } = await runToolCall(hub, "o2__tools_call", { tool: "ListDashboards", args: {} });
    // Only the full detail level has the folder ids; no filter would list the default folder only.
    expect(f.calls).toEqual([{ tool: "tools_call", args: { tool: "ListDashboards", args: { title: "" }, detail: "full" } }]);
    expect(seen).toContain('"folder_id":"f7"');
    expect(seen).not.toContain("SELECT * FROM k8s_logs");
    expect(ended[0]!.data).toEqual({
      dashboards: [
        { dashboard_id: "d1", title: "L1 Overview", folder_id: "f7", folder_name: "Network", owner: "a@example.com" },
        { dashboard_id: "d2", title: "GPU", folder_id: "default", folder_name: "default" },
      ],
    });
  });

  it("refuses SQL over more than 24 hours", async () => {
    const f = await fake();
    const hub = hubFor([{ name: "o2", url: f.url() }]);
    await hub.start();
    const { seen } = await runToolCall(hub, "o2__SearchSQL", {
      request_body: { query: { sql: "SELECT 1 LIMIT 1", start_time: NOW_US - 48 * HOUR_US, end_time: NOW_US } },
    });
    expect(f.calls).toEqual([]);
    expect(seen).toContain("Not allowed: the time range is 48h; one query covers at most 24h");
  });

  it("a server that is down at startup does not block it; the agent is told, and it is picked up when it comes back", async () => {
    const f = await fake();
    f.down = true;
    const hub = hubFor([
      { name: "o2", url: f.url() },
      { name: "o2prod", url: "http://127.0.0.1:1/mcp" },
    ]);
    await hub.start();
    expect(hub.tools()).toEqual([]);
    expect(hub.unavailable()).toEqual(["o2", "o2prod"]);
    const { firstRequest } = await runToolCall(hub, "read_skill", { name: "x" });
    expect(firstRequest).toContain("Unavailable data sources right now: o2, o2prod.");

    f.down = false;
    await expect.poll(() => hub.unavailable(), { timeout: 2000 }).toEqual(["o2prod"]);
    expect(hub.tools().map((t) => t.name)).toContain("o2__SearchSQL");
  });

  it("keeps a secret in the body of an HTTP error from the model", async () => {
    const canary = `glpat-${"c4n4".repeat(6)}`;
    const f = await fake();
    const hub = hubFor([{ name: "o2", url: f.url() }]);
    await hub.start();
    f.failNext = 1;
    f.failStatus = 400;
    f.failBody = `bad query ${canary}`;
    const { seen } = await runToolCall(hub, "o2__tool_search", { query: "a" });
    expect(seen).toContain("HTTP 400: bad query [REDACTED]");
    expect(seen).not.toContain(canary);
  });

  it("a server that goes away mid-run fails the call with an error the model can act on, then reconnects", async () => {
    const f = await fake();
    const hub = hubFor([{ name: "o2", url: f.url() }]);
    await hub.start();
    f.down = true;
    const { seen } = await runToolCall(hub, "o2__tool_search", { query: "a" });
    expect(seen).toContain("Data source o2 is unavailable");
    expect(seen).toContain("Continue without it and say what you could not check.");
    expect(hub.unavailable()).toEqual(["o2"]);
    // The tools stay listed, so the next run sees the same tool set.
    expect(hub.tools().map((t) => t.name)).toContain("o2__tool_search");

    f.down = false;
    await expect.poll(() => hub.unavailable(), { timeout: 2000 }).toEqual([]);
    const again = await runToolCall(hub, "o2__tool_search", { query: "b" });
    expect(again.seen).toContain("ok");
    expect(hub.unavailable()).toEqual([]);
  });

  it("reconnects outside the flow of the run that saw the failure", async () => {
    const f = await fake();
    const hub = hubFor([{ name: "o2", url: f.url() }]);
    await hub.start();
    const seen: [string, unknown][] = [];
    const spies = (["warn", "info"] as const).map((l) => vi.spyOn(log, l).mockImplementation(((_: unknown, msg: string) => void seen.push([msg, flow.getStore()])) as never));
    cleanup.push(async () => spies.forEach((x) => x.mockRestore()));
    f.down = true;
    await inFlow({ flowId: "flow-1" }, () => runToolCall(hub, "o2__tool_search", { query: "a" }));
    await expect.poll(() => seen.length, { timeout: 2000 }).toBeGreaterThan(2);
    f.down = false;
    await expect.poll(() => hub.unavailable(), { timeout: 2000 }).toEqual([]);
    const lines = seen.filter(([msg]) => msg.startsWith("mcp: "));
    expect(lines[0]).toEqual(["mcp: server unavailable", "flow-1"]);
    expect(lines.at(-1)).toEqual(["mcp: connected", undefined]);
    expect(lines.filter(([, f]) => f).length).toBeLessThan(lines.length - 1);
  });

  it("a call that loses its connection once (server restart, expired session) reconnects and retries", async () => {
    const f = await fake();
    const hub = hubFor([{ name: "o2", url: f.url() }]);
    await hub.start();
    f.failNext = 1;
    const { seen } = await runToolCall(hub, "o2__tool_search", { query: "a" });
    expect(seen).toContain("ok");
    expect(f.calls).toEqual([{ tool: "tool_search", args: { query: "a" } }]);
    expect(hub.unavailable()).toEqual([]);
  });

  it("parallel calls that hit the same expired session share one reconnect and all retry", async () => {
    const f = await fake();
    const hub = hubFor([{ name: "o2", url: f.url() }]);
    await hub.start();
    f.failNext = 2;
    const tool = hub.tools().find((t) => t.name === "o2__tool_search")!;
    const results = await Promise.all([tool.execute("1", { query: "a" }), tool.execute("2", { query: "b" })]);
    expect(results.map((r) => r.isError)).toEqual([undefined, undefined]);
    expect(f.calls.map((c) => c.args.query).sort()).toEqual(["a", "b"]);
  });

  it("retries a call once after a connection error; failing again marks the server down", async () => {
    const f = await fake();
    const hub = hubFor([{ name: "o2", url: f.url() }], { reconnectMinMs: 60_000 });
    await hub.start();
    const tool = hub.tools().find((t) => t.name === "o2__tool_search")!;
    f.failNext = 1;
    await expect(tool.execute("1", { query: "a" })).resolves.toMatchObject({ content: [{ text: "ok" }] });
    // Call, reconnect (initialize + list), call again: every one of them fails.
    f.failNext = 10;
    await expect(tool.execute("2", { query: "b" })).rejects.toThrow(/Data source o2 is unavailable/);
    expect(hub.unavailable()).toEqual(["o2"]);
  });

  it("a cancelled run does not wait for a reconnect", async () => {
    const f = await fake();
    const hub = hubFor([{ name: "o2", url: f.url() }]);
    await hub.start();
    const tool = hub.tools().find((t) => t.name === "o2__tool_search")!;
    // The call fails, and the reconnect it starts hangs (until the 2 s connect timeout).
    f.failNext = 1;
    f.hangAfterFailures = true;
    const before = f.headers.length;
    const ac = new AbortController();
    const started = Date.now();
    const call = tool.execute("1", { query: "a" }, ac.signal);
    await expect.poll(() => f.headers.length, { timeout: 1000 }).toBe(before + 2);
    ac.abort(new Error("cancelled"));
    await expect(call).rejects.toThrow("cancelled");
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("while a server is down, calls fail at once until the next reconnect is due", async () => {
    const f = await fake();
    const hub = hubFor([{ name: "o2", url: f.url() }], { reconnectMinMs: 60_000 });
    await hub.start();
    f.down = true;
    const tool = hub.tools().find((t) => t.name === "o2__tool_search")!;
    await expect(tool.execute("1", { query: "a" })).rejects.toThrow(/Data source o2 is unavailable/);
    const requests = f.headers.length;
    await expect(tool.execute("2", { query: "b" })).rejects.toThrow(/Data source o2 is unavailable/);
    expect(f.headers.length).toBe(requests);
  });

  it("an error result of the tool reaches the model as an error, and the server stays up", async () => {
    const f = await fake();
    const hub = hubFor([{ name: "o2", url: f.url(), allowTools: ["broken"] }]);
    await hub.start();
    const res = await hub.tools()[0]!.execute("id", {});
    expect(res).toMatchObject({ isError: true, content: [{ type: "text", text: "stream not found" }] });
    expect(hub.unavailable()).toEqual([]);
  });

  it("a missing header env var leaves the server unavailable without naming the value", async () => {
    const f = await fake();
    const hub = hubFor([{ name: "o2", url: f.url(), headersFromEnv: { Authorization: "O2_AUTH" } }]);
    await hub.start();
    expect(hub.unavailable()).toEqual(["o2"]);
    expect(f.headers).toEqual([]);
  });

  it("bounds a session DELETE to a stuck server on startup and shutdown", async () => {
    /** A stateful server: answers initialize with a session id and tools/list, then stops answering `stall` methods. */
    const stall = new Set<string>();
    const server: Server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        if (req.method === "DELETE") {
          if (stall.has("DELETE")) return;
          res.writeHead(200).end();
          return;
        }
        if (req.method !== "POST" || !body) return void res.writeHead(202).end();
        const msg = JSON.parse(body) as { id?: number; method?: string };
        if (stall.has(msg.method ?? "")) return;
        if (msg.method === "initialize") {
          res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s1" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } },
            }),
          );
          return;
        }
        if (msg.method === "tools/list") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { tools: [{ name: "tool_search", description: "search", inputSchema: { type: "object" } }] },
            }),
          );
          return;
        }
        res.writeHead(202).end();
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    cleanup.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;

    // Startup: the server stops answering after initialize. start() gives up at connectTimeout, marks it down and
    // bounds the session DELETE; a previous implementation waited for the DELETE until undici timed out.
    stall.clear();
    stall.add("tools/list");
    stall.add("DELETE");
    const stuck = hubFor([{ name: "o2", url }], { connectTimeoutMs: 300, reconnectMinMs: 60_000 });
    const startedAt = Date.now();
    await stuck.start();
    expect(Date.now() - startedAt).toBeLessThan(1500);
    expect(stuck.unavailable()).toEqual(["o2"]);
    await expect(stuck.close()).resolves.toBeUndefined();

    // Shutdown: a connected server that stops answering the session DELETE does not hold up hub.close().
    stall.clear();
    const hub = hubFor([{ name: "o2", url }], { connectTimeoutMs: 300, reconnectMinMs: 60_000 });
    await hub.start();
    expect(hub.unavailable()).toEqual([]);
    stall.add("DELETE");
    const closingAt = Date.now();
    await hub.close();
    expect(Date.now() - closingAt).toBeLessThan(1500);
  });

  it("startMcp builds the hub from config", async () => {
    const f = await fake();
    const cfg = loadConfig(
      { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_CONFIG: "f" },
      () => `mcp:\n  servers:\n    - { name: o2, url: "${f.url()}", allowTools: [SearchSQL, DeleteMissing] }\n`,
    );
    const hub = await startMcp(cfg, log, {});
    cleanup.push(() => hub.close());
    expect(hub.tools().map((t) => t.name)).toEqual(["o2__SearchSQL"]);
  });
});

describe("McpGuard", () => {
  const g = guardFor();
  const sql = (q: Record<string, unknown>) => ({ name: "o2__SearchSQL", args: { request_body: { query: q } } });
  const range = { start_time: NOW_US - HOUR_US, end_time: NOW_US };

  it("leaves tools that are not MCP tools to the runner, and refuses unknown servers and unlisted tools", () => {
    expect(g.check({ name: "read_skill", args: {} })).toEqual({ ok: true });
    expect(g.check({ name: "k8s__pods_list", args: {} })).toEqual({ ok: false, reason: "k8s__pods_list is not a configured MCP tool" });
    expect(g.check({ name: "o2__DeleteStream", args: {} })).toEqual({ ok: false, reason: "o2__DeleteStream is not allowlisted" });
  });

  it("refuses every tools_call on a server without innerAllow", () => {
    const strict = guardFor([{ ...o2Policy, innerAllow: undefined }]);
    expect(strict.check({ name: "o2__tools_call", args: { tool: "SearchSQL", args: {} } })).toMatchObject({ ok: false, reason: expect.stringContaining("may only run nothing") });
  });

  it("allows only argAllow values, also for the inner tool of tools_call", () => {
    expect(g.check({ name: "o2__manage_rules", args: { operation: "list" } })).toEqual({ ok: true });
    expect(g.check({ name: "o2__manage_rules", args: { operation: "delete" } })).toEqual({ ok: false, reason: 'manage_rules operation must be one of list, get, not "delete"' });
    expect(g.check({ name: "o2__manage_rules", args: {} })).toMatchObject({ ok: false });
    const outer = guardFor([{ ...o2Policy, argAllow: { tools_call: { detail: ["summary"] } } }]);
    expect(outer.check({ name: "o2__tools_call", args: { tool: "StreamList", args: {}, detail: "full" } })).toMatchObject({ ok: false, reason: expect.stringContaining("tools_call detail") });
    const inner = guardFor([{ ...o2Policy, innerAllow: ["manage_rules"] }]);
    expect(inner.check({ name: "o2__tools_call", args: { tool: "manage_rules", args: { operation: "create" } } })).toMatchObject({ ok: false });
  });

  it("has a call made again only for the tools listed as repeatable", () => {
    const guard = guardFor([
      { ...o2Policy, repeatable: ["SearchSQL", "GetAlert"] },
      { ...o2Policy, name: "other" },
    ]);
    const may = (name: string, args: unknown = {}) => guard.mayRepeat(name, args);
    expect([may("o2__SearchSQL"), may("o2__tools_call", { tool: "GetAlert" }), may("o2__tools_call", { tool: "SearchSQL" })]).toEqual([true, true, true]);
    expect([
      may("o2__StreamList"),
      may("o2__tools_call", { tool: "CreateAlert" }),
      may("o2__tools_call"),
      may("o2__tools_call", "x"),
      may("other__SearchSQL"),
      may("none__SearchSQL"),
      may("read_skill"),
    ]).toEqual(Array(7).fill(false));
  });

  it("allows only argPatternAllow path patterns, for the outer tool and the inner tool of tools_call", () => {
    const p = guardFor([
      {
        ...o2Policy,
        argPatternAllow: { SearchSQL: { path: ["/users/{userId}/files/", "/reports/summary"] } },
      },
    ]);
    const inner = (args: Record<string, unknown>) =>
      p.check({ name: "o2__tools_call", args: { tool: "SearchSQL", args: { request_body: { query: { sql: "SELECT 1 LIMIT 1", start_time: NOW_US - HOUR_US, end_time: NOW_US } }, path: args.path } } });
    expect(inner({ path: "/users/U123/files/a/report.txt" })).toEqual({ ok: true });
    expect(inner({ path: "/reports/summary" })).toEqual({ ok: true });
    expect(inner({ path: "/reports/summary/" })).toEqual({ ok: false, reason: 'SearchSQL path must match one of /users/{userId}/files/, /reports/summary, not "/reports/summary/"' });
    for (const bad of ["/users/U123/files/../secret", "/users/U123/files/%2e%2e/secret", "/users//files/a", "/reports/summary?x=1", "/users/U123/other", "/users/U123/files/a b", 42, undefined]) {
      expect(inner({ path: bad }), JSON.stringify(bad)).toMatchObject({ ok: false, reason: expect.stringContaining("SearchSQL path must match one of") });
    }
    // The outer parameter of tools_call is checked before its inner tool runs.
    const outer = guardFor([{ ...o2Policy, argPatternAllow: { tools_call: { detail: ["/reports/"] } } }]);
    expect(outer.check({ name: "o2__tools_call", args: { tool: "StreamList", args: {}, detail: "/reports/x" } })).toEqual({ ok: true });
    expect(outer.check({ name: "o2__tools_call", args: { tool: "StreamList", args: {}, detail: "/other/x" } })).toEqual({
      ok: false,
      reason: 'tools_call detail must match one of /reports/, not "/other/x"',
    });
  });

  it("caps the argument size", () => {
    expect(g.check({ name: "o2__tools_call", args: { tool: "SearchSQL", args: '{"request_body":{}}' } })).toEqual({ ok: false, reason: "tools_call args must be an object" });
    expect(g.prepare("o2__tools_call", { tool: "SearchSQL", args: "{}" })).toEqual({ tool: "SearchSQL", args: "{}" });
    expect(g.check({ name: "o2__tool_search", args: { query: "x".repeat(3000) } })).toMatchObject({ ok: false, reason: expect.stringContaining("at most 2000") });
  });

  it("checks SQL time ranges in microseconds and the LIMIT", () => {
    expect(g.check(sql({ sql: "SELECT 1 LIMIT 10", ...range }))).toEqual({ ok: true });
    expect(g.check(sql({ sql: "SELECT 1 LIMIT 10" }))).toMatchObject({ ok: false, reason: expect.stringContaining("microseconds") });
    expect(g.check(sql({ sql: "SELECT 1 LIMIT 10", start_time: NOW - 3600_000, end_time: NOW }))).toMatchObject({ ok: false, reason: expect.stringContaining("16 digits") });
    expect(g.check(sql({ sql: "SELECT 1 LIMIT 10", start_time: NOW_US, end_time: NOW_US - 1 }))).toEqual({
      ok: false,
      reason: `end_time must be after start_time; the current time is ${NOW_US} microseconds (2026-11-07T12:00:00.000Z)`,
    });
    expect(g.check(sql({ sql: "SELECT 1", ...range }))).toEqual({ ok: false, reason: "the SQL needs a LIMIT at the end" });
    expect(g.check(sql({ sql: "SELECT 1 LIMIT 5000", ...range }))).toMatchObject({ ok: false, reason: expect.stringContaining("LIMIT 5000 is above 1000") });
    expect(g.check({ name: "o2__SearchSQL", args: {} })).toEqual({ ok: false, reason: "SearchSQL needs request_body.query.sql" });
  });

  it("refuses SQL that this lexer and O2's parser could read differently, and strips comments in prepare", () => {
    const q = (s: string) => sql({ sql: s, ...range });
    expect(g.check(q("SELECT * FROM t LIMIT 10 -- x"))).toMatchObject({ ok: false, reason: expect.stringContaining("remove the SQL comments") });
    expect(g.check(q("SELECT `a'` FROM t LIMIT 100000 -- ' LIMIT 10"))).toMatchObject({ ok: false });
    expect(g.check(q("SELECT 'x\\' LIMIT 5 --', * FROM t LIMIT 100000"))).toMatchObject({ ok: false });
    expect(g.check(q("SELECT * FROM t WHERE log LIKE '%--x%' LIMIT 10"))).toEqual({ ok: true });
    // Nested comments: what runs has none left, so O2 sees the same two LIMITs this lexer does and rejects the SQL.
    const nested = g.prepare("o2__SearchSQL", { request_body: { query: { sql: "SELECT * FROM t LIMIT 100000 /* /* */ LIMIT 10 -- */", ...range } } });
    const sent = (nested as { request_body: { query: { sql: string } } }).request_body.query.sql;
    expect(sent).not.toMatch(/--|\/\*|\*\//);
    expect(sent).toMatch(/LIMIT 100000\s+LIMIT 10$/);
  });

  it("prepares SQL: fills the missing end of the range, strips a trailing comment, caps size", () => {
    const out = g.prepare("o2__SearchSQL", { request_body: { query: { sql: "SELECT 1 -- note;", start_time: NOW_US - 2 * HOUR_US, size: 5000 } } });
    expect(out).toEqual({ request_body: { query: { sql: "SELECT 1\nLIMIT 100", start_time: NOW_US - 2 * HOUR_US, end_time: NOW_US, size: 100 } } });
    expect(g.check({ name: "o2__SearchSQL", args: out })).toEqual({ ok: true });
    // A range that is too long is not shortened silently: the check refuses it.
    const long = g.prepare("o2__SearchSQL", { query: { sql: "SELECT 1 LIMIT 5", start_time: NOW_US - 30 * HOUR_US } });
    expect(g.check({ name: "o2__SearchSQL", args: long })).toMatchObject({ ok: false });
  });

  it("prepares and checks PromQL range queries", () => {
    const out = g.prepare("o2__PrometheusRangeQuery", { query: "up" }) as Record<string, unknown>;
    expect(out).toEqual({ query: "up", start: "2026-11-07T11:00:00.000Z", end: "2026-11-07T12:00:00.000Z", step: "60s" });
    expect(g.check({ name: "o2__PrometheusRangeQuery", args: out })).toEqual({ ok: true });
    const call = (a: Record<string, unknown>) => g.check({ name: "o2__PrometheusRangeQuery", args: { query: "up", ...a } });
    expect(call({ start: "2026-11-05T00:00:00Z", end: "2026-11-07T00:00:00Z", step: "5m" })).toMatchObject({ ok: false, reason: expect.stringContaining("48h") });
    expect(call({ start: "2026-11-06T12:00:00Z", end: "2026-11-07T12:00:00Z", step: "15s" })).toEqual({
      ok: false,
      reason: "step 15s gives 5761 points per series; at most 1000: use a step of at least 87s",
    });
    expect(call({ start: String(NOW / 1000 - 600), end: NOW / 1000, step: 30 })).toEqual({ ok: true });
    expect(call({ start: "yesterday", end: "now", step: "1m" })).toMatchObject({ ok: false, reason: expect.stringContaining("RFC 3339") });
    expect(call({ start: "2026-11-07T11:00:00Z", end: "2026-11-07T12:00:00Z", step: "1 minute" })).toMatchObject({ ok: false, reason: expect.stringContaining("duration") });
  });

  it("parses a SearchSQL request_body sent as a string, adding the one missing brace", () => {
    const body = JSON.stringify({ query: { sql: "SELECT 1", ...range } });
    for (const request_body of [body, body.slice(0, -1)]) {
      const args = { request_body };
      const out = g.prepare("o2__SearchSQL", args);
      expect(out).toEqual({ request_body: { query: { sql: "SELECT 1\nLIMIT 100", ...range, size: 100 } } });
      expect(g.check({ name: "o2__SearchSQL", args: out })).toEqual({ ok: true });
      expect(args).toEqual({ request_body });
      expect(wasRepaired(args)).toBe(true);
    }
    const viaCall = { tool: "SearchSQL", args: { request_body: body.slice(0, -1) } };
    expect(g.prepare("o2__tools_call", viaCall)).toMatchObject({ args: { request_body: { query: { size: 100 } } } });
    expect(wasRepaired(viaCall)).toBe(true);
  });

  it("leaves a request_body string it cannot repair", () => {
    for (const request_body of ['{"query":{"sql":"SELECT 1"', "nonsense", '{"query":"SELECT 1"}', "[1]"]) {
      const args = { request_body };
      expect(g.prepare("o2__SearchSQL", args)).toEqual(args);
      expect(wasRepaired(args)).toBe(false);
      expect(g.check({ name: "o2__SearchSQL", args })).toEqual({ ok: false, reason: "SearchSQL needs request_body.query.sql" });
    }
  });

  it("allows an instant PromQL query (start == end) and refuses end before start with the current time", () => {
    const at = "2026-11-07T11:00:00Z";
    const out = g.prepare("o2__PrometheusRangeQuery", { query: "up", start: at, end: at });
    expect(out).toMatchObject({ step: "1s" });
    expect(g.check({ name: "o2__PrometheusRangeQuery", args: out })).toEqual({ ok: true });
    expect(g.check({ name: "o2__PrometheusRangeQuery", args: { query: "up", start: at, end: "2026-11-07T10:59:59Z", step: "1m" } })).toEqual({
      ok: false,
      reason: "end must not be before start; the current time is 2026-11-07T12:00:00.000Z",
    });
  });

  it("says how old an empty SearchSQL window is, only when it ended more than 30 days ago", () => {
    const empty = JSON.stringify({ total: 0, hits: [] });
    const at = (daysAgo: number) => ({ request_body: { query: { sql: "SELECT 1 LIMIT 1", end_time: NOW_US - daysAgo * 24 * HOUR_US } } });
    const note = `\n\n[No rows. This query's window ended 365 days ago; the current time is ${NOW_US} microseconds since the epoch.]`;
    expect(g.result("o2__SearchSQL", at(365), empty, false).text).toBe(empty + note);
    expect(g.result("o2__tools_call", { tool: "SearchSQL", args: at(365) }, empty, false).text).toBe(empty + note);
    expect(g.result("o2__SearchSQL", at(29), empty, false).text).toBe(empty);
    expect(resultSummary(g.result("o2__SearchSQL", at(365), empty, false).text)).toEqual({ count: 0 });
    // O2's CSV shape: rows are in `data`, `hits` stays empty.
    const csv = (total: number, data: string) => JSON.stringify({ took: 81, hits: [], total, from: 0, size: 200, scan_size: 0, data, format: "csv", is_partial: false });
    for (const text of [csv(0, ""), csv(0, "n\n")]) {
      expect(g.result("o2__SearchSQL", at(365), text, false).text).toBe(text + note);
      expect(resultSummary(text + note)).toEqual({ count: 0, took: 81 });
    }
    for (const text of [JSON.stringify({ total: 1, hits: [{}] }), csv(2, "n\n1\n2\n"), "not json"]) {
      expect(g.result("o2__SearchSQL", at(365), text, false).text).toBe(text);
    }
    expect(g.result("o2__SearchSQL", at(365), empty, true).text).toBe(empty);
  });

  it("picks a default step that fits a small promMaxPoints", () => {
    const small = new McpGuard({ servers: [o2Policy], maxArgChars: 2000, outputChars: 1000, limits: { ...limits, promMaxPoints: 20 }, now: () => NOW });
    const out = small.prepare("o2__PrometheusRangeQuery", { query: "up" });
    expect(out).toMatchObject({ step: "190s" });
    expect(small.check({ name: "o2__PrometheusRangeQuery", args: out })).toEqual({ ok: true });
  });

  it("keeps a secret out of truncated output even when earlier redactions shorten the text", () => {
    const small = guardFor([o2Policy], 100);
    // Each 60-character key shrinks to [REDACTED]: the first 200 characters redact to far less than 200.
    const key = (i: number) => `AKIA${String(i).padStart(16, "0")}`;
    const text = Array.from({ length: 40 }, (_, i) => key(i)).join(" ") + " ghp_" + "a1B2".repeat(10) + " " + "x".repeat(400);
    const out = small.output(text);
    expect(out).not.toMatch(/AKIA|ghp_a1B2/);
    expect(out).toContain("[Output truncated: 100 of");
  });

  it("defaults a dashboard list to every folder and keeps the model's filters", () => {
    const g = guardFor();
    expect(g.prepare("o2__tools_call", { tool: "ListDashboards", args: { title: "L1" }, detail: "summary" })).toEqual({ tool: "ListDashboards", args: { title: "L1" }, detail: "full" });
    expect(g.prepare("o2__tools_call", { tool: "ListDashboards", args: { folder: "f7" } })).toEqual({ tool: "ListDashboards", args: { folder: "f7" }, detail: "full" });
    expect(g.prepare("o2__tools_call", { tool: "ListDashboards" })).toEqual({ tool: "ListDashboards", args: { title: "" }, detail: "full" });
    // Other tools keep their detail level.
    expect(g.prepare("o2__tools_call", { tool: "StreamList", args: {}, detail: "summary" })).toEqual({ tool: "StreamList", args: {}, detail: "summary" });
  });

  it("cuts a dashboard list down for the model and hands the whole list to code", () => {
    const g = guardFor([o2Policy], 300);
    const items = Array.from({ length: 20 }, (_, i) => ({ dashboard_id: `d${i}`, title: `Dash ${i}`, folder_id: "f1", v8: { panels: ["x".repeat(500)] } }));
    const r = g.result("o2__tools_call", { tool: "ListDashboards", args: {} }, JSON.stringify({ dashboards: items }), false);
    expect(r.data?.dashboards).toHaveLength(20);
    expect(r.data?.dashboards?.[19]).toEqual({ dashboard_id: "d19", title: "Dash 19", folder_id: "f1" });
    expect(r.text).not.toContain("xxx");
    expect(r.text).toContain("[Output truncated: 300 of");
    // Errors, other tools and text that is not a list pass through as before.
    expect(g.result("o2__tools_call", { tool: "ListDashboards" }, "Error 403: Unauthorized Access", true)).toEqual({ text: "Error 403: Unauthorized Access" });
    expect(g.result("o2__tools_call", { tool: "ListDashboards" }, "not json", false)).toEqual({ text: "not json" });
    expect(g.result("o2__SearchSQL", {}, JSON.stringify({ items: [{ dashboard_id: "d" }] }), false).data).toBeUndefined();
    // A dashboard without an id is dropped; one without a folder id is listed but has none.
    expect(listedDashboards(JSON.stringify({ items: [{ title: "no id" }, { dashboard_id: "d", title: "t" }] }))).toEqual([{ dashboard_id: "d", title: "t" }]);
  });

  it("lists alerts with their ids at the full detail level, cut down to what they watch and their state", () => {
    const g = guardFor();
    expect(g.prepare("o2__tools_call", { tool: "ListAlerts", args: { alert_name_substring: "disk" } })).toEqual({ tool: "ListAlerts", args: { alert_name_substring: "disk" }, detail: "full" });
    const full = {
      list: [
        {
          alert_id: "k1",
          name: "Disk Full",
          folder_id: "f3",
          folder_name: "Storage",
          stream_type: "metrics",
          enabled: true,
          is_real_time: false,
          last_triggered_at: 1794000000000000,
          condition: { sql: "SELECT secret_query" },
          trigger_condition: { period: 5 },
        },
        { name: "no id" },
      ],
    };
    const r = g.result("o2__tools_call", { tool: "ListAlerts" }, JSON.stringify(full), false);
    expect(r.data?.alerts).toEqual([
      { alert_id: "k1", name: "Disk Full", folder_id: "f3", folder_name: "Storage", stream_type: "metrics", enabled: true, is_real_time: false, last_triggered_at: 1794000000000000 },
    ]);
    expect(r.text).not.toContain("secret_query");
    expect(JSON.parse(r.text)).toEqual({ total: 1, items: r.data?.alerts });
  });

  it("allows 30 days by default and says so in days", () => {
    const cfg = loadConfig({ SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", LLM_MODEL: "m" });
    expect(cfg.agent.queryLimits.maxRangeSec).toBe(30 * 86_400);
    const g = new McpGuard({ servers: [o2Policy], maxArgChars: 2000, outputChars: 16_000, limits: cfg.agent.queryLimits, now: () => NOW });
    const sql = (days: number) => ({ request_body: { query: { sql: "SELECT 1 FROM t LIMIT 1", start_time: NOW_US - days * 24 * HOUR_US, end_time: NOW_US } } });
    expect(g.check({ name: "o2__SearchSQL", args: sql(30) })).toEqual({ ok: true });
    expect(g.check({ name: "o2__SearchSQL", args: sql(31) })).toEqual({ ok: false, reason: "the time range is 31d; one query covers at most 30d: narrow it or split it" });
  });

  it("parses LIMIT forms and durations", () => {
    expect(trailingLimit("SELECT * FROM t LIMIT 10")).toBe(10);
    expect(trailingLimit("select * from t limit 10 offset 20;")).toBe(10);
    expect(trailingLimit("SELECT * FROM t LIMIT 5, 30")).toBe(30);
    expect(trailingLimit("SELECT * FROM (SELECT * FROM t LIMIT 10) s")).toBeUndefined();
    expect(trailingLimit("SELECT 1 LIMIT 10 /* top */ -- end")).toBe(10);
    expect(trailingLimit("SELECT * FROM k8s WHERE log LIKE '%--namespace%' LIMIT 50")).toBe(50);
    expect(trailingLimit("SELECT * FROM t WHERE a = 'it''s /* x' LIMIT 7")).toBe(7);
    expect(trailingLimit("SELECT * FROM t WHERE a = 'LIMIT 5'")).toBeUndefined();
    // An apostrophe in a comment does not open a literal: the real LIMIT is seen, not one inside the comment.
    expect(trailingLimit("SELECT * FROM t LIMIT 100000 /* it's */ -- x' LIMIT 10")).toBe(100000);
    expect(trailingLimit("SELECT * FROM t -- user's stream\nWHERE a = 'x' LIMIT 5")).toBe(5);
    expect(duration("1m30s")).toBe(90);
    expect(duration("500ms")).toBe(0.5);
    expect(duration("0s")).toBeUndefined();
  });
});

const requesterKeypair = () => generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString();
const REQUESTER_KEY = requesterKeypair();
const REQUESTER_NOW = Date.parse("2026-12-16T12:00:00Z");
const requesterSignerFor = (o: Record<string, unknown> = {}): McpRequesterSigner => createMcpRequesterSigner({ issuer: "requester-bot", key: REQUESTER_KEY, now: () => REQUESTER_NOW, ...o });

/** Verifies each request's bearer JWT against the signer's JWKS; records what it saw. */
const requesterAuth = (signer: McpRequesterSigner, seen: { token: string; header: Record<string, unknown>; claims: Record<string, unknown>; ok: boolean }[]) => {
  return (authorization: string | undefined): number | undefined => {
    if (!authorization?.startsWith("Bearer ")) return 401;
    const token = authorization.slice("Bearer ".length);
    const [h, b, sig] = token.split(".");
    if (!h || !b || !sig) return 401;
    const header = JSON.parse(Buffer.from(h, "base64url").toString()) as Record<string, unknown>;
    const claims = JSON.parse(Buffer.from(b, "base64url").toString()) as Record<string, unknown>;
    const jwk = signer.jwks().keys.find((k) => k.kid === header.kid);
    let ok = false;
    if (jwk) {
      const pub = createPublicKey({ key: { kty: jwk.kty, crv: jwk.crv, x: jwk.x }, format: "jwk" } as JsonWebKeyInput);
      ok = cryptoVerify(null, Buffer.from(`${h}.${b}`), pub, Buffer.from(sig, "base64url"));
    }
    seen.push({ token, header, claims, ok });
    return ok ? undefined : 401;
  };
};

describe("MCP requester-authenticated servers", () => {
  it("never connects a requester server at startup; each run lists and calls it with a fresh signed JWT per request", async () => {
    const f = await fake();
    const signer = requesterSignerFor({ ttlSec: 20 });
    const seen: { token: string; header: Record<string, unknown>; claims: Record<string, unknown>; ok: boolean }[] = [];
    f.checkAuth = requesterAuth(signer, seen);
    const hub = hubFor([{ name: "tools", url: f.url(), auth: "requester", audience: "tools-aud", allowTools: ["tool_search"] }], { signer });
    await hub.start();
    expect(f.headers).toEqual([]);
    expect(hub.tools()).toEqual([]);
    expect(hub.unavailable()).toEqual([]);

    const access = { asRequester: { userId: "U123", email: "Alice@Example.com", runId: "r-9" } };
    const run = await hub.forRun(access);
    expect(run.tools.map((t) => t.name)).toEqual(["tools__tool_search"]);
    expect(hub.unavailable(access)).toEqual([]);
    const call = run.tools[0]!.execute("c1", hub.guard.prepare("tools__tool_search", { query: "a" }) as never, undefined, undefined as never);
    await expect(call).resolves.toMatchObject({ content: [{ text: "ok" }] });
    expect(f.calls).toEqual([{ tool: "tool_search", args: { query: "a" } }]);
    const jwk = signer.jwks().keys[0]!;
    expect(seen.length).toBeGreaterThanOrEqual(3);
    expect(seen.every((s) => s.ok)).toBe(true);
    expect(new Set(seen.map((s) => s.claims.jti)).size).toBe(seen.length);
    for (const s of seen) {
      expect(s.header).toEqual({ alg: "EdDSA", typ: "JWT", kid: jwk.kid });
      expect(s.claims).toEqual({
        iss: "requester-bot",
        aud: "tools-aud",
        sub: "slack:U123",
        email: "alice@example.com",
        iat: REQUESTER_NOW / 1000,
        nbf: REQUESTER_NOW / 1000 - 5,
        exp: REQUESTER_NOW / 1000 + 20,
        jti: expect.any(String),
        run: "r-9",
      });
    }
    await run.close();
    // Another run has its own identity and no run claim; startMcp's default audience is the server name.
    const other = await hub.forRun({ asRequester: { userId: "U456", email: "Bob@Example.com" } });
    expect(other.tools.map((t) => t.name)).toEqual(["tools__tool_search"]);
    await other.close();
    const last = seen[seen.length - 1]!;
    expect(last.claims).toMatchObject({ aud: "tools-aud", sub: "slack:U456", email: "bob@example.com" });
    expect(last.claims).not.toHaveProperty("run");
  });

  it("gives a run outside the route no requester tools, and names the server when the run's listing fails", async () => {
    const f = await fake();
    const signer = requesterSignerFor();
    const seen: { token: string; header: Record<string, unknown>; claims: Record<string, unknown>; ok: boolean }[] = [];
    f.checkAuth = requesterAuth(signer, seen);
    const hub = hubFor([{ name: "tools", url: f.url(), auth: "requester", allowTools: ["tool_search"] }], { signer });
    await hub.start();
    expect((await hub.forRun()).tools).toEqual([]);
    expect((await hub.forRun({ only: [] })).tools).toEqual([]);
    const hidden = { only: ["other"] };
    expect((await hub.forRun(hidden)).tools).toEqual([]);
    expect(hub.unavailable(hidden)).toEqual([]);
    expect(f.headers).toEqual([]);
    // A failed listing leaves the run without tools for that server, and reports it unavailable.
    const deny = f.checkAuth;
    f.checkAuth = () => 401;
    const access = { asRequester: { userId: "U1", email: "a@example.com" } };
    const failed = await hub.forRun(access);
    expect(failed.tools).toEqual([]);
    expect(hub.unavailable(access)).toEqual(["tools"]);
    await failed.close();
    f.checkAuth = deny;
    const ok = await hub.forRun(access);
    expect(ok.tools.map((t) => t.name)).toEqual(["tools__tool_search"]);
    expect(hub.unavailable(access)).toEqual([]);
    await ok.close();
    // Without a configured signer the server's tools are never offered, whatever the run's access says.
    const unsigned = hubFor([{ name: "tools", url: f.url(), auth: "requester", allowTools: ["tool_search"] }]);
    await unsigned.start();
    const before = f.headers.length;
    const noSigner = await unsigned.forRun(access);
    expect(noSigner.tools).toEqual([]);
    expect(unsigned.unavailable(access)).toEqual(["tools (needs the requester's identity)"]);
    expect(f.headers.length).toBe(before);
  });

  it("retries a 401 once on a fresh connection and JWT, and turns a second 401 or a 403 into the model's answer without echoing the token", async () => {
    const f = await fake();
    const signer = requesterSignerFor();
    const seen: { token: string; header: Record<string, unknown>; claims: Record<string, unknown>; ok: boolean }[] = [];
    f.checkAuth = requesterAuth(signer, seen);
    const hub = hubFor([{ name: "tools", url: f.url(), auth: "requester", allowTools: ["tool_search"] }], { signer, reconnectMinMs: 60_000 });
    await hub.start();
    const access = { asRequester: { userId: "U1", email: "a@example.com" } };
    const run = await hub.forRun(access);
    const tool = run.tools[0]!;
    const call = () => tool.execute("c1", hub.guard.prepare("tools__tool_search", { query: "a" }) as never, undefined, undefined as never);
    const count = seen.length;
    f.failNext = 1;
    f.failStatus = 401;
    await expect(call()).resolves.toMatchObject({ content: [{ text: "ok" }] });
    expect(f.calls).toEqual([{ tool: "tool_search", args: { query: "a" } }]);
    // The retry reconnected (initialize, initialized, tools/call): each request had its own JWT.
    expect(seen.length).toBeGreaterThanOrEqual(count + 3);
    expect(new Set(seen.map((s) => s.claims.jti)).size).toBe(seen.length);

    // A second 401 after the retry is the server's answer about the signer, not the connection.
    f.failNext = 10;
    f.failStatus = 401;
    f.failBody = "$AUTH";
    const err401 = await call().then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err401?.message).toMatch(/could not verify who you are for this question.*ask the question again/);
    expect(err401?.message).not.toMatch(/unauthorized|forbidden|Bearer|eyJ/);
    expect(hub.unavailable(access)).toEqual([]);

    // A 403 is not retried: the server refused the user's account.
    f.failNext = 1;
    f.failStatus = 403;
    f.failBody = "$AUTH";
    const err403 = await call().then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err403?.message).toMatch(/refused this call for the user's account.*cannot see it/);
    expect(err403?.message).not.toMatch(/unauthorized|forbidden|Bearer|eyJ/);
    expect(f.calls).toHaveLength(1);
    // The rejected failure body carried the bearer token; it never reaches the model or the log.
    await run.close();
  });

  it("startMcp builds the requester signer from config and MCP_REQUESTER_SIGNING_KEY", async () => {
    const f = await fake();
    const signer = requesterSignerFor({ issuer: "moose" });
    const seen: { token: string; header: Record<string, unknown>; claims: Record<string, unknown>; ok: boolean }[] = [];
    f.checkAuth = requesterAuth(signer, seen);
    const yaml = `skillPacks: { packs: [p] }
mcp:
  servers:
    - { name: tools, url: "${f.url()}", auth: requester, allowTools: [tool_search] }
  requester:
    emailDomains: [example.com]
routes:
  ask: { description: d, packs: [p], mcp: [tools], ephemeral: true }
`;
    const cfg = loadConfig({ SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_CONFIG: "f", MCP_REQUESTER_SIGNING_KEY: REQUESTER_KEY }, () => yaml);
    expect(cfg.mcp.requester).toEqual({ tokenTtlSec: 30, emailDomains: ["example.com"] });
    expect(cfg.secrets.requesterSigning).toEqual({ key: REQUESTER_KEY });
    const hub = await startMcp(cfg, log, { MCP_REQUESTER_SIGNING_KEY: REQUESTER_KEY });
    cleanup.push(() => hub.close());
    const access = { asRequester: { userId: "U1", email: "a@example.com" } };
    const run = await hub.forRun(access);
    expect(run.tools.map((t) => t.name)).toEqual(["tools__tool_search"]);
    await run.close();
    expect(seen[0]?.ok).toBe(true);
    expect(seen[0]?.claims).toMatchObject({ iss: "moose", aud: "tools", sub: "slack:U1" });
  });
});

describe("mcp config", () => {
  const load = (yaml: string) => loadConfig({ SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_CONFIG: "f" }, () => yaml);

  it("has no servers by default and the design's limits", () => {
    const cfg = load("");
    expect(cfg.mcp.servers).toEqual([]);
    expect(cfg.agent.toolOutputChars).toBe(16_000);
    expect(cfg.agent.queryLimits).toEqual({ ...limits, maxRangeSec: 30 * 86_400 });
  });

  it("refuses duplicate names, names with underscores and servers without an allowlist", () => {
    expect(() => load("mcp:\n  servers:\n    - { name: o2, url: http://a.example.com/mcp, allowTools: [x] }\n    - { name: o2, url: http://b.example.com/mcp, allowTools: [x] }\n")).toThrow(
      /duplicate MCP server/,
    );
    expect(() => load("mcp:\n  servers:\n    - { name: o2_prod, url: http://a.example.com/mcp, allowTools: [x] }\n")).toThrow(/lowercase/);
    expect(() => load("mcp:\n  servers:\n    - { name: o2, url: http://a.example.com/mcp, allowTools: [] }\n")).toThrow();
  });

  const requesterServer = { name: "tools", url: "https://tools.example.com/mcp", auth: "requester", allowTools: ["search"] };
  const requesterDomains = { emailDomains: ["example.com"] };
  const requesterBase = (over: Record<string, unknown> = {}) => ({
    skillPacks: { packs: ["p"] },
    mcp: { servers: [requesterServer], requester: requesterDomains },
    routes: { ask: { description: "ask tools", packs: ["p"], mcp: ["tools"], ephemeral: true } },
    ...over,
  });
  const withKey = (yaml: Record<string, unknown>, extra: Record<string, string> = {}) =>
    loadConfig({ SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_CONFIG: "f", MCP_REQUESTER_SIGNING_KEY: REQUESTER_KEY, ...extra }, () => stringify(yaml));

  it("defaults auth to service, audience unset, arg pattern allow empty and requester TTL 30", () => {
    const cfg = load("mcp:\n  servers:\n    - { name: o2, url: http://a.example.com/mcp, allowTools: [x] }\n");
    expect(cfg.mcp.servers[0]).toMatchObject({ auth: "service", argPatternAllow: {} });
    expect(cfg.mcp.servers[0]).not.toHaveProperty("audience");
    expect(cfg.mcp.requester).toEqual({ tokenTtlSec: 30, emailDomains: [] });
    expect(cfg.secrets.requesterSigning).toBeUndefined();
    const req = withKey(requesterBase({ mcp: { servers: [{ ...requesterServer, audience: "t" }], requester: { tokenTtlSec: 60, ...requesterDomains } } }));
    expect(req.mcp.servers[0]).toMatchObject({ auth: "requester", audience: "t" });
    expect(req.mcp.requester).toEqual({ tokenTtlSec: 60, emailDomains: ["example.com"] });
    expect(req.secrets.requesterSigning).toEqual({ key: REQUESTER_KEY });
    expect(withKey(requesterBase({ mcp: { servers: [requesterServer], requester: { tokenTtlSec: 5, ...requesterDomains } } })).mcp.requester.tokenTtlSec).toBe(5);
    expect(() => withKey(requesterBase({ mcp: { servers: [requesterServer], requester: { tokenTtlSec: 4, ...requesterDomains } } }))).toThrow();
    expect(() => withKey(requesterBase({ mcp: { servers: [requesterServer], requester: { tokenTtlSec: 61, ...requesterDomains } } }))).toThrow();
  });

  it("refuses a requester server with headersFromEnv, and missing or invalid signing keys", () => {
    const headerServer = requesterBase({
      mcp: { servers: [{ ...requesterServer, headersFromEnv: { Authorization: "TOKEN" } }], requester: requesterDomains },
    });
    expect(() => withKey(headerServer)).toThrow(/cannot also set headersFromEnv/);
    // No requester server: the env var is not needed.
    expect(load("mcp:\n  servers: []\n").secrets.requesterSigning).toBeUndefined();
    expect(() => loadConfig({ SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_CONFIG: "f" }, () => stringify(requesterBase()))).toThrow(/missing required env var MCP_REQUESTER_SIGNING_KEY/);
    expect(() => withKey(requesterBase(), { MCP_REQUESTER_SIGNING_KEY: "not a pem" })).toThrow(/MCP_REQUESTER_SIGNING_KEY is not a valid PKCS#8 PEM private key/);
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    expect(() => withKey(requesterBase(), { MCP_REQUESTER_SIGNING_KEY: rsa })).toThrow(/MCP_REQUESTER_SIGNING_KEY is not an Ed25519 key \(make one with: openssl genpkey -algorithm ed25519\)/);
    expect(() => withKey(requesterBase(), { MCP_REQUESTER_NEXT_SIGNING_KEY: "bad" })).toThrow(/MCP_REQUESTER_NEXT_SIGNING_KEY is not a valid PKCS#8 PEM private key/);
    const next = requesterKeypair();
    expect(withKey(requesterBase(), { MCP_REQUESTER_NEXT_SIGNING_KEY: next }).secrets.requesterSigning).toEqual({ key: REQUESTER_KEY, nextKey: next });
  });

  it("takes as repeatable only tools it allows, and the inner ones of tools_call by their own names", () => {
    const server = (...repeatable: string[]) => ({
      mcp: { servers: [{ name: "o2", url: "https://o2.example.com/mcp", allowTools: ["SearchSQL", "tools_call"], innerAllow: ["GetAlert"], repeatable }] },
    });
    expect(withKey(server("SearchSQL", "GetAlert")).mcp.servers[0]!.repeatable).toEqual(["SearchSQL", "GetAlert"]);
    expect(() => withKey(server("DeleteAlert"))).toThrow("DeleteAlert is in neither allowTools nor innerAllow");
    expect(() => withKey(server("tools_call"))).toThrow("list the tools that tools_call may run again");
  });

  it("validates argPatternAllow path patterns", () => {
    const server = (patterns: string[]) => ({
      skillPacks: { packs: ["p"] },
      mcp: {
        servers: [{ name: "files", url: "https://files.example.com/mcp", allowTools: ["read"], argPatternAllow: { read: { path: patterns } } }],
      },
    });
    expect(withKey(server(["/files/", "/users/{userId}/files"])).mcp.servers[0]!.argPatternAllow).toEqual({ read: { path: ["/files/", "/users/{userId}/files"] } });
    expect(() => loadConfig({ SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_CONFIG: "f" }, () => stringify(server(["files/x"])))).toThrow(/pattern .*files\/x/);
    expect(() => loadConfig({ SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_CONFIG: "f" }, () => stringify(server(["/a/../b"])))).toThrow(/pattern .*a\/\.\.\/b/);
    expect(() => loadConfig({ SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_CONFIG: "f" }, () => stringify(server(["/a?b"])))).toThrow(/must not contain/);
    expect(() => loadConfig({ SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_CONFIG: "f" }, () => stringify(server([])))).toThrow();
  });

  it("allows a requester server only in an agent route, never in a routine, triage or an O2 gateway org", () => {
    const servers = [requesterServer];
    // No route lists it.
    expect(() => withKey(requesterBase({ routes: {} }))).toThrow(/needs an agent route that lists/);
    // A built-in route cannot list MCP servers at all.
    expect(() => withKey(requesterBase({ routes: { triage: { triggers: [], mcp: ["tools"] } } }))).toThrow(/a built-in route takes only triggers/);
    expect(() => withKey(requesterBase({ o2Gateway: { orgs: { default: "tools" } } }))).toThrow(/the O2 entry has no Slack requester to sign for/);
    const routine = {
      skillPacks: { packs: ["p"] },
      mcp: { servers, requester: requesterDomains },
      routines: {
        r1: {
          kind: "agent",
          trigger: { schedule: "0 10 * * 1", timeZone: "UTC" },
          owner: { slack: "C1" },
          packs: ["p"],
          mcp: ["tools"],
          instructions: "x",
          delivery: { slack: [{ channel: "C1", lang: "en" }] },
        },
      },
    };
    expect(() => withKey(routine)).toThrow(/a routine has no Slack requester to sign for/);
    const triage = {
      skillPacks: { packs: ["p"] },
      mcp: { servers, requester: requesterDomains },
      triage: { platforms: [{ baseUrl: "https://obs.example.com", orgs: { default: "tools" } }] },
    };
    expect(() => withKey(triage)).toThrow(/triage has no Slack requester to sign for/);
  });

  it("allows email domains on requester config, compared case-insensitively, and requires them with a requester server", () => {
    expect(load("").mcp.requester.emailDomains).toEqual([]);
    const cfg = withKey(requesterBase({ mcp: { ...requesterBase().mcp, requester: { emailDomains: ["Example.com"] } } }));
    expect(cfg.mcp.requester.emailDomains).toEqual(["Example.com"]);
    expect(() => withKey(requesterBase({ mcp: { ...requesterBase().mcp, requester: { emailDomains: [""] } } }))).toThrow();
    // A requester server needs at least one allowed domain: an empty list fails at startup, not open.
    expect(() => withKey(requesterBase({ mcp: { servers: [requesterServer], requester: { emailDomains: [] } } }))).toThrow(/must list at least one email domain/);
    expect(() => withKey(requesterBase({ mcp: { servers: [requesterServer] } }))).toThrow(/must list at least one email domain/);
    // Without a requester server, an empty list is fine.
    expect(withKey({ skillPacks: { packs: ["p"] }, mcp: { servers: [{ name: "o2", url: "https://o2.example.com/mcp", allowTools: ["x"] }] } }).mcp.requester.emailDomains).toEqual([]);
  });

  it("refuses waits on a route that answers the asker alone, and on a route without an inbox and a resumed session log", () => {
    const servers = [{ name: "o2", url: "https://o2.example.com/mcp", allowTools: ["x"] }];
    const withLog = { database: { urlFromEnv: "DATABASE_URL" }, inbox: { slack: true }, sessionLog: { enabled: true, runs: "resume" } };
    const env = { DATABASE_URL: "postgres://x", SESSION_LOG_KEY: "k".repeat(32) };
    const route = (over: Record<string, unknown>) => ({ routes: { ask: { description: "ask", packs: ["p"], ...over } } });
    // A requester route answers the asker alone, whether ephemeral or DM-only.
    const requester = withLog;
    expect(() => withKey(requesterBase({ ...requester, routes: { ask: { description: "ask tools", packs: ["p"], mcp: ["tools"], ephemeral: true, waits: true } } }), env)).toThrow(
      /not for a route that answers the asker alone/,
    );
    expect(() => withKey(requesterBase({ ...requester, routes: { ask: { description: "ask tools", packs: ["p"], mcp: ["tools"], allowedDmUsers: ["U1"], waits: true } } }), env)).toThrow(
      /not for a route that answers the asker alone/,
    );
    // An ephemeral route without a requester server is refused too.
    expect(() => withKey({ skillPacks: { packs: ["p"] }, ...withLog, ...route({ ephemeral: true, waits: true }) }, env)).toThrow(/not for a route that answers the asker alone/);
    // Valid: a service route that answers everyone.
    const ok = withKey({ skillPacks: { packs: ["p"] }, mcp: { servers }, ...withLog, ...route({ mcp: ["o2"], waits: true }) }, env);
    expect(ok.routes.ask!.waits).toBe(true);
    // Without the inbox or the resumed session log, it needs both.
    expect(() => withKey({ skillPacks: { packs: ["p"] }, mcp: { servers }, ...route({ mcp: ["o2"], waits: true }) }, env)).toThrow(/needs inbox\.slack and sessionLog\.runs: resume/);
    expect(() => withKey({ skillPacks: { packs: ["p"] }, mcp: { servers }, database: withLog.database, sessionLog: withLog.sessionLog, ...route({ mcp: ["o2"], waits: true }) }, env)).toThrow(
      /needs inbox\.slack and sessionLog\.runs: resume/,
    );
    expect(() => withKey({ skillPacks: { packs: ["p"] }, mcp: { servers }, database: withLog.database, inbox: withLog.inbox, ...route({ mcp: ["o2"], waits: true }) }, env)).toThrow(
      /needs inbox\.slack and sessionLog\.runs: resume/,
    );
  });

  it("requires ephemeral replies on a channel route with a requester server, unless it is DM-only", () => {
    const servers = [requesterServer];
    const route = (over: Record<string, unknown>) => requesterBase({ routes: { ask: { description: "ask tools", packs: ["p"], mcp: ["tools"], ...over } } });
    expect(() => withKey(route({}))).toThrow(/must set ephemeral: true/);
    expect(withKey(route({ ephemeral: true })).routes.ask!.ephemeral).toBe(true);
    // DM-only: only listed users in a DM can reach it, so a normal reply is already private to the asker.
    expect(withKey(route({ allowedDmUsers: ["U1"] })).routes.ask!.ephemeral).toBe(false);
    // A listed channel as well as DM users: not DM-only.
    expect(() => withKey(route({ allowedDmUsers: ["U1"], allowedChannels: ["C1"] }))).toThrow(/must set ephemeral: true/);
    // A built-in route cannot take ephemeral.
    expect(() => load("routes:\n  kb-collect:\n    ephemeral: true\n")).toThrow(/a built-in route takes only triggers/);
    // Without a requester server, ephemeral is optional and defaults off.
    const service = loadConfig({ SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_CONFIG: "f" }, () =>
      stringify({
        skillPacks: { packs: ["p"] },
        mcp: { servers: [{ name: "o2", url: "https://o2.example.com/mcp", allowTools: ["x"] }] },
        routes: { ask: { description: "d", packs: ["p"], mcp: ["o2"] } },
      }),
    );
    expect(service.routes.ask!.ephemeral).toBe(false);
    expect(service.mcp.requester.emailDomains).toEqual([]);
    expect(servers).toHaveLength(1);
    // A built-in route cannot take linkHosts either.
    expect(() => load("routes:\n  kb-collect:\n    linkHosts: [tools.example.com]\n")).toThrow(/a built-in route takes only triggers/);
  });

  it("neutralizes links in requester-route answers except for linkHosts", () => {
    expect(neutralizeLinks("see https://tools.example.com/a", [])).toBe("see [link removed]");
    expect(neutralizeLinks("see https://tools.example.com/a", ["tools.example.com"])).toBe("see https://tools.example.com/a");
    expect(neutralizeLinks("see HTTPS://TOOLS.EXAMPLE.COM.:443/a.", ["tools.example.com"])).toBe("see HTTPS://TOOLS.EXAMPLE.COM.:443/a.");
    expect(neutralizeLinks("see https://evil.example.com/a", ["tools.example.com"])).toBe("see [link removed]");
    expect(neutralizeLinks("<https://evil.example.com/x|click>", ["tools.example.com"])).toBe("<[link removed]|click>");
    expect(neutralizeLinks("<https://tools.example.com/x|doc>", ["tools.example.com"])).toBe("<https://tools.example.com/x|doc>");
    expect(neutralizeLinks("<@U1> and <#C1|ops>", [])).toBe("<@U1> and <#C1|ops>");
    expect(neutralizeLinks("http://evil.example.com/?q=secret", ["https://tools.example.com/mcp"])).toBe("[link removed]");
    // URLs inside <...> or prose are still scanned; only the URL goes, trailing punctuation stays.
    const ok = ["tools.example.com"];
    expect(neutralizeLinks("<https://tools.example.com|see https://evil.test/?d=SECRET>", ok)).toBe("<https://tools.example.com|see [link removed]>");
    expect(neutralizeLinks("<x https://evil.test/?d=SECRET>", ok)).toBe("<x [link removed]>");
    expect(neutralizeLinks("a < b https://evil.test/?d=SECRET > c", ok)).toBe("a < b [link removed] > c");
    expect(neutralizeLinks("[click](https://evil.test/x)", ok)).toBe("[click]([link removed])");
    expect(neutralizeLinks("see https://evil.test/a.", ok)).toBe("see [link removed].");
  });

  it("neutralizes scheme-less links Slack would autolink, keeping only linkHosts", () => {
    const ok = ["tools.example.com"];
    expect(neutralizeLinks("see evil.example.com/?d=x", ok)).toBe("see [link removed]");
    expect(neutralizeLinks("see www.evil.example.com/x", ok)).toBe("see [link removed]");
    expect(neutralizeLinks("see www.evil.example.com", ok)).toBe("see [link removed]");
    expect(neutralizeLinks("see evil.example.com", ok)).toBe("see [link removed]");
    expect(neutralizeLinks("see evil.example.com:8443/p", ok)).toBe("see [link removed]");
    expect(neutralizeLinks("see evil.zip/?d=x", ok)).toBe("see [link removed]");
    expect(neutralizeLinks("see evil.example/?d=x", ok)).toBe("see [link removed]");
    expect(neutralizeLinks("see evil.example.com.", ok)).toBe("see [link removed].");
    expect(neutralizeLinks("<evil.example.com/?d=x|click>", ok)).toBe("<[link removed]|click>");
    // Allowed hosts stay, matched as for scheme URLs (case-insensitive, port ignored, trailing dot allowed).
    expect(neutralizeLinks("see tools.example.com/p", ok)).toBe("see tools.example.com/p");
    expect(neutralizeLinks("see TOOLS.EXAMPLE.COM:443/x", ok)).toBe("see TOOLS.EXAMPLE.COM:443/x");
    expect(neutralizeLinks("see www.tools.example.com/x", ok)).toBe("see [link removed]");
    // An allowed http(s) URL is consumed as one match, so a hostname in its path is not touched.
    expect(neutralizeLinks("https://tools.example.com/p/evil.example.com then evil.example.com/y", ok)).toBe("https://tools.example.com/p/evil.example.com then [link removed]");
    // Ordinary text, file names, versions, abbreviations and email addresses are left alone.
    const plain = "config.yaml src/router/agent.ts index.ts v1.2.3 node.js foo.bar() e.g. i.e. user@evil.example.com";
    expect(neutralizeLinks(plain, ok)).toBe(plain);
    // File references with `:line`/`#L`/`?` stay: Slack does not autolink common file extensions.
    const files = "config.yaml:12 values.yaml#L5 deploy/helm/values.yaml run.sh?";
    expect(neutralizeLinks(files, ok)).toBe(files);
  });

  it("refuses query defaults above their limits", () => {
    expect(() => load("agent:\n  queryLimits: { promMaxPoints: 1 }\n")).toThrow();
    expect(() => load("agent:\n  queryLimits: { sqlMaxLimit: 50 }\n")).toThrow(/sqlDefaultLimit.*must not exceed sqlMaxLimit|must not exceed sqlMaxLimit/s);
    expect(() => load("agent:\n  queryLimits: { maxRangeSec: 600 }\n")).toThrow(/must not exceed maxRangeSec/);
  });
});
