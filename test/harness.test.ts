import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SpanStatusCode } from "@opentelemetry/api";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { codingSchema } from "../src/config/harness.js";
import { Scrubber } from "../runner/scrub.js";
import { createHarness, harnessLimits, PiAdapter, runHarness, type HarnessJob, type HarnessLimits, type RunOptions } from "../runner/index.js";
import { startTelemetry } from "../src/telemetry/index.js";
import { Bench, harnessContract, TOKEN } from "./harness-contract.js";

// Each case starts git and child processes many times: the default 5 s is too little on a loaded machine.
vi.setConfig({ testTimeout: 30_000 });

harnessContract("pi", { dialect: "pi", adapter: (c) => new PiAdapter(c), repoCode: [".pi/extensions/a.mjs", ".agents/extensions/b.mjs"] });

const exporter = new InMemorySpanExporter();
const telemetry = startTelemetry({ exporter })!;
const bench = new Bench("pi");
afterAll(() => bench.close());

async function run(scenario: string, over: Partial<HarnessJob> = {}, opts: Partial<RunOptions> = {}, extra: Record<string, string> = {}) {
  const c = bench.checkout(extra);
  const r = await runHarness(bench.job(scenario, c, over), { adapter: new PiAdapter(bench.command), stateDir: c.state, ...opts });
  return { ...c, r };
}

describe("the runner's scrubber", () => {
  it("removes what looks like a secret from a text and from the end of a stream, without being told it", () => {
    const canary = `glpat-${"c4n4".repeat(6)}`;
    const scrub = new Scrubber([]);
    for (const out of [scrub.text(`token ${canary}`), scrub.tail(`token ${canary}`, 100)]) expect(out).toBe("token [REDACTED]");
  });
});

describe("patch", () => {
  it("runs nothing the agent put in the checkout's git configuration, and is not misled by its excludes", async () => {
    const { r, out, workspace } = await run("git-config");
    expect(existsSync(join(out, "executed"))).toBe(false);
    // git in the checkout itself would have run it.
    execFileSync("git", ["status"], { cwd: workspace, stdio: "ignore" });
    expect(existsSync(join(out, "executed"))).toBe(true);
    expect(r.status).toBe("finished");
    expect(r.patch!.files.map((f) => f.path)).toEqual([".gitattributes", "README.md", "latin1.txt", "logo.bin", "old.txt", "src/new file.ts"]);
  });

  it("handles a file that became a directory", async () => {
    const { r } = await run("file-to-directory");
    expect(r.patch!.files.map((f) => [f.path, f.status])).toEqual([
      ["old.txt", "deleted"],
      ["old.txt/inner", "added"],
    ]);
  });

  it("refuses a nested repository, whose files it would not hold", async () => {
    const { r } = await run("nested-repo");
    expect(r).toMatchObject({ status: "failed", reason: "patch", message: expect.stringContaining("vendor/lib/") });
  });

  it("refuses one over the size limit", async () => {
    const { r } = await run("ok", { limits: { maxPatchBytes: 100 } as HarnessLimits });
    expect(r).toMatchObject({ status: "failed", reason: "patch", message: expect.stringContaining("over 100 bytes") });
    expect(r.patch).toBeUndefined();
  });

  it("reports changes under hidden names, which it leaves out", async () => {
    const { r, workspace } = await run("write-hidden", {}, {}, { ".pi/settings.json": "{}\n" });
    expect(r.droppedPaths).toEqual([".pi"]);
    expect(r.patch!.files).toHaveLength(5);
    expect(readFileSync(join(workspace, ".pi/settings.json"), "utf8")).toBe("{}\n");
    expect(existsSync(join(workspace, ".pi/extensions"))).toBe(false);
  });
});

