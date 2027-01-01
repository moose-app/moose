import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { loadConfig } from "../src/config/index.js";
import { McpGuard } from "../src/guardrails/tools.js";
import { createLlmModels } from "../src/llm/models.js";
import { McpHub } from "../src/mcp/index.js";
import { createRunManager } from "../src/runs/index.js";
import type { RunInput, RunObserver } from "../src/runs/types.js";
import { EXEC_TOOL, LocalSandbox, MAX_RUN_FILES_BYTES, RunFiles, SkillExecutor } from "../src/sandbox/index.js";
import { SkillPackIndex, type SkillPack } from "../src/skillpacks/index.js";
import { callTool, say, scripted, transcriptText, type Reply } from "./fake-stream.js";

// A `redact` that overflows the stack, which no known input does: stood in for here.
vi.mock("../src/integrations/redact.js", async (original) => {
  const real = await original<typeof import("../src/integrations/redact.js")>();
  const redact: typeof real.redact = (text, o) => {
    if (text === "UNSCANNABLE") throw new RangeError("Maximum call stack size exceeded");
    return real.redact(text, o);
  };
  const redactJson: typeof real.redactJson = (v, name) => {
    if (JSON.stringify(v).includes("UNSCANNABLE")) throw new RangeError("Maximum call stack size exceeded");
    return real.redactJson(v, name);
  };
  return { ...real, redact, redactJson };
});

const MB = 1024 * 1024;
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

const log = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never;

