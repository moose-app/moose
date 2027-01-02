import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxText, fauxToolCall, type AssistantMessage } from "@earendil-works/pi-ai";
import { obj, str } from "@earendil-works/pi-schema";
import { describe, expect, it } from "vitest";
import { confidential, HELD, KEPT, repeatable, type RunPart } from "../src/agent/parts.js";
import { loadConfig } from "../src/config/index.js";
import { createLlmModels } from "../src/llm/models.js";
import type { Beginning, RunJournal, Step, StoredStep, Transcript } from "../src/runs/journal.js";
import { PiAgentRunner, type PiRunnerOptions } from "../src/runs/pi-runner.js";
import { sent, takesOutput, thinkingOf } from "../src/runs/resume.js";
import type { RunInput, RunOutcome } from "../src/runs/types.js";
import { SkillPackIndex } from "../src/skillpacks/index.js";
import { scripted, transcriptText, type Reply } from "./fake-stream.js";

// A run that goes on from its stored transcript, cut at any point (docs/design/033-session-log.md §5), without a
// database: test/session-log-resume.test.ts has the log and the Pods.

const cfg = (agent = "{ model: a, effort: high, finalEffort: max }") =>
  loadConfig(
    { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_CONFIG: "f" },
    () => `
llm:
  baseUrl: http://gw.test/v1
  models:
    a: { id: model-a, reasoning: true, thinkingLevelMap: { max: max } }
    b: { id: model-b, reasoning: true }
  chains:
    agent: [${agent}]
    job: [{ model: a }]
    gate: [{ model: a }]
    summary: [{ model: a }]
  failover: { breaker: { failures: 1, windowSec: 60, cooldownSec: 120 } }
`,
  );

/** The log, kept as JSON as the database does. */
class Kept implements RunJournal {
  steps: StoredStep[] = [];
  begin?: Beginning;
  activeMs = 0;
  restarts = 0;
  before?: Transcript;
  constructor(before?: Transcript) {
    if (before) {
      this.before = JSON.parse(JSON.stringify(before)) as Transcript;
      this.steps = [...this.before.steps];
      this.begin = { system: this.before.system, versions: {} };
    }
  }
  async add(step: Step, o: { activeMs: number; begin?: Beginning }) {
    // A commit takes a moment: nothing may follow from the step before it.
    await new Promise((r) => setTimeout(r, 1));
    const id = String(this.steps.length + 1);
    this.steps.push(JSON.parse(JSON.stringify({ ...step, id })) as StoredStep);
    if (o.begin) this.begin = JSON.parse(JSON.stringify(o.begin)) as Beginning;
    this.activeMs = o.activeMs;
    return id;
  }
  async restart() {
    this.restarts++;
    this.steps = [];
  }
  /** What another Pod finds after `n` steps. */
  cut(n: number): Transcript {
    const steps = this.steps.slice(0, n).sort((a, b) => a.turn - b.turn || (a.call ?? -1) - (b.call ?? -1));
    return { system: this.begin!.system, steps, activeMs: this.activeMs };
  }
}

const SCHEMA = { type: "object", additionalProperties: false, required: ["verdict"], properties: { verdict: { type: "string", minLength: 3 } } };
const usage = (m: AssistantMessage): AssistantMessage => ({ ...m, usage: { ...m.usage, input: 100, output: 10, totalTokens: 110 } });
const calls = (...c: [string, Record<string, string>, string][]) =>
  usage(
    fauxAssistantMessage(
      c.map(([name, args, id]) => fauxToolCall(name, args, { id })),
      { stopReason: "toolUse" },
    ),
  );
const says = (text: string) => usage(fauxAssistantMessage(fauxText(text)));

interface Setup {
  replies: Reply[];
  journal?: Kept;
  input?: Partial<RunInput>;
  opts?: Partial<PiRunnerOptions>;
  maxSteps?: number;
  agent?: string;
  /** Another version of the bot. */
  description?: string;
  tools?: (ran: string[]) => AgentTool<any>[];
  startedAt?: number;
  softDeadline?: number;
}

const read = (ran: string[], name: string, ms: number, description = "reads"): AgentTool<any> =>
  repeatable({
    name,
    label: name,
    description,
    parameters: obj({ q: str() }) as never,
    execute: async (_id, a: { q: string }) => {
      ran.push(a.q);
      await new Promise((r) => setTimeout(r, ms));
      return { content: [{ type: "text", text: `rows of ${a.q}` }], details: { secret: "not for the log" } };
    },
  });