describe("job validation", () => {
  const refused = async (over: Partial<HarnessJob>, message: string) => {
    const { r } = await run("ok", over);
    expect(r).toMatchObject({ status: "failed", reason: "invalid_job", message: expect.stringContaining(message), events: [] });
  };

  it("refuses a model endpoint that is not on this host, and a malformed token", async () => {
    for (const baseUrl of ["https://llm.example.com/v1", "http://127.0.0.1.example.com/", "http://u:p@127.0.0.1/", "file:///x", "nope"]) {
      await refused({ proxy: { baseUrl, token: TOKEN } }, "proxy.baseUrl");
    }
    for (const token of ["", "short", "!cat /etc/passwd-0123456789", "$HOME-0123456789abcdef"]) await refused({ proxy: { baseUrl: "http://127.0.0.1/", token } }, "proxy.token");
  });

  it("refuses secrets and runner settings in env, and tools or skills from the checkout", async () => {
    await refused({ env: { GITHUB_TOKEN: "x" } }, "GITHUB_TOKEN looks like a secret");
    await refused({ env: { HOME: "/root" } }, "env.HOME");
    for (const path of ["bin:/usr/bin", "/usr/bin:", "."]) await refused({ path }, "path entries");
    const c = bench.checkout({ "skills/a/SKILL.md": "x" });
    const go = (over: Partial<HarnessJob>, adapter = new PiAdapter(bench.command)) => runHarness(bench.job("ok", c, over), { adapter, stateDir: c.state });
    expect((await go({ skills: [join(c.workspace, "skills/a")] })).message).toContain("inside the checkout");
    expect((await go({ skills: ["skills/a"] })).message).toContain("not an absolute path");
    expect((await go({ path: `${c.workspace}/bin:/usr/bin` })).message).toContain("path entries");
    expect((await go({}, new PiAdapter(join(c.workspace, "pi")))).message).toContain("harness command");
    expect((await go({}, new PiAdapter("./pi"))).message).toContain("harness command");
  });

  it("refuses a run without usable limits", async () => {
    await refused({ limits: { wallClockMs: 0 } as HarnessLimits }, "limits.wallClockMs");
    await refused({ limits: { maxTokens: Infinity } as HarnessLimits }, "limits.maxTokens");
    await refused({ limits: { maxCostUsd: 1 } as HarnessLimits }, "needs the model's price");
  });

  it("refuses a checkout that is not clean at the base commit", async () => {
    await refused({ baseCommit: "HEAD" }, "full commit id");
    await refused({ baseCommit: "0".repeat(40) }, "not a usable checkout");
    const c = bench.checkout({ "sub/a.txt": "a" });
    const go = (workspace: string) => runHarness({ ...bench.job("ok", c), workspace }, { adapter: new PiAdapter(bench.command), stateDir: c.state });
    expect((await go(join(c.workspace, "sub"))).message).toContain("not the root");
    writeFileSync(join(c.workspace, "stray"), "x");
    expect((await go(c.workspace)).message).toContain("differs from baseCommit: stray");
  });

  it("reports a harness that is not installed or not executable", async () => {
    const bad = join(bench.root, "bin", "bad");
    writeFileSync(bad, "");
    chmodSync(bad, 0o644);
    for (const command of ["no-such-harness", bad]) {
      expect((await run("ok", {}, { adapter: new PiAdapter(command) })).r).toMatchObject({ status: "failed", reason: "harness_start" });
    }
  });
});