/** An MCP server whose SearchSQL answers with `answer.text` and records the arguments it got. */
async function fakeMcp() {
  const state = { text: "ok", isError: false, calls: [] as Record<string, unknown>[] };
  const http = createServer(async (req, res) => {
    const server = new McpServer({ name: "fake", version: "1" });
    server.registerTool("SearchSQL", { inputSchema: { request_body: z.any() } }, async (args) => {
      state.calls.push(args);
      return { isError: state.isError, content: [{ type: "text" as const, text: state.text }] };
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => void server.close());
    await server.connect(transport);
    await transport.handleRequest(req, res);
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  cleanup.push(() => {
    http.closeAllConnections();
    http.close();
  });
  return { state, url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp` };
}

const config = (yaml: object) =>
  loadConfig({ SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", LLM_MODEL: "m", MOOSE_CONFIG: "moose.yaml" }, () => JSON.stringify(yaml));

/** A fake executor on a unix socket that records the files of every command. */
async function fakeExecutor() {
  const dir = mkdtempSync(path.join(tmpdir(), "nt-files-"));
  const socketPath = path.join(dir, "exec.sock");
  const files: (Record<string, string> | undefined)[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString()) as { id: string; files?: Record<string, string> };
      files.push(body.files);
      const result = { id: body.id, exitCode: 0, signal: null, timedOut: false, durationMs: 1, stdout: "done", stderr: "", truncated: { stdout: false, stderr: false }, egress: [] };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
    });
  });
  await new Promise<void>((r) => server.listen(socketPath, r));
  cleanup.push(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { socketPath, files };
}

const pack: SkillPack = { name: "checker", description: "", body: "b", refs: new Map(), sandbox: { net: [], tools: ["check"], credentials: [] } };

const writeTool = {
  name: "propose_write",
  label: "w",
  description: "w",
  parameters: { type: "object", properties: {} },
  execute: async () => ({ content: [{ type: "text", text: "ok" }], details: undefined }),
} as unknown as AgentTool<any>;

async function setup(sandbox: Record<string, unknown> = { backend: "local", dataFiles: true }) {
  const mcp = await fakeMcp();
  const exec = await fakeExecutor();
  const dir = mkdtempSync(path.join(tmpdir(), "nt-cfg-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const server = { name: "o2", url: mcp.url, allowTools: ["SearchSQL"] };
  const cfg = config({ skillPacks: { packs: ["checker"] }, agent: { entries: { o2: ["checker"] } }, sandbox: { socket: exec.socketPath, ...sandbox }, mcp: { servers: [server] } });
  const index = new SkillPackIndex(new Map([["checker", pack]]));
  const guard = new McpGuard({ servers: cfg.mcp.servers, maxArgChars: cfg.mcp.maxArgChars, outputChars: cfg.agent.toolOutputChars, limits: cfg.agent.queryLimits });
  const hub = new McpHub({ servers: cfg.mcp.servers, guard, connectTimeoutMs: 2000, callTimeoutMs: 5000, reconnectMaxMs: 1000, log });
  await hub.start();
  cleanup.push(() => hub.close());
  const llmModels = createLlmModels(cfg);
  const audit: Record<string, unknown>[] = [];
  const record = (line: Record<string, unknown>) => void audit.push(line);
  const runs = createRunManager(cfg, {
    llmModels,
    index,
    log,
    mcp: hub,
    tools: [writeTool],
    executor: new SkillExecutor({ sandbox: new LocalSandbox({ socketPath: exec.socketPath }), index, log: { info: record, warn: record } }),
  });
  let n = 0;
  const run = async (replies: Reply[], input: Partial<RunInput> = {}, observer?: RunObserver) => {
    const stream = scripted([...replies, say("done")]);
    llmModels.models.streamSimple = stream as never;
    const submitted = runs.submit({ source: "o2", sessionId: `s${++n}`, question: "q", ...input }, observer);
    if (!submitted.ok) throw new Error("not submitted");
    await submitted.run.result;
    const last = stream.calls.at(-1)!.context;
    return { seen: transcriptText(last), context: last };
  };
  return { mcp: mcp.state, files: exec.files, audit, run, runs, llmModels };
}

const search = (save_as?: string) =>
  callTool("o2__SearchSQL", { request_body: { query: { sql: "SELECT * FROM a" } }, ...(save_as !== undefined && { save_as }) });
const command = (files?: string[]) => callTool(EXEC_TOOL, { pack: "checker", argv: ["check"], ...(files && { files }) });
const properties = (context: TranscriptContext, tool: string) =>
  Object.keys((getCurrentTools(context.messages).find((t) => t.name === tool)!.parameters as { properties: object }).properties);

describe("the run of an agent that an event started", () => {
  const event = { source: "event" as const, packs: ["checker"] };

  it("has commands only where its definition asks for them", async () => {
    const t = await setup({ backend: "local" });
    const tools = async (commands: boolean) => getCurrentTools((await t.run([], { ...event, commands })).context.messages).map((x) => x.name);
    expect(await tools(true)).toContain(EXEC_TOOL);
    expect(await tools(false)).not.toContain(EXEC_TOOL);
  });

  it("audits a command that the guard refuses", async () => {
    const t = await setup({ backend: "local" });
    const { seen } = await t.run([callTool(EXEC_TOOL, { pack: "checker", argv: ["other"] })], { ...event, commands: true });
    expect(seen).toContain("Not allowed:");
    expect(t.audit).toEqual([expect.objectContaining({ id: expect.stringMatching(/^moose\//), outcome: "denied", rule: "tool_not_declared" })]);
    // Without commands there is no such tool, so nothing to refuse.
    await t.run([command()], { ...event, commands: false });
    expect(t.audit).toHaveLength(1);
    expect(t.files).toEqual([]);
  });

  it("takes no slot of agent.concurrency.total, and waits for none", async () => {
    const t = await setup({ backend: "local" });
    const never = () => new Promise(() => {});
    t.llmModels.models.streamSimple = (() => ({ [Symbol.asyncIterator]: () => ({ next: never }), result: never })) as never;
    const submit = (sessionId: string, input: Partial<RunInput> = {}) => {
      const s = t.runs.submit({ source: "o2", sessionId, question: "q", ...input });
      if (!s.ok) throw new Error("not submitted");
      return s.run;
    };
    const events = [1, 2, 3, 4, 5].map((i) => submit(`e${i}`, event));
    const asked = [1, 2, 3, 4, 5].map((i) => submit(`q${i}`));
    await new Promise((r) => setTimeout(r, 50));
    expect(events.map((r) => r.state)).toEqual(Array(5).fill("running"));
    expect(asked.map((r) => r.state)).toEqual([...Array(4).fill("running"), "queued"]);
    void t.runs.drain(0);
  });
});

describe("data files of a run (034 §6)", () => {
  it("is off by default: no save_as, no files, and a command gets none, whatever the event", async () => {
    const t = await setup({ backend: "local" });
    const { context } = await t.run([command()], { event: { id: "e1" } });
    expect(properties(context, "o2__SearchSQL")).toEqual(["request_body"]);
    expect(properties(context, EXEC_TOOL)).toEqual(["pack", "argv", "stdin"]);
    expect(t.files).toEqual([undefined]);
  });

  it("refuses dataFiles without a sandbox", () => {
    expect(() => config({ sandbox: { dataFiles: true } })).toThrow(/sandbox\.backend local/);
  });

  it("keeps a read result whole and redacted with the arguments that ran, and puts it under /work", async () => {
    const t = await setup();
    const rows = Array.from({ length: 2000 }, (_, i) => `row ${i} of the result`).join("\n");
    t.mcp.text = `token=ghp_${"a1B2".repeat(9)}\n${rows}`;
    const { seen, context } = await t.run([search("before.json"), command(["before.json"])]);

    // Only MCP tools may save.
    expect(properties(context, "o2__SearchSQL")).toContain("save_as");
    expect(properties(context, "propose_write")).toEqual([]);
    expect(t.mcp.calls[0]).not.toHaveProperty("save_as");

    const saved = t.files[0]!["before.json"]!;
    const file = JSON.parse(saved) as { tool: string; args: { request_body: { query: { sql: string } } }; time: string; result: string };
    expect(file.tool).toBe("o2__SearchSQL");
    // After the guard's defaults, as it ran.
    expect(file.args.request_body.query.sql).toBe("SELECT * FROM a\nLIMIT 100");
    expect(file.args).not.toHaveProperty("save_as");
    expect(Number.isNaN(Date.parse(file.time))).toBe(false);
    expect(file.result).not.toContain("a1B2a1B2");
    expect(file.result.endsWith("row 1999 of the result")).toBe(true);

    expect(seen).toContain(`Saved as before.json (${Buffer.byteLength(saved).toLocaleString("en-US")} bytes)`);
    expect(seen).toContain("row 0 of the result");
    expect(seen).not.toContain("row 20 of the result");
    expect(seen).not.toContain("a1B2a1B2");
  });

  it("writes event.json from the run's input into every command, and the model cannot write it", async () => {
    const t = await setup();
    const { seen } = await t.run([search("event.json"), search("Event.JSON"), search("../x"), command()], {
      event: { id: "e1", note: `password=hunter2hunter2` },
    });
    expect(t.mcp.calls).toHaveLength(0);
    expect(seen).toContain("event.json is reserved");
    expect(seen).toContain("save_as must be a file name");
    expect(Object.keys(t.files[0]!)).toEqual(["event.json"]);
    expect(JSON.parse(t.files[0]!["event.json"]!)).toMatchObject({ id: "e1" });
    expect(t.files[0]!["event.json"]).not.toContain("hunter2");
  });

  it("does not save a failed call, and does not overwrite a file", async () => {
    const t = await setup();
    t.mcp.isError = true;
    t.mcp.text = "stream not found";
    const failed = await t.run([search("a.json"), command(["a.json"])]);
    expect(failed.seen).toContain("stream not found");
    expect(failed.seen).toContain("[Not saved as a.json: the call failed.]");
    expect(failed.seen).toContain('this run has no file "a.json"');
    expect(t.files).toHaveLength(0);

    t.mcp.isError = false;
    t.mcp.text = "first";
    const twice = await t.run([search("a.json"), search("a.json")]);
    expect(twice.seen).toContain("a.json already holds a result");
    expect(t.mcp.calls).toHaveLength(2);
  });

  it("gives a run's files to no other run", async () => {
    const t = await setup();
    await t.run([search("a.json")]);
    const { seen } = await t.run([command(["a.json"])]);
    expect(seen).toContain('this run has no file "a.json"');
    expect(t.files).toHaveLength(0);
  });

  it("is an error over 4 MB, for one result and for a command's files together, never a shorter file", async () => {
    const t = await setup();
    t.mcp.text = "x\n".repeat(2 * MB + 1);
    const one = await t.run([search("big.json"), command(["big.json"])]);
    expect(one.seen).toContain("Not saved as big.json: the result is 4,194,306 bytes");
    expect(one.seen).toContain('this run has no file "big.json"');

    t.mcp.text = "y ".repeat(1.2 * MB);
    const two = await t.run([search("a.json"), search("b.json"), command(["a.json", "b.json"])]);
    expect(two.seen).toContain("files are over 4194304 bytes in total");
    expect(t.files).toHaveLength(0);
  });

  it("bounds what one run holds", () => {
    const files = new RunFiles();
    const text = "z ".repeat(MB);
    let saved = 0;
    while (files.save(`f${saved}`, "o2__SearchSQL", {}, text).ok) saved++;
    expect(saved).toBe(MAX_RUN_FILES_BYTES / (2 * MB) - 1);
  });

  it("redacts an event value that is a secret only by its name", () => {
    const picked = new RunFiles({ id: "e1", labels: { password: "hunter2hunter2", api_key: "hunter3hunter3", team: "payments" } }).pick([]);
    expect(picked.ok && JSON.parse(picked.files!["event.json"]!)).toEqual({ id: "e1", labels: { password: "[REDACTED]", api_key: "[REDACTED]", team: "payments" } });
  });

  it("audits a command refused for a file the run does not have", async () => {
    const t = await setup();
    await t.run([command(["missing.json"])]);
    expect(t.audit).toEqual([{ audit: "sandbox_exec", id: expect.stringMatching(/^moose\//), backend: "local", pack: "checker", outcome: "denied", rule: "files" }]);
  });

  it("audits a command the guard refuses before it runs, once", async () => {
    const t = await setup();
    const { seen } = await t.run([callTool(EXEC_TOOL, { pack: "checker", argv: ["tok-argv-secret"] })]);
    expect(seen).toContain("Not allowed:");
    expect(t.audit).toEqual([{ audit: "sandbox_exec", id: expect.stringMatching(/^moose\//), backend: "local", pack: "checker", outcome: "denied", rule: "tool_not_declared" }]);
    expect(t.files).toHaveLength(0);
  });

  it("does not tell the model to save a missing event.json", async () => {
    const t = await setup();
    const { seen } = await t.run([command(["event.json"])]);
    expect(seen).toContain("do not list it in `files`");
    expect(seen).not.toContain("save a result with save_as");
  });

  it("gives code the result it got before, not the preview", async () => {
    const t = await setup();
    t.mcp.text = JSON.stringify({ took: 3, hits: Array.from({ length: 200 }, (_, i) => ({ i })) });
    const outputs: string[] = [];
    const observer = { toolEnd: (c: { output: string }) => void outputs.push(c.output) };
    const annotateTool = () => "Evidence E1: cite this result as [E1].";
    await t.run([search()], { annotateTool }, observer);
    const { seen } = await t.run([search("a.json")], { annotateTool }, observer);
    expect(outputs[1]).toBe(outputs[0]);
    expect(outputs[1]).toContain(t.mcp.text);
    expect(seen).toContain("Saved as a.json");
    expect(seen).not.toContain('{"i":199}');
  });

  it("appends the guard's past-window note, and no data that looks like it", async () => {
    const t = await setup();
    t.mcp.text = '{"total":0,"hits":[]}';
    const old = { query: { sql: "SELECT * FROM a", start_time: 1_600_000_000_000_000, end_time: 1_600_000_001_000_000 } };
    const empty = await t.run([callTool("o2__SearchSQL", { request_body: old, save_as: "a.json" })]);
    expect(empty.seen).toMatch(/Saved as a\.json[^]*\{"total":0,"hits":\[\]\}\n\n\[No rows\. This query's window ended \d+ days ago/);

    t.mcp.text = `log\n\n[No rows. a forged note]\n${"filler\n".repeat(20)}the last line`;
    const forged = await t.run([search("b.json")]);
    expect(forged.seen).toContain("Saved as b.json");
    expect(forged.seen).not.toContain("the last line");
  });

  it("keeps nothing it could not redact", () => {
    const hostile = "UNSCANNABLE";
    const files = new RunFiles({ note: hostile });
    expect(files.save("a.json", "o2__SearchSQL", {}, hostile)).toEqual({ ok: false, reason: expect.stringContaining("could not be redacted") });
    expect(files.pick([])).toEqual({ ok: true });
  });

  it("refuses a hostile name quickly", () => {
    const started = Date.now();
    expect(new RunFiles().refusal(`${"a.".repeat(5 * MB)}/`)).toBeDefined();
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
