import { existsSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { obj, str } from "@earendil-works/pi-schema";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { repeatable } from "../src/agent/parts.js";
import { loadConfig } from "../src/config/index.js";
import { createLlmModels } from "../src/llm/models.js";
import type { RunJournal, Step, StoredStep, Transcript } from "../src/runs/journal.js";
import { PiAgentRunner } from "../src/runs/pi-runner.js";
import { PI_VERSION, READS_PI } from "../src/runs/resume.js";
import { SkillPackIndex } from "../src/skillpacks/index.js";
import { columnsOf } from "../src/sessions/journal.js";

// What a run that goes on sends over the wire (docs/design/033-session-log.md §5, §12), on the OpenAI-compatible API:
// byte for byte what it would have sent without the loss, though the bot is another version by now.

const fixture = (version: string) => new URL(`./fixtures/transcripts/pi-${version}.json`, import.meta.url);

describe("the request after a lost Pod", () => {
  let server: http.Server;
  let requests: string[] = [];
  let script: string[] = [];
  const chunk = (delta: object, finish: string | null = null) =>
    `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  const call = (n: number, ...q: string[]) =>
    chunk({ role: "assistant", reasoning_content: `the token: expired${n}expired`, thinking_blocks: [{ type: "thinking", thinking: `the token: expired${n}expired`, index: 0 }] }) +
    chunk({ thinking_blocks: [{ type: "thinking", thinking: "", signature: `sig-${n}`, index: 0 }] }) +
    chunk({ tool_calls: q.map((x, i) => ({ index: i, id: `c${n}${i}`, type: "function", function: { name: "q", arguments: JSON.stringify({ zsql: x, a: "\u0000 \ud83d\ude00" }) } })) }) +
    chunk({}, "tool_calls");
  const end = chunk({ role: "assistant", content: "done" }) + chunk({}, "stop");

  beforeAll(async () => {
    server = http.createServer(async (req, res) => {
      let body = "";
      for await (const c of req) body += c;
      requests.push(body);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`${script.shift()!}data: [DONE]\n\n`);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  });
  beforeEach(() => void (requests = []));
  afterAll(() => void server.close());

  /** Goes through the log's columns, as JSON text. */
  class Log implements RunJournal {
    steps: StoredStep[] = [];
    system?: Transcript["system"];
    constructor(readonly before?: Transcript) {}
    async add(step: Step, o: { begin?: { system: Transcript["system"] } }) {
      const { data, replay } = JSON.parse(JSON.stringify(columnsOf(step))) as { data: Step["message"]; replay?: { message?: Step["message"]; thinking?: Step["thinking"] } };
      if (o.begin) this.system = JSON.parse(JSON.stringify(o.begin.system)) as Transcript["system"];
      const id = String(this.steps.length + 1);
      this.steps.push({
        id,
        message: replay?.message ?? data,
        turn: step.turn,
        ...(step.call !== undefined && { call: step.call }),
        ...(step.last && { last: step.last }),
        ...(replay?.thinking && { thinking: replay.thinking }),
      });
      return id;
    }
    async restart() {}
  }

  async function run(journal: Log, replies: string[], version = 1) {
    script = replies;
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const cfg = loadConfig(
      { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_CONFIG: "f", LLM_API_KEY: "k" },
      () =>
        `llm:\n  baseUrl: ${url}\n  models: { m: { id: claude, reasoning: true } }\n  chains:\n${["agent", "job", "gate", "summary"].map((c) => `    ${c}: [{ model: m, effort: high }]`).join("\n")}\n`,
    );
    const tool: AgentTool<any> = repeatable({
      name: "q",
      label: "q",
      description: version === 1 ? "Runs a query" : "Runs a query, better",
      parameters: obj({ zsql: str(), a: str() }) as never,
      execute: async (_id, a: { zsql: string }) => ({ content: [{ type: "text", text: `rows of ${a.zsql}, password=hunter2hunter2` }], details: undefined }),
    });
    const extra = version === 1 ? [] : [repeatable({ ...tool, name: "newer" })];
    const runner = new PiAgentRunner({
      jobOnly: [],
      llmModels: createLlmModels(cfg),
      index: new SkillPackIndex(new Map()),
      botName: version === 1 ? "moose" : "renamed",
      entries: {},
      firstTokenTimeoutMs: 5000,
      maxRetries: 0,
      charsPerToken: 4,
      tools: [tool, ...extra],
    });
    await runner.run(
      { source: "slack", sessionId: "s", question: "why does password=hunter2hunter2 fail?" },
      { runId: "r", signal: new AbortController().signal, budget: { maxSteps: 9, softDeadline: Number.MAX_SAFE_INTEGER, maxInputTokens: 1e6 }, observer: {}, journal, startedAt: Date.now() },
    );
    return requests.splice(0);
  }

  it("is the same, with another prompt and tool list, redacted reasoning and half-done parallel calls", async () => {
    const whole = new Log();
    const sent = await run(whole, [call(1, "select 1", "select 2"), call(2, "select 3"), end]);
    expect(sent).toHaveLength(3);
    expect(sent[2]).toContain('"signature":"sig-2"');
    const steps = whole.steps;
    // Results in the order their calls ended.
    expect(steps.map((s) => s.message.role)).toEqual(["user", "assistant", "toolResult", "toolResult", "assistant", "toolResult", "assistant"]);
    const at = (kept: StoredStep[]): Transcript => ({ system: whole.system!, steps: kept, activeMs: 0, versions: {} });
    for (const [kept, replies, from] of [
      [steps.slice(0, 1), [call(1, "select 1", "select 2"), call(2, "select 3"), end], 0],
      [steps.slice(0, 2), [call(2, "select 3"), end], 1],
      [[...steps.slice(0, 2), steps[3]!], [call(2, "select 3"), end], 1],
      [steps.slice(0, 4), [call(2, "select 3"), end], 1],
      [steps.slice(0, 6), [end], 2],
    ] as [StoredStep[], string[], number][]) {
      expect(await run(new Log(at(kept)), [...replies], 2), `after ${kept.length}`).toEqual(sent.slice(from));
    }
  });

  // A new version of pi may write its messages in another way: add it to READS_PI, with a fixture that this test writes
  // when there is none, once runs of the versions before still go on here.
  it.each([...new Set([...READS_PI, PI_VERSION])])("is what pi %s would have sent, from a transcript it wrote", async (version) => {
    if (!existsSync(fixture(version))) {
      expect(version, "a transcript of this version").toBe(PI_VERSION);
      const whole = new Log();
      const sent = await run(whole, [call(1, "select 1", "select 2"), call(2, "select 3"), end]);
      writeFileSync(fixture(version), `${JSON.stringify({ transcript: { system: whole.system, steps: whole.steps.slice(0, 6), activeMs: 0 }, next: JSON.parse(sent[2]!) }, null, 1)}\n`);
    }
    expect(READS_PI).toContain(version);
    const { transcript, next } = JSON.parse(readFileSync(fixture(version), "utf8")) as { transcript: Transcript; next: unknown };
    // The fixture has no versions: the runs of then had.
    const sent = await run(new Log({ ...transcript, versions: {} }), [end], 2);
    expect(sent.map((s) => JSON.parse(s))).toEqual([next]);
  });
});