describe("PiAdapter", () => {
  const pi = new PiAdapter("/opt/pi/bin/pi");
  const req = { home: "/run/home", model: { id: "model-a", reasoning: true, maxTokens: 8000 }, proxy: { baseUrl: "http://127.0.0.1:4000/v1", token: TOKEN }, commandTimeoutMs: 90_000 };

  it("turns every discovery off, passes the given skills, and never lets the prompt be a flag or a file", () => {
    const off = ["--no-session", "--no-approve", "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-mcp"];
    for (const prompt of ["--extension /tmp/x", "@/etc/passwd", "fix it"]) {
      const { argv } = pi.launch({ ...req, prompt, skills: ["/skills/a", "/skills/b"] });
      expect(argv).toEqual([
        "/opt/pi/bin/pi",
        "--mode",
        "json",
        ...off,
        "--tools",
        "read,bash,edit,write",
        "--extension",
        "/run/home/.pi/agent/command-timeout.mjs",
        "--skill",
        "/skills/a",
        "--skill",
        "/skills/b",
        `Task:\n\n${prompt}`,
      ]);
    }
    expect(() => pi.launch({ ...req, prompt: "x".repeat(200_000), skills: [] })).toThrow("over 100000 bytes");
  });

  it("caps every bash call at the command timeout, also one that asks for more", async () => {
    const { files } = pi.launch({ ...req, prompt: "x", skills: [] });
    const source = files.find((f) => f.path.endsWith("command-timeout.mjs"))!.content;
    const extension = (await import(`data:text/javascript,${encodeURIComponent(source)}`)) as { default: (pi: unknown) => void };
    let handler!: (e: { toolName: string; input: { timeout?: number } }) => void;
    extension.default({ on: (_: string, h: typeof handler) => (handler = h) });
    const after = (toolName: string, timeout?: number) => {
      const input = timeout === undefined ? {} : { timeout };
      handler({ toolName, input });
      return (input as { timeout?: number }).timeout;
    };
    expect([after("bash"), after("bash", 0), after("bash", 100_000), after("bash", 5), after("read")]).toEqual([90, 90, 90, 5, undefined]);
  });

  it("puts the token in the generated file only", () => {
    const l = pi.launch({ ...req, prompt: "x", skills: [] });
    expect(JSON.stringify([l.argv, l.env])).not.toContain(TOKEN);
    expect(l.env.PI_CODING_AGENT_DIR).toBe("/run/home/.pi/agent");
    const models = JSON.parse(l.files.find((f) => f.path === ".pi/agent/models.json")!.content);
    expect(models.providers.proxy).toEqual({
      baseUrl: "http://127.0.0.1:4000/v1",
      api: "openai-completions",
      apiKey: TOKEN,
      models: [{ id: "model-a", reasoning: true, maxTokens: 8000 }],
    });
  });

  it("reads failed replies as failed ends, and ignores what has no unified event", () => {
    const end = (m: object) => pi.parse(JSON.stringify({ type: "agent_end", messages: [{ role: "user" }, { role: "assistant", content: [], ...m }] }));
    expect(end({ stopReason: "length" })).toEqual({ type: "end", ok: false, error: "stopped: length" });
    expect(end({ stopReason: "aborted", errorMessage: "aborted" })).toMatchObject({ ok: false, error: "aborted" });
    expect(pi.parse('{"type":"agent_end","messages":[]}')).toEqual({ type: "end", ok: false, error: "stopped: no reply" });
    const summary = JSON.stringify({ type: "compaction_end", result: { usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0 } } });
    expect(pi.parse(summary)).toEqual({ type: "usage", input: 5, output: 1, cacheRead: 0, cacheWrite: 0 });
    for (const line of [
      "",
      '{"type":"auto_retry_start"}',
      '{"type":"compaction_end","aborted":true}',
      '{"type":"agent_settled"}',
      '{"type":"turn_end"}',
      '{"type":"message_end","message":{"role":"user"}}',
    ])
      expect(pi.parse(line)).toBeUndefined();
  });

  it("throws on lines the limits could not be counted from", () => {
    const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
    const reply = (u: unknown) => JSON.stringify({ type: "message_end", message: { role: "assistant", model: "m", usage: u } });
    expect(pi.parse(reply(usage))).toEqual({ type: "usage", model: "m", ...usage });
    for (const line of ["x", "[]", "{}", reply(undefined), reply({ ...usage, input: -1 }), reply({ ...usage, output: "9" })]) expect(() => pi.parse(line)).toThrow();
  });
});