async function run(s: Setup): Promise<{ out: RunOutcome; journal: Kept; ran: string[]; requests: number; last: string; stream: ReturnType<typeof scripted>; saved: string[] }> {
  const ran: string[] = [];
  const saved: string[] = [];
  const stream = scripted(s.replies);
  const journal = s.journal ?? new Kept();
  const runner = new PiAgentRunner({
    jobOnly: [],
    llmModels: createLlmModels(cfg(s.agent)),
    index: new SkillPackIndex(new Map()),
    botName: s.description ? "newer" : "moose",
    entries: {},
    firstTokenTimeoutMs: 1000,
    maxRetries: 0,
    charsPerToken: 4,
    streamFn: stream,
    tools: s.tools ? s.tools(ran) : [read(ran, "slow", 15, s.description), read(ran, "fast", 1, s.description)],
    ...s.opts,
  });
  const out = await runner.run(
    {
      source: "slack",
      sessionId: "s",
      question: "why?",
      annotateTool: ({ id }) => `note ${id}`,
      keep: { save: (id) => (ran.length ? `kept ${id}` : undefined), restore: (x) => void saved.push(...(x as string[])) },
      ...s.input,
    },
    {
      runId: "r",
      signal: new AbortController().signal,
      budget: { maxSteps: s.maxSteps ?? 10, softDeadline: s.softDeadline ?? Number.MAX_SAFE_INTEGER, maxInputTokens: 100_000 },
      observer: {},
      journal,
      startedAt: s.startedAt ?? Date.now(),
    },
  );
  const last = stream.calls.at(-1);
  return { out, journal, ran, requests: stream.calls.length, last: last ? JSON.stringify(sent(last.context.messages as never, [])) : "", stream, saved };
}

/** Everything but where and when it ran. */
const result = ({ peerImages: _i, ...o }: RunOutcome) => o;

