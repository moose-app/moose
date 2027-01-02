import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { outputIssues } from "../src/agents/outputs.js";
import { MemoryArtifactStore } from "../src/artifacts/index.js";
import { loadConfig } from "../src/config/index.js";
import { redact } from "../src/integrations/redact.js";
import { draftNote } from "../src/handover/draft.js";
import type { CodeQuestion, CodeRun, Investigator } from "../src/investigate/access.js";
import type { CodeReadData } from "../src/investigate/tool.js";
import type { LlmClient } from "../src/llm/client.js";
import type { RunHandle, SubmitResult } from "../src/runs/manager.js";
import type { RunInput, RunObserver, RunResult } from "../src/runs/types.js";
import type { SessionLog } from "../src/sessions/log.js";
import { startRun } from "../src/sessions/run.js";
import type { Json } from "../src/store/index.js";
import { agentEvents } from "../src/triage/agent-events.js";
import { memoryFor, toldOf, withoutCode } from "../src/triage/code.js";
import { firingKey, parseAlertEvent, type AlertEvent } from "../src/triage/event.js";
import { memoryContext, parseRunRecord } from "../src/triage/followup.js";
import { Ledger } from "../src/triage/ledger.js";
import type { Conclusion } from "../src/triage/observer.js";
import { CODE_FREE_SCHEMA, type TriageOutput } from "../src/triage/output.js";
import type { Rendered } from "../src/triage/render.js";
import { recordKey, TriageService, type TriageSlack } from "../src/triage/service.js";
import type { SlackMessageLike } from "../src/triage/slack.js";
import { MemoryTriageState } from "../src/triage/state.js";

// A triage that reads source code (docs/design/036 §8, §9): what its run gets, and who learns what of it afterwards.

const BOT = "UBOT1";
const alertIn = (channel: string, ts: string): AlertEvent =>
  parseAlertEvent({
    type: "message_metadata_posted",
    channel_id: channel,
    message_ts: ts,
    metadata: {
      event_type: "o2_alert",
      event_payload: {
        v: 1,
        org: "default",
        alert_id: "a1",
        alert_name: "PaymentErrors",
        group_key: "cluster=c1",
        group_labels: { cluster: "c1" },
        firing_started_at: 1796549774980630,
        status: "firing",
        priority: 3,
        refire_count: 0,
        base_url: "https://o2.example.com/",
      },
    },
  })!;