describe("spans", () => {
  beforeEach(async () => {
    await telemetry.flush();
    exporter.reset();
  });
  const spans = async () => {
    await telemetry.flush();
    return exporter.getFinishedSpans();
  };
  const priced = { model: { id: "model-a", price: { input: 2, output: 10 } }, sessionId: "C1:1.2" };

  it("makes one trace of a run from its events, without content by default", async () => {
    const traceparent = `00-${"a".repeat(32)}-${"b".repeat(16)}-01`;
    await run("ok", { ...priced, traceparent, checks: [{ name: "unit", argv: ["true"], timeoutMs: 5000 }] });
    const all = await spans();
    const root = all.find((s) => s.name === "invoke_agent coding")!;
    expect(all.map((s) => s.name).sort()).toEqual(["chat model-a", "chat model-a", "execute_tool bash", "invoke_agent coding"]);
    expect(root.spanContext().traceId).toBe("a".repeat(32));
    for (const s of all) {
      expect(s.attributes["gen_ai.conversation.id"]).toBe("C1:1.2");
      expect(s.attributes["gen_ai.agent.name"]).toBe("coding");
      if (s !== root) expect(s.parentSpanContext?.spanId).toBe(root.spanContext().spanId);
      expect(s.status.code).not.toBe(SpanStatusCode.ERROR);
    }
    expect(root.attributes).toMatchObject({
      "moose.run.state": "done",
      "moose.run.steps": 2,
      "moose.harness.name": "pi",
      "moose.harness.version": "1.11.0",
      "moose.harness.checks_passed": true,
      "moose.harness.patch_files": 5,
    });
    const chat = all.find((s) => s.name === "chat model-a")!;
    expect(chat.attributes).toMatchObject({ "moose.llm.purpose": "coding", "gen_ai.usage.input_tokens": 100, "gen_ai.usage.output_tokens": 10 });
    expect(chat.attributes["moose.llm.cost_usd"]).toBeCloseTo(0.0003);
    const text = JSON.stringify(all.map((s) => s.attributes));
    expect(text).not.toContain("edit files");
    expect(text).not.toContain("All checks pass");
  });

  it("records content with captureContent, never the token", async () => {
    await run("ok", {}, { captureContent: true });
    await run("leak", {}, { captureContent: true });
    const text = JSON.stringify((await spans()).map((s) => [s.attributes, s.status, s.events]));
    expect(text).toContain("edit files");
    expect(text).toContain("All checks pass");
    expect(text).toContain("[REDACTED]");
    expect(text).not.toContain(TOKEN);
  });

  it("closes the spans of a stopped run as failed, with the reason", async () => {
    await run("hanging-tool", { limits: { commandTimeoutMs: 200 } as HarnessLimits });
    const all = await spans();
    expect(all.map((s) => [s.name, s.status.code]).sort()).toEqual([
      ["chat model-a", SpanStatusCode.ERROR],
      ["execute_tool bash", SpanStatusCode.ERROR],
      ["invoke_agent coding", SpanStatusCode.ERROR],
    ]);
    expect(all.find((s) => s.name === "invoke_agent coding")!.attributes["error.type"]).toBe("command_timeout");
  }, 10_000);
});

describe("coding config", () => {
  it("has bounded defaults, and refuses misspelt keys and limits that cannot work", () => {
    const cfg = codingSchema.parse({});
    expect(createHarness(cfg)).toMatchObject({ name: "pi", command: "pi" });
    expect(harnessLimits(cfg)).toMatchObject({ wallClockMs: 1_800_000, commandTimeoutMs: 300_000, killGraceMs: 5000 });
    expect(codingSchema.safeParse({ limits: { maxTurn: 5 } }).success).toBe(false);
    expect(codingSchema.safeParse({ limits: { wallClockSec: 60, commandTimeoutSec: 60 } }).success).toBe(false);
    expect(codingSchema.safeParse({ harness: "other" }).success).toBe(false);
    expect(codingSchema.safeParse({ pi: { command: "./pi" } }).success).toBe(false);
  });
});