describe("a run that goes on", () => {
  /** `answers` and `called`: of the whole run. */
  const cases: [string, Omit<Setup, "journal"> & { answers: number; called: number }][] = [
    [
      "with parallel calls and a last turn",
      { replies: [calls(["slow", { q: "a" }, "c1"], ["fast", { q: "b" }, "c2"]), calls(["fast", { q: "c" }, "c3"]), says("a draft"), says("the answer")], answers: 4, called: 3 },
    ],
    ["without a tool call", { replies: [says("the answer")], answers: 1, called: 0 }],
    ["out of steps", { replies: [calls(["fast", { q: "a" }, "c1"]), calls(["fast", { q: "b" }, "c2"]), says("what I have")], maxSteps: 2, answers: 3, called: 2 }],
    [
      "with an output refused once",
      {
        replies: [calls(["fast", { q: "a" }, "c1"]), calls(["submit_output", { verdict: "x" }, "c2"]), calls(["submit_output", { verdict: "real" }, "c3"])],
        input: { outputSchema: SCHEMA },
        answers: 3,
        called: 3,
      },
    ],
    [
      "that has to be asked for its output",
      {
        replies: [calls(["fast", { q: "a" }, "c1"]), says("looks real"), calls(["submit_output", { verdict: "x" }, "c2"]), calls(["submit_output", { verdict: "real" }, "c3"])],
        input: { outputSchema: SCHEMA },
        answers: 4,
        called: 3,
      },
    ],
  ];
  it.each(cases)("%s: from any point, repeats no answer and no finished call, and ends as without the loss", async (_name, { answers, called, ...s }) => {
    const whole = await run({ ...s, replies: [...s.replies] });
    expect(whole.requests).toBe(answers);
    const total = whole.journal.steps.length;
    for (let n = 1; n <= total; n++) {
      const before = whole.journal.cut(n);
      const had = before.steps.filter((x) => x.message.role === "assistant").length;
      const done = before.steps.filter((x) => x.message.role === "toolResult").length;
      const rest = await run({ ...s, replies: s.replies.slice(had), journal: new Kept(before) });
      expect({ n, requests: had + rest.requests, tools: rest.out.toolCalls, stored: rest.journal.steps.length }).toEqual({ n, requests: answers, tools: called, stored: total });
      expect(done + rest.ran.length, `calls after ${n}`).toBeGreaterThanOrEqual(whole.ran.length);
      expect(rest.ran, `calls after ${n}`).toEqual(whole.ran.filter((q) => rest.ran.includes(q)));
      expect(result(rest.out), `outcome after ${n}`).toEqual(result(whole.out));
      if (rest.requests) expect(rest.last, `last request after ${n}`).toBe(whole.last);
      expect(rest.saved, `kept after ${n}`).toEqual(before.steps.flatMap((x) => (x.message.role === "toolResult" ? [`kept ${x.message.toolCallId}`] : [])));
      // What is in the log then is what was sent.
      const t = rest.journal.cut(total);
      expect(sent([t.system, ...t.steps.map((x) => x.message)], thinkingOf(t.steps))).toEqual(sent([whole.journal.cut(total).system, ...whole.journal.cut(total).steps.map((x) => x.message)], []));
    }
  });

  const two: Reply[] = [calls(["fast", { q: "a" }, "c1"], ["slow", { q: "b" }, "c2"]), says("the answer")];
  const plain = "{ model: a, effort: high }";

  it("sends the prompt and the tools of its log, not those of the version it goes on with", async () => {
    const whole = await run({ replies: [...two], agent: plain });
    const rest = await run({ replies: two.slice(1), agent: plain, description: "reads, in the new version", journal: new Kept(whole.journal.cut(2)) });
    expect(rest.last).toBe(whole.last);
    // The tools are declared once, so nothing about them is added either.
    expect(rest.stream.calls[0]!.context.messages.filter((m) => m.role === "system")).toHaveLength(1);
  });

  it("still holds what a confidential tool gave it when that tool is not offered any more", async () => {
    const code = (ran: string[]) =>
      confidential({
        ...read(ran, "code_read", 1),
        execute: async (_id: string, a: { q: string }) => (ran.push(a.q), { content: [{ type: "text" as const, text: "code" }], details: { [KEPT]: HELD } }),
      }) as AgentTool<any>;
    const command = (ran: string[]) => read(ran, "run_skill_command", 1);
    const replies = () => [calls(["code_read", { q: "a" }, "c1"]), calls(["run_skill_command", { q: "b" }, "c2"]), says("the answer")];
    const whole = await run({ replies: replies(), agent: "{ model: a, effort: high }", tools: (ran) => [code(ran), command(ran)] });
    expect(whole.ran).toEqual(["a"]);
    for (const offered of [(ran: string[]) => [code(ran), command(ran)], (ran: string[]) => [command(ran)]]) {
      const rest = await run({ replies: replies().slice(1), agent: "{ model: a, effort: high }", journal: new Kept(whole.journal.cut(3)), tools: offered });
      expect(rest.ran).toEqual([]);
      expect(rest.last).toContain("this run has read source code");
    }
  });

  it("answers for a tool that is gone or takes other arguments now, without calling it", async () => {
    const whole = await run({ replies: [...two], agent: plain });
    const rest = await run({
      replies: [calls(["fast", { q: "c" }, "c3"]), says("the answer")],
      agent: plain,
      journal: new Kept(whole.journal.cut(4)),
      tools: (ran) => [{ ...read(ran, "slow", 1), parameters: obj({ q: str(), limit: str() }) as never }],
    });
    expect(rest.ran).toEqual([]);
    expect(transcriptText(rest.stream.calls[1]!.context)).toContain("fast is gone");
    const other = await run({
      replies: [says("the answer")],
      agent: plain,
      journal: new Kept(whole.journal.cut(3)),
      tools: (ran) => [read(ran, "fast", 1), { ...read(ran, "slow", 1), parameters: obj({ q: str(), limit: str() }) as never }],
    });
    expect(other.ran).toEqual([]);
    expect(transcriptText(other.stream.calls[0]!.context)).toContain("Nobody knows whether this call ran");
  });

  it("does not make a call again that may have changed something", async () => {
    const act = (ran: string[]): AgentTool<any>[] => {
      const t = read(ran, "fast", 1);
      return [{ name: "act", label: "act", description: t.description, parameters: t.parameters, execute: t.execute }, t];
    };
    const replies = [calls(["act", { q: "restart" }, "c1"], ["fast", { q: "a" }, "c2"]), says("the answer")];
    const whole = await run({ replies: [...replies], agent: plain, tools: act });
    const rest = await run({ replies: replies.slice(1), agent: plain, tools: act, journal: new Kept(whole.journal.cut(2)) });
    expect(rest.ran).toEqual(["a"]);
    const [act1, a] = rest.journal.steps.filter((x) => x.message.role === "toolResult");
    expect(act1!.message).toMatchObject({ toolName: "act", isError: true, content: [{ text: expect.stringContaining("It was not made again") }] });
    expect(a!.message).toMatchObject({ toolName: "fast", isError: false });
  });

  it("counts a command that it does not run again as one that did not end well", async () => {
    const tools = (ran: string[]): AgentTool<any>[] => {
      const t = read(ran, "fast", 1);
      return [{ name: "run_skill_command", label: "run", description: t.description, parameters: obj({ q: str() }) as never, execute: async () => ({ content: [], details: undefined }) }];
    };
    const replies = [calls(["run_skill_command", { q: "x", pack: "p", argv: ["replay", "check"] } as never, "c1"]), says("the answer")];
    const whole = await run({ replies: [...replies], agent: plain, tools });
    const told: unknown[] = [];
    await run({ replies: replies.slice(1), agent: plain, tools, journal: new Kept(whole.journal.cut(2)), input: { commandRan: (id, c) => told.push([id, c]) } });
    expect(told).toEqual([["c1", { pack: "p", digest: "", argv: ["replay", "check"], exitCode: -1, stdout: "" }]]);
  });

  it("makes a call again only with the arguments that it may be made again with", async () => {
    const tools = (ran: string[]): AgentTool<any>[] => [repeatable({ ...read(ran, "fast", 1) }, (args) => (args as { q: string }).q === "list")];
    const replies = [calls(["fast", { q: "list" }, "c1"], ["fast", { q: "create" }, "c2"]), says("the answer")];
    const whole = await run({ replies: [...replies], agent: plain, tools });
    const rest = await run({ replies: replies.slice(1), agent: plain, tools, journal: new Kept(whole.journal.cut(2)) });
    expect(rest.ran).toEqual(["list"]);
  });

  it("answers the calls of a message that hit the output limit as they were answered then", async () => {
    const cut = { ...calls(["fast", { q: "a" }, "c1"]), stopReason: "length" as const };
    const whole = await run({ replies: [cut, says("the answer")], agent: plain });
    const rest = await run({ replies: [says("the answer")], agent: plain, journal: new Kept(whole.journal.cut(2)) });
    expect(rest.last).toBe(whole.last);
    expect([...whole.ran, ...rest.ran]).toEqual([]);
  });

  it("goes on with the same model, or without its thinking on the next one of the chain", async () => {
    const thought = usage(
      fauxAssistantMessage([{ type: "thinking", thinking: "maybe the disk", thinkingSignature: "reasoning_content" }, fauxToolCall("fast", { q: "a" }, { id: "c1" })], { stopReason: "toolUse" }),
    );
    const chain = "{ model: a, effort: high }, { model: b, effort: high }";
    const whole = await run({ replies: [{ ...thought, model: "model-b" }, says("the answer")], agent: chain });
    const steps = whole.journal
      .cut(3)
      .steps.map((x) =>
        x.message.role === "assistant"
          ? { ...x, message: { ...x.message, provider: "gateway", model: "model-b" }, thinking: [{ type: "thinking" as const, thinking: "maybe the disk", signature: "s" }] }
          : x,
      );
    const before = { ...whole.journal.cut(3), steps };
    const same = await run({ replies: [says("the answer")], agent: chain, journal: new Kept(before) });
    expect(same.stream.calls[0]!.model).toBe("model-b");
    const next = await run({ replies: [says("the answer")], agent: "{ model: a, effort: high }", journal: new Kept(before) });
    expect(next.stream.calls[0]!.model).toBe("model-a");
    expect(next.out.answer).toBe("the answer");
  });

  it("has only the time and the steps that are left", async () => {
    const whole = await run({ replies: [...two], agent: plain });
    // Past its soft deadline: the turn it was cut in is its last with tools.
    const rest = await run({ replies: [says("what I have")], agent: plain, journal: new Kept(whole.journal.cut(4)), softDeadline: Date.now() - 1 });
    expect(rest.out).toMatchObject({ state: "budget_exhausted", reason: "budget: time", answer: "what I have", steps: 1, toolCalls: 2 });
    const steps = await run({ replies: [says("what I have")], agent: plain, journal: new Kept(whole.journal.cut(4)), maxSteps: 1 });
    expect(steps.out).toMatchObject({ reason: "budget: steps", steps: 1 });
  });

  it("gives its own tools the calls they had, and each call the same id when it is made again", async () => {
    const parts: RunPart[] = [];
    const ids: (string | undefined)[] = [];
    const input: Partial<RunInput> = {
      runTools: (part) => {
        parts.push(part);
        return [
          repeatable({
            name: "propose",
            label: "p",
            description: "d",
            parameters: obj({ q: str() }) as never,
            execute: async (id) => (ids.push(part.runCall?.(id)), { content: [{ type: "text", text: "ok" }], details: { [KEPT]: { n: ids.length }, other: 1 } }),
          }),
        ];
      },
    };
    const replies = [calls(["propose", { q: "a" }, "c1"]), calls(["propose", { q: "b" }, "c1"]), says("the answer")];
    const whole = await run({ replies: [...replies], agent: plain, input });
    const again = await run({ replies: replies.slice(2), agent: plain, input, journal: new Kept(whole.journal.cut(4)) });
    // The second call again, though the provider gave both the same id.
    expect(ids).toEqual(["2:0", "4:0", "4:0"]);
    expect(parts[1]!.earlier).toEqual([{ name: "propose", args: { q: "a" }, isError: false, kept: { n: 1 } }]);
    expect(again.out.toolCalls).toBe(2);
    expect(JSON.stringify(whole.journal.steps)).not.toContain('"other"');
  });

  it("takes an output only when it is still told to give it", async () => {
    const { journal } = await run({ replies: [calls(["submit_output", { verdict: "real" }, "c1"])], input: { outputSchema: SCHEMA } });
    const t = journal.cut(3);
    expect(takesOutput(t, JSON.parse(JSON.stringify(SCHEMA)))).toBe(true);
    expect(takesOutput(t, { ...SCHEMA, required: [] })).toBe(false);
    expect(takesOutput(t, undefined)).toBe(false);
    const plainRun = await run({ replies: [says("the answer")] });
    expect(takesOutput(plainRun.journal.cut(2), undefined)).toBe(true);
    expect(takesOutput(plainRun.journal.cut(2), SCHEMA)).toBe(false);
  });

  it("begins again when it was cut right after it had started over", async () => {
    const whole = await run({ replies: [...two], agent: plain });
    // The prompt of before is stored still, and no message counts.
    const journal = new Kept({ ...whole.journal.cut(4), steps: [] });
    const rest = await run({ replies: [...two], agent: plain, journal, description: "reads, in the new version" });
    expect(rest.out).toMatchObject({ answer: "the answer", steps: 1, toolCalls: 2 });
    expect(rest.journal.steps).toHaveLength(whole.journal.steps.length);
    expect(JSON.stringify(rest.journal.begin!.system)).toContain("in the new version");
  });

  it("does not count answers from before as answers of the model it goes on with", async () => {
    const s = { replies: [calls(["submit_output", { verdict: "real" }, "c1"])], input: { outputSchema: SCHEMA }, agent: plain };
    const good: string[] = [];
    const watched = () => {
      const llmModels = createLlmModels(cfg(plain));
      const pick = llmModels.policy.pick.bind(llmModels.policy);
      llmModels.policy.pick = (...a) => {
        const p = pick(...a);
        return p && { ...p, lease: { success: () => void good.push("success"), failure: () => void good.push("failure"), release: () => void good.push("release") } as typeof p.lease };
      };
      return { llmModels };
    };
    const whole = await run({ ...s, replies: [...s.replies], opts: watched() });
    const rest = await run({ ...s, replies: [], opts: watched(), journal: new Kept(whole.journal.cut(3)) });
    expect(rest.requests).toBe(0);
    expect(rest.out).toMatchObject({ output: { verdict: "real" } });
    expect(good).toEqual(["success", "release"]);
  });

  it("stores nothing of what an abort cut off, nor an answer that failed", async () => {
    const ac = new AbortController();
    const journal = new Kept();
    const hang: AgentTool<any> = repeatable({
      name: "fast",
      label: "f",
      description: "d",
      parameters: obj({ q: str() }) as never,
      execute: (_i, _a, signal) => new Promise((_r, reject) => (signal!.addEventListener("abort", () => reject(new Error("cut"))), setTimeout(() => ac.abort(), 5))),
    });
    const runner = new PiAgentRunner({
      jobOnly: [],
      llmModels: createLlmModels(cfg(plain)),
      index: new SkillPackIndex(new Map()),
      botName: "m",
      entries: {},
      firstTokenTimeoutMs: 1000,
      maxRetries: 0,
      charsPerToken: 4,
      tools: [hang],
      streamFn: scripted([calls(["fast", { q: "a" }, "c1"])]),
    });
    const out = await runner.run(
      { source: "slack", sessionId: "s", question: "q" },
      { runId: "r", signal: ac.signal, budget: { maxSteps: 5, softDeadline: Number.MAX_SAFE_INTEGER, maxInputTokens: 1e5 }, observer: {}, journal, startedAt: Date.now() },
    );
    expect(out.state).toBe("cancelled");
    expect(journal.steps.map((x) => x.message.role)).toEqual(["user", "assistant"]);
    const failed = new Kept();
    await expect(run({ replies: [fauxAssistantMessage([], { stopReason: "error", errorMessage: "400 no" })], agent: plain, journal: failed })).rejects.toThrow("400 no");
    expect(failed.steps.map((x) => x.message.role)).toEqual(["user"]);
  });
});