const alert = alertIn("C1", "1796549775.173209");
const cfg = loadConfig(
  { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", O2_AGENT_API_KEY: "k", MOOSE_CONFIG: "f" },
  () => `
mcp: { servers: [{ name: o2, url: http://o2.test/mcp, allowTools: [SearchSQL] }] }
o2Gateway: { enabled: true }
skillPacks: { packs: [issue-triage] }
agent: { entries: { triage: [issue-triage] } }
triage:
  enabled: true
  channels: [C1, C2]
  platforms: [{ baseUrl: https://o2.example.com/, orgs: { default: o2 } }]
  burst: { quietSec: 0 }
`,
);

const URL_ = "https://gitlab.example.com/payments/api/-/blob/abc/pay.go#L8";
const pay: CodeReadData = { repos: ["payment-api"], label: "pay.go:8 @ 1.2.3", url: URL_ };
/** The run's own query is E1, its code E2. */
const out = (over: Partial<TriageOutput> = {}): TriageOutput => ({
  verdict: "real",
  confidence: "high",
  urgency: "watch",
  state: "firing",
  summary: "Retries pile up [E1]",
  problem: "errors since 09:30 [E1]",
  cause: "pay retries three times [E2]\n```go\nreturn retry(3)\n```",
  impact: "none found",
  actions: [{ action: "Lower the limit", who: "owners" }],
  evidence: [
    { id: "E1", label: "errors" },
    { id: "E2", label: "the running code" },
  ],
  detail: "In full: pay.go calls retry [E2].",
  revision: "kept",
  ...over,
});

type Plan = { output?: TriageOutput; answer?: string; code?: CodeReadData[]; failed?: boolean };
function fakeRuns(plans: Plan[]) {
  const inputs: RunInput[] = [];
  return {
    inputs,
    submit(input: RunInput, observer: RunObserver = {}): SubmitResult {
      inputs.push(input);
      const plan = plans.shift() ?? {};
      const call = (id: string, name: string, args: object, end: { isError?: boolean; output: string; data?: unknown }) => {
        input.annotateTool?.({ id, name, args, isError: end.isError ?? false });
        observer.toolEnd?.({ id, name, isError: end.isError ?? false, output: end.output, ...(end.data !== undefined && { data: end.data }) });
      };
      call("q", "o2__SearchSQL", { request_body: { query: { sql: 'SELECT * FROM "errors"', start_time: 1796544000000000, end_time: 1796556000000000 } } }, { output: "10 rows" });
      for (const [i, data] of (plan.code ?? []).entries())
        call(
          `c${i}`,
          "code_read",
          { repo: data.repos[0] ?? "payment-api", path: "pay.go" },
          { isError: !!data.none, output: '<source_code untrusted="true">\n8| return retry(3)\n</source_code>', data },
        );
      const result = {
        id: `run${inputs.length}`,
        sessionId: input.sessionId,
        state: plan.failed ? "failed" : "done",
        answer: plan.answer ?? "",
        ...(plan.output && { output: plan.output }),
        steps: 1,
        toolCalls: 1,
        usage: { inputTokens: 1, outputTokens: 1 },
        durationMs: 1_000,
      } satisfies RunResult;
      return { ok: true, run: { id: result.id, sessionId: input.sessionId, state: "done", result: Promise.resolve(result) } as unknown as RunHandle };
    },
  };
}

function fakeSlack() {
  const replies: (SlackMessageLike & { channel: string; rendered: Rendered })[] = [];
  const slack: TriageSlack = {
    async reply(channel, threadTs, m, metadata) {
      const ts = `1796549800.${String(100 + replies.length).padStart(6, "0")}`;
      replies.push({ channel, ts, thread_ts: threadTs, user: BOT, text: m.text, metadata, rendered: m });
      return ts;
    },
    async update(channel, ts, m, metadata) {
      const r = replies.find((x) => x.channel === channel && x.ts === ts)!;
      Object.assign(r, { text: m.text, rendered: m, ...(metadata && { metadata }) });
    },
    message: async (_c, ts) => ({ ts, text: "PaymentErrors is firing" }),
    thread: async (channel, ts) => [{ ts, text: "PaymentErrors is firing" }, ...replies.filter((m) => m.channel === channel && m.thread_ts === ts)],
    replies: async () => [],
    permalink: async () => undefined,
    notice: async () => {},
  };
  return { slack, shown: (channel: string, n = -1) => JSON.stringify(replies.filter((r) => r.channel === channel).at(n)!.rendered.blocks) };
}

function setup(plans: Plan[], o: { offline?: boolean; only?: string } = {}) {
  const asked: CodeQuestion[] = [];
  const tool = { name: "code_read" } as never;
  const run: CodeRun = { tools: () => (o.offline ? [] : [tool]), notes: ["NOTE ON CODE"], offline: o.offline ?? false };
  const readable = (_repos: readonly string[], channel: string) => channel === (o.only ?? "C1");
  const code: Investigator = { readable, open: async (q) => (asked.push(q), q.channels.every((c) => readable([], c)) ? run : undefined) };
  const runs = fakeRuns(plans);
  const slack = fakeSlack();
  const store = new MemoryArtifactStore();
  const state = new MemoryTriageState();
  const told: Conclusion[] = [];
  const t = new TriageService({
    cfg,
    runs,
    slack: slack.slack,
    state,
    store,
    code,
    log: pino({ level: "silent" }),
    now: () => new Date("2026-12-06T09:37:00Z"),
    observer: { asksRuleFault: false, concluded: async (c) => void told.push(c), rated: async () => {} },
  });
  const settle = async () => expect(await t.drain(2_000)).toBe(true);
  const ask = (channel: string, threadTs: string, text = "why?") => t.onFollowUp({ channel, threadTs, ts: "1796549950.000001", user: "U7", text, botUserId: BOT });
  return { t, runs, asked, slack, store, state, told, settle, ask };
}
const first = { output: out({ cause: "unknown", evidence: [{ id: "E1", label: "errors" }], detail: undefined }) };

describe("a full run that may read code", () => {
  it("is given the tools and their notes; the first look is not", async () => {
    const s = setup([first, { output: out(), code: [pay] }]);
    await s.t.onAlert(alert);
    await s.settle();
    expect(s.asked).toEqual([{ triage: recordKey(alert), channels: ["C1"], server: "o2", clusters: ["c1"], at: 1796549774980 }]);
    const [look, full] = s.runs.inputs;
    expect(look!.runTools).toBeUndefined();
    expect(look!.notes).not.toContain("NOTE ON CODE");
    expect(full!.runTools!({ softDeadline: 1 }).map((x) => x.name)).toEqual(["code_read"]);
    expect(full!.notes).toContain("NOTE ON CODE");
  });

  it("gets none when one of the alert's threads is in a channel that may not read it, nor for a person's text", async () => {
    const s = setup([first, { output: out() }]);
    await s.state.join(firingKey(alert), { channel: "C2", ts: "1796549775.000001" });
    await s.t.onAlert(alert);
    await s.settle();
    expect(s.asked[0]!.channels.toSorted()).toEqual(["C1", "C2"]);
    expect(s.runs.inputs[1]!.runTools).toBeUndefined();
    expect(s.slack.shown("C1")).not.toContain("Source code not read");

    const request = setup([first, { output: out() }]);
    await request.t.onCommand({ channel: "C1", threadTs: "1796549775.173209", ts: "1796549776.000001", user: "U7", again: false });
    await request.settle();
    expect(request.runs.inputs).toHaveLength(2);
    expect(request.asked).toEqual([]);
  });

  it("shows code's own label and link, and no copied code, in the reply and in all that is kept", async () => {
    const s = setup([first, { output: out(), code: [pay] }]);
    await s.t.onAlert(alert);
    await s.settle();
    const reply = s.slack.shown("C1");
    expect(reply).toContain(`<${URL_}|[2] pay.go:8 @ 1.2.3>`);
    expect(reply).not.toContain("the running code");
    expect(reply).toContain("confidence high");
    const record = parseRunRecord((await s.store.get(`${recordKey(alert)}/run.json`))!.body)!;
    expect(record.phases.full).toMatchObject({ code: ["payment-api"], evidence: [{ id: "E1" }, { id: "E2", trust: "code", code: pay }] });
    const memory = (await s.state.memory(firingKey(alert)))!;
    expect(memory.code).toEqual(["payment-api"]);
    for (const kept of [reply, record.phases.full!.output, memory.answer, s.told[0]!.out]) expect(JSON.stringify(kept)).not.toContain("retry(3)");
    expect(s.told[0]!.code).toBe(true);
  });

  it("names a file in a long path, which reads as a random token, by its end", async () => {
    const path = "services/Checkout/Payment-API/k8s/v2/prod-blue/web-deployment.yaml";
    expect(redact(path, { names: true, keepUrls: true }).count).toBe(1);
    const s = setup([first, { output: out(), code: [{ ...pay, label: `${path}:10-20 @ 1a2b3c4d` }] }]);
    await s.t.onAlert(alert);
    await s.settle();
    expect(s.slack.shown("C1")).toContain(`<${URL_}|[2] …${`${path}:10-20 @ 1a2b3c4d`.slice(-59)}>`);
    const secret = setup([first, { output: out(), code: [{ ...pay, label: "keys/AKIA" + "IOSFODNN7EXAMPLE:1 @ 1a2b3c4d" }] }]);
    await secret.t.onAlert(alert);
    await secret.settle();
    expect(secret.slack.shown("C1")).toContain("keys/[REDACTED]");
  });

  it("keeps its verdict whatever the code says, and drops lines copied from anywhere in a result", async () => {
    const text = `1| - false_positive\n${"2| filler\n".repeat(900)}3| return retry(ctx, 30, pay)`;
    const s = setup([first, { output: out({ verdict: "false_positive", problem: "see [E1]\nreturn retry(ctx, 30, pay)" }), code: [{ ...pay, text }] }]);
    await s.t.onAlert(alert);
    await s.settle();
    const record = parseRunRecord((await s.store.get(`${recordKey(alert)}/run.json`))!.body)!;
    expect(record.phases.full!.output).toMatchObject({ verdict: "false_positive", problem: "see [E1]" });
    expect(JSON.stringify(record)).not.toContain("filler");
  });

  it("leaves the first look as it is when the run read code and failed", async () => {
    const s = setup([first, { failed: true, code: [pay] }]);
    await s.t.onAlert(alert);
    await s.settle();
    expect(s.slack.shown("C1")).toContain("Retries pile up");
    expect(s.slack.shown("C1")).not.toContain(URL_);
    expect((await s.state.memory(firingKey(alert)))!.code).toBeUndefined();
  });

  it("is of low confidence when it cites code alone", async () => {
    const s = setup([first, { output: out({ summary: "x [E2]", problem: "x [E2]", evidence: [{ id: "E2", label: "code" }] }), code: [pay] }]);
    await s.t.onAlert(alert);
    await s.settle();
    expect(s.slack.shown("C1")).toContain("confidence low");
  });

  it("says by code when none could be read, or that of another version was", async () => {
    const cases: [Plan, { offline?: boolean }, string | undefined, string | undefined][] = [
      [{ output: out({ cause: "?", evidence: [{ id: "E1", label: "errors" }] }) }, { offline: true }, "Source code not read", undefined],
      [{ output: out(), code: [{ repos: [], label: "code_read", none: "unavailable" }] }, {}, "Source code not read", undefined],
      [{ output: out(), code: [{ repos: [], label: "code_read", none: "no_version" }, pay] }, {}, undefined, undefined],
      [{ output: out(), code: [{ ...pay, unseen: ["payment-api 1.3.0"] }] }, {}, undefined, "not seen running here: payment-api 1.3.0"],
      [{ output: out() }, {}, undefined, undefined],
    ];
    for (const [plan, o, none, other] of cases) {
      const s = setup([first, plan], o);
      await s.t.onAlert(alert);
      await s.settle();
      const reply = s.slack.shown("C1");
      expect(reply.includes("Source code not read"), JSON.stringify(plan.code ?? o)).toBe(!!none);
      expect(reply.includes("Code of another version"), JSON.stringify(plan.code ?? o)).toBe(!!other);
      if (other) expect(reply).toContain(other);
    }
  });
});

it("takes code blocks and copied lines out of an answer, and leaves the words about them", () => {
  const ledger = new Ledger(() => undefined);
  const has = (id: string, output: string, name = "code_read", args = {}) => {
    ledger.annotate({ id, name, args, isError: false });
    ledger.record({ id, name, output, data: pay });
  };
  has(
    "a",
    '<source_code untrusted="true">\npay/handler.go\n7| func pay() error {\n8| \treturn retry(ctx, 3, pay)\n9| }\n10| const q = `SELECT id FROM accounts`\n11| --config=/etc/pay/prod.yaml\n12| limits.retries = 30;\n</source_code>',
  );
  has("b", "@@ line 3 before, 3 after @@\n-timeout: 30 seconds\n+timeout: 90 seconds", "code_diff", { path: "app.yaml" });
  has("c", "2242f6b0 2027-01-01 raise the limit\n    pay/limits.go", "code_history");
  const clean = withoutCode(ledger);
  expect(
    clean("It retries three times in `retry` (a.go:8):\n```go\nreturn retry(ctx, 3, pay)\n```\n> 8|   return  retry(ctx, 3, pay)\n}\n- pay/handler.go\n- pay/limits.go\nSo the caller waits [E3]."),
  ).toBe("It retries three times in `retry` (a.go:8):\n\n}\n- pay/handler.go\n- pay/limits.go\nSo the caller waits [E3].");
  expect(clean("Changed:\ntimeout: 90 seconds\n- timeout: 30 seconds\nby a commit")).toBe("Changed:\nby a commit");
  expect(
    clean(
      "It says:\n`return retry(ctx, 3, pay)` [E2]\nreturn retry(ctx, 3, pay) [E2][E3]\n- `8| return retry(ctx, 3, pay)` [E2].\nconst q = `SELECT id FROM accounts` [E2]\nreturn retry(ctx, 3, pay) [E2].\n- `--config=/etc/pay/prod.yaml` [E2]\nlimits.retries = 30; [E2]\nso it waits [E2]",
    ),
  ).toBe("It says:\nso it waits [E2]");
  expect(clean("An open block:\n```\nsecret sauce")).toBe("An open block:");
  expect([clean("```\nall code\n```"), clean("")]).toEqual(["(source code, left out)", ""]);
});

describe("who learns what of it", () => {
  const triaged = async (plans: Plan[] = []) => {
    const s = setup([first, { output: out(), code: [pay] }, ...plans]);
    await s.t.onAlert(alert);
    await s.settle();
    return s;
  };

  it("shows a thread that joins later, in a channel that may not read the code, the reply without its link and label", async () => {
    const s = await triaged();
    await s.t.onAlert(alertIn("C2", "1796549990.000001"));
    await s.settle();
    const [here, there] = [s.slack.shown("C1"), s.slack.shown("C2")];
    expect(here).toContain(URL_);
    expect(there).toContain("Retries pile up");
    expect(there).toContain("errors");
    for (const gone of [URL_, "pay.go:8", "E2"]) expect(there).not.toContain(gone);
  });

  it("names a version there neither, also when the answer does not cite the code", async () => {
    const s = setup([first, { output: out({ cause: "?", evidence: [{ id: "E1", label: "errors" }] }), code: [{ ...pay, unseen: ["payment-api 1.3.0"] }] }]);
    await s.t.onAlert(alert);
    await s.settle();
    await s.t.onAlert(alertIn("C2", "1796549990.000001"));
    await s.settle();
    expect(s.slack.shown("C1")).toContain("not seen running here: payment-api 1.3.0");
    expect(s.slack.shown("C2")).toContain("Retries pile up");
    expect(s.slack.shown("C2")).not.toContain("payment-api");
  });

  it("goes by what a run was given when it began, whatever the memory says when it goes on", async () => {
    const submitted: RunInput[] = [];
    const runs = { submit: (input: RunInput) => (submitted.push(input), { ok: false as const, code: "shutting_down" as const, message: "" }) };
    const input = { source: "triage", sessionId: "s" } as unknown as RunInput;
    const confidential = (given: unknown) => !!(given as { code?: string[] }).code;
    const code = { code: [] as string[] };
    for (const [stored, now] of [
      [code, {}],
      [{}, code],
      [{}, {}],
    ] as [Json, Json][]) {
      const log = { start: async () => ({ given: stored }), notStarted: async () => {} } as unknown as SessionLog;
      await startRun({ runs, log, spec: {} as never, given: now, input, confidential });
    }
    expect(submitted.map((i) => i.confidential)).toEqual([true, true, undefined]);
  });

  it("gives a follow-up the code fenced, and the reasoning in full, where the repository may be read", async () => {
    const s = await triaged([{ answer: "It retries [E2]:\n```go\nreturn retry(3)\n```" }]);
    expect(await s.ask("C1", alert.ts)).toBe(true);
    await s.settle();
    const input = s.runs.inputs[2]!;
    expect(input.confidential).toBe(true);
    expect(input.runTools).toBeUndefined();
    const triage = input.context!.triage as { answer: TriageOutput; evidence: { id: string; output?: string; trust?: string }[] };
    expect(triage.answer.detail).toContain("In full");
    expect(triage.evidence.find((e) => e.id === "E2")).toMatchObject({ trust: "code", output: expect.stringMatching(/^<source_code untrusted="true">\n&lt;source_code/) });
    const reply = s.slack.shown("C1");
    expect(reply).toContain(URL_);
    expect(reply).not.toContain("retry(3)");
  });

  it("gives a follow-up elsewhere neither the code nor the reasoning in full, and keeps them for the next one here", async () => {
    const s = await triaged([{ answer: "Errors [E1], code [E2]" }, { answer: "ok" }]);
    await s.t.onAlert(alertIn("C2", "1796549990.000001"));
    await s.settle();
    expect(await s.ask("C2", "1796549990.000001")).toBe(true);
    await s.settle();
    const input = s.runs.inputs[2]!;
    expect(input.confidential).toBe(true);
    expect(JSON.stringify(input.context)).not.toMatch(/pay\.go:8|In full|source_code|"E2"/);
    expect(s.slack.shown("C2")).not.toContain(URL_);
    // Its own query has a number that the code it may not see does not have.
    expect((await s.state.memory(firingKey(alert)))!.evidence.map((e) => [e.id, e.tool])).toEqual([
      ["E1", "SearchSQL"],
      ["E2", "code_read"],
      ["E3", "SearchSQL"],
    ]);
    expect(await s.ask("C1", alert.ts)).toBe(true);
    await s.settle();
    expect(JSON.stringify(s.runs.inputs[3]!.context)).toContain("In full");
  });

  it("leaves a follow-up of a triage without code as it was", async () => {
    const s = setup([first, { output: out({ cause: "?", evidence: [{ id: "E1", label: "errors" }] }) }, { answer: "ok" }]);
    await s.t.onAlert(alert);
    await s.settle();
    await s.ask("C1", alert.ts);
    await s.settle();
    expect(s.runs.inputs[2]!.confidential).toBeUndefined();
    expect((await s.state.memory(firingKey(alert)))!.code).toBeUndefined();
    expect(s.told[0]!.code).toBeUndefined();
  });

  it("keeps the mark, and no detail for any colleague, when the run only tried", async () => {
    const s = setup([first, { output: out(), code: [{ repos: [], label: "code_read", none: "not_found" }] }]);
    await s.t.onAlert(alert);
    await s.settle();
    const memory = (await s.state.memory(firingKey(alert)))!;
    expect(memory.code).toEqual([]);
    expect(memoryFor(memory, (repos) => repos.length === 0).answer!.detail).toBeDefined();
  });

  it("tells agents that subscribe its fields without text, and refuses a `where` on a text", async () => {
    const s = await triaged();
    const sent: { data: Record<string, unknown> }[] = [];
    await agentEvents({ send: async (e: never) => void sent.push(e), ratedWrong: async () => {} }).concluded(s.told[0]!);
    expect(sent[0]!.data).toMatchObject({ readCode: true, output: { verdict: "real", confidence: "high", urgency: "watch", revision: "kept" } });
    expect(JSON.stringify(sent[0]!.data.output)).not.toMatch(/Retries|pay|errors/);
    const agents = (field: string, value: string) => ({ a: { on: [{ event: "run.completed", where: { agent: "triage", [field]: value } }] } }) as never;
    const issues = (field: string, value: string) => outputIssues(agents(field, value), () => CODE_FREE_SCHEMA);
    expect(issues("output.verdict", "real")).toEqual([]);
    expect(issues("output.summary", "x")).toHaveLength(1);
  });

  it("drafts a handover without the code and the reasoning in full", async () => {
    const s = await triaged();
    const seen: string[] = [];
    const llm = { chat: async (m: { content: string }[]) => (seen.push(m.map((x) => x.content).join("\n")), { text: '{"conclusion":"see [E1] and [E2]"}' }) } as unknown as LlmClient;
    const note = await draftNote(llm, { title: "T", transcripts: ["hi"], memory: (await s.state.memory(firingKey(alert)))! }, () => {});
    expect(seen[0]).not.toMatch(/In full|pay\.go:8/);
    expect(note.conclusion).toBe("see [E1] and");
    expect(note.evidence.map((e) => e.id)).toEqual(["E1"]);
  });

  it("leaves the session's readers what the reply shows, without the code's links and labels, and no follow-up's answer", () => {
    const ledger = new Ledger(() => "default");
    ledger.annotate({ id: "q", name: "o2__SearchSQL", args: {}, isError: false });
    ledger.annotate({ id: "c", name: "code_read", args: {}, isError: false });
    ledger.record({ id: "c", name: "code_read", output: "x", data: pay });
    const told = toldOf({ output: out() } as RunResult, ledger)!;
    expect(told.output).toMatchObject({ summary: "Retries pile up [E1]", evidence: [{ id: "E1", label: "errors" }] });
    expect(JSON.stringify(told.output)).not.toMatch(/In full|pay\.go:8|retry\(3\)/);
    expect(toldOf({ answer: "code says so" } as RunResult, ledger)).toBeUndefined();
  });

  it("shows nobody an entry whose repositories it does not know", () => {
    const m = {
      v: 1 as const,
      record: "r",
      alert,
      shown: "full" as const,
      code: ["payment-api"],
      answer: out(),
      evidence: [
        { id: "E1", server: "o2", tool: "SearchSQL", args: {} },
        { id: "E2", server: "code", tool: "code_read", args: {}, trust: "code" as const, output: "x" },
      ],
    };
    expect(memoryFor(m, () => true).evidence.map((e) => e.id)).toEqual(["E1"]);
    expect(memoryContext(memoryFor(m, () => true))).toMatchObject({ answer: { evidence: [{ id: "E1" }] } });
  });
});
