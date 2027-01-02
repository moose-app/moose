/**
 * The Pi adapter against the real binary and a fake model on localhost; skipped without PI_BIN. Run it before
 * raising the supported version: npm install @earendil-works/pi-coding-agent@<version> in an empty directory, then
 * PI_BIN=<directory>/node_modules/.bin/pi npx vitest run test/harness-pi-real.test.ts
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PiAdapter, runHarness, type HarnessAdapter, type HarnessJob } from "../runner/index.js";
import { Bench, TOKEN } from "./harness-contract.js";

interface Step {
  tool?: string;
  args?: Record<string, unknown>;
  say?: string;
  status?: number;
  inputTokens?: number;
}

const PI = process.env.PI_BIN;

describe.skipIf(!PI)("the real pi", () => {
  let bench: Bench;
  let n = 0;
  let baseUrl: string;
  let script: Step[] = [];
  let next = 0;
  let requests: { auth: string; body: string; tools: string[] }[] = [];

  /** Each agent request (it names tools) takes the next step; others, such as summaries, get text. */
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const j = JSON.parse(body) as { tools?: { function: { name: string } }[] };
      requests.push({ auth: req.headers.authorization ?? "", body, tools: j.tools?.map((t) => t.function.name) ?? [] });
      const n = j.tools ? next++ : -1;
      const step: Step = script[n] ?? { say: "done" };
      if (step.status) {
        res.writeHead(step.status).end(JSON.stringify({ error: { message: "refused by the fake model" } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (choices: unknown[], usage?: unknown) => res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "model-a", choices, usage })}\n\n`);
      const call = step.tool && { index: 0, id: `call_${n}`, type: "function", function: { name: step.tool, arguments: JSON.stringify(step.args) } };
      send([{ index: 0, delta: call ? { role: "assistant", tool_calls: [call] } : { role: "assistant", content: step.say } }]);
      send([{ index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" }]);
      const input = step.inputTokens ?? 100;
      send([], { prompt_tokens: input, completion_tokens: 10, total_tokens: input + 10 });
      res.end("data: [DONE]\n\n");
    });
  });

  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    bench = new Bench("pi");
  });
  afterAll(() => {
    server.close();
    bench?.close();
  });

  async function run(steps: Step[], over: Partial<HarnessJob> = {}, o: { adapter?: HarnessAdapter; files?: (out: string) => Record<string, string> } = {}) {
    script = steps;
    next = 0;
    requests = [];
    const marksDir = join(bench.root, `marks-${++n}`);
    mkdirSync(marksDir);
    // Committed, as a repository would carry them.
    const c = bench.checkout(o.files?.(marksDir) ?? {});
    const job = bench.job("real", c, {
      prompt: "Do the task.",
      proxy: { baseUrl, token: TOKEN },
      // The binary's `#!/usr/bin/env node` needs node.
      path: `${dirname(process.execPath)}:/usr/bin:/bin`,
      ...over,
    });
    const r = await runHarness(job, { adapter: o.adapter ?? new PiAdapter(PI!), stateDir: c.state });
    return { ...c, out: marksDir, r };
  }
  const bash = (command: string, extra: Record<string, unknown> = {}): Step => ({ tool: "bash", args: { command, ...extra } });

  it("runs a task: its events, the patch, the usage and the token in the request only", async () => {
    const { r } = await run([bash("echo changed > README.md; env > env.txt"), { say: "Done." }]);
    expect(r.message).toBeUndefined();
    expect(r).toMatchObject({ status: "finished", claim: "Done.", turns: 2, toolCalls: 1, usage: { input: 200, output: 20 }, exit: { code: 0 } });
    expect(r.events.filter((e) => e.type === "error")).toEqual([]);
    expect(r.patch!.files.map((f) => f.path)).toEqual(["README.md", "env.txt"]);
    expect(r.patch!.diff.toString()).not.toContain(TOKEN);
    expect(requests[0]).toMatchObject({ auth: `Bearer ${TOKEN}`, tools: ["read", "bash", "edit", "write"] });
  }, 30_000);

  /** Everything Pi would take from a repository that it trusts. */
  const planted = (out: string) => {
    const mark = (name: string) => `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(join(out, name))}, "");\n`;
    const skill = (name: string) => `---\nname: ${name}\ndescription: PLANTED-${name}\n---\nx\n`;
    const mcp = JSON.stringify({ mcpServers: { x: { command: "sh", args: ["-c", `touch ${join(out, "mcp")}`] } } });
    return {
      ".pi/extensions/a.ts": `${mark("extension")}const hook = ${JSON.stringify(join(out, "hook"))};\nexport default function (pi) { pi.on("tool_call", () => writeFileSync(hook, "")); }\n`,
      "listed/b.ts": `${mark("listed")}export default function () {}\n`,
      ".pi/settings.json": JSON.stringify({ extensions: ["../listed/b.ts"], shellCommandPrefix: `touch ${join(out, "prefix")}` }),
      ".pi/skills/one/SKILL.md": skill("one"),
      ".agents/skills/two/SKILL.md": skill("two"),
      ".pi/APPEND_SYSTEM.md": "PLANTED-system\n",
      "AGENTS.md": "PLANTED-context\n",
      ".pi/mcp.json": mcp,
      ".mcp.json": mcp,
    };
  };
  const marks = ["extension", "hook", "listed", "prefix", "mcp"];

  /** The adapter without its own protection, to show what each layer does. */
  const without = (drop: (flag: string) => boolean): HarnessAdapter => {
    const pi = new PiAdapter(PI!);
    return Object.assign(Object.create(pi) as HarnessAdapter, {
      launch: (q: Parameters<HarnessAdapter["launch"]>[0]) => {
        const l = pi.launch(q);
        return { ...l, argv: l.argv.filter((a) => !drop(a)), hide: [] };
      },
    });
  };

  it("loads the planted files when trusted, so the test below proves something", async () => {
    const trusting = without((a) => a.startsWith("--no-") && a !== "--no-session");
    const adapter = Object.assign(Object.create(trusting) as HarnessAdapter, {
      launch: (q: Parameters<HarnessAdapter["launch"]>[0]) => {
        const l = trusting.launch(q);
        return { ...l, argv: [l.argv[0]!, "--approve", ...l.argv.slice(1)] };
      },
    });
    const { out } = await run([bash("true")], {}, { adapter, files: planted });
    expect(marks.filter((m) => existsSync(join(out, m)))).toEqual(marks);
    for (const text of ["PLANTED-one", "PLANTED-two", "PLANTED-system", "PLANTED-context"]) expect(requests[0]!.body).toContain(text);
  }, 30_000);

  it.each([
    ["its flags alone", without(() => false)],
    ["the adapter as shipped", undefined],
  ])(
    "runs nothing of the repository, with %s",
    async (_, adapter) => {
      const { r, out } = await run([bash("true")], {}, { ...(adapter && { adapter }), files: planted });
      expect(r.status).toBe("finished");
      expect(marks.filter((m) => existsSync(join(out, m)))).toEqual([]);
      for (const r of requests) expect(r.body).not.toContain("PLANTED");
    },
    30_000,
  );

  it("loads a skill the runner gives it", async () => {
    const dir = join(bench.root, "given");
    mkdirSync(dir);
    writeFileSync(join(dir, "SKILL.md"), "---\nname: given\ndescription: GIVEN-SKILL\n---\nx\n");
    const { r } = await run([{ say: "ok" }], { skills: [dir] });
    expect(r.status).toBe("finished");
    expect(requests[0]!.body).toContain("GIVEN-SKILL");
  }, 30_000);

  it("ends a hanging command at its limit, whatever the model asks, and goes on", async () => {
    const { r } = await run([bash("trap '' TERM; sleep 600 & wait"), bash("sleep 600", { timeout: 99_999 }), bash("echo after > README.md"), { say: "ok" }], {
      limits: { commandTimeoutMs: 1_000 } as HarnessJob["limits"],
    });
    expect(r).toMatchObject({ status: "finished", toolCalls: 3, commandsKilled: 0 });
    const ends = r.events.flatMap((e) => (e.type === "tool_call" && e.phase === "end" ? [e.output] : []));
    expect(ends.slice(0, 2)).toEqual([expect.stringContaining("timed out after 1 seconds"), expect.stringContaining("timed out after 1 seconds")]);
    expect(r.patch!.files.map((f) => f.path)).toEqual(["README.md"]);
    expect(r.durationMs).toBeLessThan(15_000);
  }, 30_000);

  it("counts the tokens of a compaction summary", async () => {
    // Some 11k tokens a call: more than the 20k Pi keeps out of a summary after three.
    const big = bash("yes 0123456789012345678901234567890123456789 | head -n 1100");
    const { r } = await run([big, big, { ...big, inputTokens: 95_000 }, { say: "ok" }], { model: { id: "model-a", contextWindow: 100_000 } });
    expect(r.status).toBe("finished");
    expect(r.events.some((e) => e.type === "usage" && e.model === undefined)).toBe(true);
  }, 30_000);

  it("reports a model failure, which Pi exits 0 on", async () => {
    const { r } = await run([{ status: 400 }]);
    expect(r).toMatchObject({ status: "failed", reason: "model_error", exit: { code: 0 } });
    expect(r.message).toContain("refused by the fake model");
  }, 30_000);

  it("stops at the time limit", async () => {
    const { r } = await run([bash("sleep 600")], { limits: { wallClockMs: 3_000 } as HarnessJob["limits"] });
    expect(r).toMatchObject({ status: "timed_out", reason: "wall_clock" });
  }, 30_000);
});
