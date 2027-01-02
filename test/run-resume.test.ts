import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxText, fauxToolCall, type AssistantMessage } from "@earendil-works/pi-ai";
import { obj, str } from "@earendil-works/pi-schema";
import { beforeEach, describe, expect, it } from "vitest";
import { confidential, HELD, KEPT, repeatable, waits, type RunPart } from "../src/agent/parts.js";
import { loadConfig } from "../src/config/index.js";
import { createLlmModels } from "../src/llm/models.js";
import type { Beginning, RunJournal, Step, StoredStep, Transcript } from "../src/runs/journal.js";
import { PiAgentRunner, type PiRunnerOptions } from "../src/runs/pi-runner.js";
import { sent, takesOutput, thinkingOf } from "../src/runs/resume.js";
import type { RunInput, RunObserver, RunOutcome } from "../src/runs/types.js";
import { SkillPackIndex, type SkillPack } from "../src/skillpacks/index.js";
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
  waitUntil?: Date | undefined;
  waited?: { without: string[] };
  /** What is said while the run works, and after which message of it. */
  said: [turn: number, text: string][] = [];
  constructor(before?: Transcript) {
    if (before) {
      this.before = JSON.parse(JSON.stringify(before)) as Transcript;
      this.steps = [...this.before.steps];
      this.begin = { system: this.before.system, versions: this.before.versions };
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
  async added(turn: number, o: { activeMs: number }) {
    if (!this.said.length || this.said[0]![0] >= turn) return undefined;
    const message: Step["message"] = { role: "user", content: [{ type: "text", text: this.said.shift()![1] }], timestamp: 1 };
    await this.add({ message, turn }, o);
    return message;
  }
  async restart() {
    this.restarts++;
    this.steps = [];
  }
  /** What another Pod finds after `n` steps. */
  cut(n: number): Transcript {
    const steps = this.steps.slice(0, n).sort((a, b) => a.turn - b.turn || (a.call ?? -1) - (b.call ?? -1));
    return { system: this.begin!.system, steps, activeMs: this.activeMs, versions: this.begin!.versions };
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
  signal?: AbortSignal;
  observer?: RunObserver;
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
      signal: s.signal ?? new AbortController().signal,
      budget: { maxSteps: s.maxSteps ?? 10, softDeadline: s.softDeadline ?? Number.MAX_SAFE_INTEGER, maxInputTokens: 100_000 },
      observer: s.observer ?? {},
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

describe("a run that is given what is said meanwhile", () => {
  const plain = "{ model: a, effort: high }";
  const replies: Reply[] = [calls(["fast", { q: "a" }, "c1"]), calls(["fast", { q: "b" }, "c2"]), says("the answer")];
  const saying = (said: Kept["said"], before?: Transcript) => Object.assign(new Kept(before), { said: [...said] });
  const sentTo = (r: Awaited<ReturnType<typeof run>>) => r.stream.calls.map((c) => ["first thing", "second thing"].filter((t) => transcriptText(c.context).includes(t)).length);

  it("has it in its next request, and goes on from any point as without the loss", async () => {
    const said: Kept["said"] = [
      [2, "first thing"],
      [4, "second thing"],
    ];
    // Out of steps after the second turn: none is counted twice, and none left out.
    for (const maxSteps of [10, 2]) {
      const s = { agent: plain, maxSteps };
      const whole = await run({ ...s, replies: [...replies], journal: saying(said) });
      // The last turn has no tools to follow it up with.
      expect(sentTo(whole)).toEqual(maxSteps === 2 ? [0, 1, 1] : [0, 1, 2]);
      const total = whole.journal.steps.length;
      for (let n = 1; n <= total; n++) {
        const before = whole.journal.cut(n);
        const had = before.steps.filter((x) => x.message.role === "assistant").length;
        const left = said.slice(before.steps.filter((x) => x.message.role === "user" && JSON.stringify(x.message).includes("thing")).length);
        const rest = await run({ ...s, replies: replies.slice(had), journal: saying(left, before) });
        expect(result(rest.out), `outcome after ${n} of ${maxSteps}`).toEqual(result(whole.out));
        if (rest.requests) expect(rest.last, `last request after ${n} of ${maxSteps}`).toBe(whole.last);
        expect(rest.journal.steps).toHaveLength(total);
      }
    }
  });

  it("is not given it in its last turn, in another Pod either", async () => {
    const final: Reply[] = [calls(["fast", { q: "a" }, "c1"]), says("a draft"), says("the answer")];
    const whole = await run({ replies: [...final], journal: saying([]) });
    for (let n = 4; n <= whole.journal.steps.length; n++) {
      const before = whole.journal.cut(n);
      const late = saying([[0, "first thing"]], before);
      const had = before.steps.filter((x) => x.message.role === "assistant").length;
      const rest = await run({ replies: final.slice(had), journal: late });
      expect([rest.out.answer, late.said.length], `after ${n}`).toEqual(["the answer", 1]);
    }
  });

  it("is not kept from its answer by it, nor given it before its model has answered at all", async () => {
    const journal = saying([[0, "first thing"]]);
    const { out, requests } = await run({ agent: plain, replies: [says("the answer")], journal });
    expect([out.answer, requests, journal.said]).toEqual(["the answer", 1, [[0, "first thing"]]]);
    const rest = saying([[0, "first thing"]], journal.cut(1));
    await run({ agent: plain, replies: [says("the answer")], journal: rest });
    expect(rest.said).toHaveLength(1);
  });
});

describe("a run that waits", () => {
  const plain = "{ model: a, effort: high }";
  const LATER = new Date(Date.now() + 3_600_000);
  /** What has ended, by call id. */
  const over = new Map<string, string>();
  const ids: (string | undefined)[] = [];
  beforeEach(() => {
    over.clear();
    ids.length = 0;
  });
  const gate = (part: RunPart, parameters: unknown = obj({ q: str() })): AgentTool<any> =>
    repeatable({
      name: "gate",
      label: "g",
      description: "waits",
      parameters: parameters as never,
      execute: async (id: string) => {
        ids.push(part.runCall?.(id));
        const text = over.get(id);
        return text === undefined ? waits({ kind: "timer", id: `t-${id}` }) : { content: [{ type: "text" as const, text }], details: undefined };
      },
    });
  const input: Partial<RunInput> = { runTools: (part) => [gate(part)] };
  const may = (before?: Transcript, without: string[] = []) => {
    const k = new Kept(before);
    k.waitUntil = LATER;
    if (before) k.waited = { without };
    return k;
  };
  const all = (j: Kept) => j.cut(j.steps.length);
  const replies: Reply[] = [calls(["fast", { q: "a" }, "c1"], ["gate", { q: "x" }, "c2"]), calls(["fast", { q: "b" }, "c3"]), says("the answer")];
  const first = (o: Partial<Setup> = {}) => run({ replies: replies.slice(0, 1), agent: plain, input, journal: may(), ...o });

  it("ends its part once the other calls of the turn have ended, and goes on as if it had not waited", async () => {
    const ends: string[] = [];
    const opts = { now: () => 1_796_550_000_000 };
    const part = await first({ opts, observer: { toolEnd: (c) => void ends.push(c.id) } });
    expect(part.out).toMatchObject({ state: "waiting", answer: "", waits: [{ kind: "timer", id: "t-c2" }] });
    expect(part.requests).toBe(1);
    expect(part.journal.steps.map((x) => x.message.role)).toEqual(["user", "assistant", "toolResult"]);
    expect(ends).toEqual(["c1"]);
    over.set("c2", "it is time");
    const rest = await run({ replies: replies.slice(1), agent: plain, input, opts, journal: may(all(part.journal)) });
    const whole = await run({ replies: [...replies], agent: plain, input, opts, journal: may() });
    expect(rest.last).toBe(whole.last);
    expect(rest.last).toContain("it is time");
    expect([...part.ran, ...rest.ran]).toEqual(["a", "b"]);
    expect(result(rest.out)).toEqual(result(whole.out));
    expect(rest.out).toMatchObject({ steps: 2, toolCalls: 3 });
    expect(ids).toEqual(["2:1", "2:1", "2:1"]);
  });

  it("waits again, without asking the model, while that has not ended", async () => {
    const both = [calls(["gate", { q: "x" }, "c1"], ["gate", { q: "y" }, "c2"])];
    const part = await first({ replies: both });
    expect(part.out.waits).toEqual([
      { kind: "timer", id: "t-c1" },
      { kind: "timer", id: "t-c2" },
    ]);
    over.set("c1", "one");
    const again = await run({ replies: [], agent: plain, input, journal: may(all(part.journal)) });
    expect(again.out).toMatchObject({ state: "waiting", waits: [{ kind: "timer", id: "t-c2" }] });
    expect(again.requests).toBe(0);
    over.set("c2", "two");
    const rest = await run({ replies: [says("the answer")], agent: plain, input, journal: may(all(again.journal)) });
    expect(rest.out).toMatchObject({ state: "done", steps: 1, toolCalls: 2 });
    expect(rest.journal.steps.map((x) => x.message.role)).toEqual(["user", "assistant", "toolResult", "toolResult", "assistant"]);
  });

  it("counts its steps over all its waits", async () => {
    let journal = may();
    for (let n = 1; n <= 2; n++) {
      const part = await run({ replies: [calls(["gate", { q: "x" }, `w${n}`])], agent: plain, input, journal, maxSteps: 2 });
      expect(part.out.state).toBe("waiting");
      over.set(`w${n}`, "over");
      journal = may(all(part.journal));
    }
    const rest = await run({ replies: [says("what I have")], agent: plain, input, journal, maxSteps: 2 });
    expect(rest.out).toMatchObject({ state: "budget_exhausted", reason: "budget: steps", steps: 2, toolCalls: 2 });
  });

  const pack = (name: string): SkillPack => ({ name, description: name, body: "b", refs: new Map() });
  const packs = (...names: string[]) => ({ index: new SkillPackIndex(new Map(names.map((n) => [n, pack(n)]))) });
  const changed = (ran: string[], name: string) => ({ ...read(ran, name, 1), parameters: obj({ q: str(), limit: str() }) as never });
  it.each<[string, Partial<Setup>, string[]]>([
    ["a tool", { tools: (ran) => [read(ran, "slow", 1)] }, ["tool fast"]],
    ["the tool that it waits with", { input: { packs: ["p"] } }, ["tool gate"]],
    ["the arguments of the tool that it waits with", { input: { packs: ["p"], runTools: (part) => [gate(part, obj({ q: str(), limit: str() }))] } }, ["tool gate"]],
    ["a skill pack", { opts: packs() }, ["skill pack p"]],
    ["a skill pack of its input", { input: { ...input, packs: [] } }, ["skill pack p"]],
  ])("does nothing without %s, and goes on when that is back", async (_name, gone, missing) => {
    const s: Partial<Setup> = { input: { ...input, packs: ["p"] }, opts: packs("p") };
    const part = await first(s);
    over.set("c2", "over");
    ids.length = 0;
    const held: string[] = [];
    const llmModels = createLlmModels(cfg(plain));
    const pick = llmModels.policy.pick.bind(llmModels.policy);
    llmModels.policy.pick = (...a) => {
      const p = pick(...a);
      return p && { ...p, lease: { success: () => void held.push("success"), failure: () => void held.push("failure"), release: () => void held.push("release") } };
    };
    const without = await run({ replies: [], agent: plain, journal: may(all(part.journal)), ...s, ...gone, opts: { ...s.opts, ...gone.opts, llmModels } });
    expect(without.out).toMatchObject({ state: "waiting", missing });
    expect(without.out.waits).toBeUndefined();
    expect({ requests: without.requests, ran: without.ran, ids, stored: without.journal.steps.length, held }).toEqual({ requests: 0, ran: [], ids: [], stored: 3, held: ["release"] });
    const back = await run({ replies: replies.slice(1), agent: plain, ...s, journal: may(all(without.journal)) });
    expect(back.out).toMatchObject({ state: "done", answer: "the answer", steps: 2, toolCalls: 3 });
  });

  it("does not miss later what it had gone on without before it waited", async () => {
    const whole = await run({ replies: [calls(["slow", { q: "a" }, "c1"]), says("x")], agent: plain, input, journal: may() });
    // Its Pod was lost, and the next one has no `fast`.
    const lost = new Kept(whole.journal.cut(3));
    lost.waitUntil = LATER;
    const tools = (ran: string[]) => [read(ran, "slow", 1)];
    const waited = await run({ replies: [calls(["gate", { q: "x" }, "c2"])], agent: plain, input, journal: lost, tools });
    expect(waited.out).toMatchObject({ state: "waiting", without: ["tool fast"] });
    over.set("c2", "over");
    const rest = await run({ replies: [says("the answer")], agent: plain, input, journal: may(all(waited.journal), waited.out.without), tools });
    expect(rest.out).toMatchObject({ state: "done", answer: "the answer" });
    // What goes after that is missed still, and the rest is kept for the next look.
    const less = await run({ replies: [], agent: plain, input, journal: may(all(waited.journal), waited.out.without), tools: () => [] });
    expect(less.out).toMatchObject({ state: "waiting", missing: ["tool slow"], without: ["tool fast"] });
    // It was back, and is gone again while a call of it is open.
    const back = await run({ replies: [calls(["fast", { q: "z" }, "c5"]), says("x")], agent: plain, input, journal: may(all(waited.journal), waited.out.without) });
    const again = await run({ replies: [], agent: plain, input, journal: may(back.journal.cut(6), waited.out.without), tools });
    expect(again.out).toMatchObject({ state: "waiting", missing: ["tool fast"] });
  });

  it("goes on though another tool takes other arguments now", async () => {
    const part = await first();
    over.set("c2", "over");
    const rest = await run({ replies: [says("the answer")], agent: plain, input, journal: may(all(part.journal)), tools: (ran) => [changed(ran, "fast"), changed(ran, "slow")] });
    expect(rest.out).toMatchObject({ state: "done", answer: "the answer" });
  });

  it("waits for a model; a run that has not waited fails without one", async () => {
    const part = await first();
    const llmModels = createLlmModels(cfg(plain));
    llmModels.policy.pick = () => undefined;
    const rest = await run({ replies: [], agent: plain, input, journal: may(all(part.journal)), opts: { llmModels } });
    expect(rest.out).toMatchObject({ state: "waiting", missing: ["model"] });
    await expect(run({ replies: [], agent: plain, input, journal: new Kept(all(part.journal)), opts: { llmModels } })).rejects.toMatchObject({ kind: "model_unavailable" });
  });

  it("is told that it cannot wait once the log could not bring it back", async () => {
    const parts: RunPart[] = [];
    const journal = may();
    const add = journal.add.bind(journal);
    journal.add = async (step, o) => {
      if (step.message.role === "toolResult") journal.waitUntil = undefined;
      return add(step, o);
    };
    const out = await run({ replies: [replies[0]!, says("the answer")], agent: plain, input: { runTools: (part) => (parts.push(part), [gate(part)]) }, journal });
    // A tool that asks after that knows.
    expect(parts[0]!.waitUntil).toBeUndefined();
    expect(out.out).toMatchObject({ state: "done", answer: "the answer", steps: 1 });
    expect(transcriptText(out.stream.calls[1]!.context)).toContain("This cannot be waited for in this run");
  });

  it("is done when it gives its output beside a call that waits", async () => {
    const out = await run({ replies: [calls(["gate", { q: "x" }, "c1"], ["submit_output", { verdict: "real" }, "c2"])], agent: plain, input: { ...input, outputSchema: SCHEMA }, journal: may() });
    expect(out.out).toMatchObject({ state: "done", output: { verdict: "real" } });
  });

  it("does not wait when it is stopped as it begins to", async () => {
    const ac = new AbortController();
    const stopping: Partial<RunInput> = { runTools: (part) => [repeatable({ ...gate(part), execute: async (id: string) => (ac.abort(), waits({ kind: "timer", id })) })] };
    const out = await run({ replies: [calls(["gate", { q: "x" }, "c1"])], agent: plain, input: stopping, journal: may(), signal: ac.signal });
    expect(out.out.state).toBe("cancelled");
  });
});
