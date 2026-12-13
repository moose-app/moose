import { readFileSync } from "node:fs";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { pino } from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Case } from "../src/admission/cases.js";
import { MemoryAdmissionCache } from "../src/admission/cache.js";
import { AdmissionCommands, parseAdmissionCommand } from "../src/admission/commands.js";
import { createDecide } from "../src/admission/decide.js";
import { fingerprint } from "../src/admission/fingerprint.js";
import { createAdmission } from "../src/admission/handler.js";
import { AdmissionMetrics } from "../src/admission/metrics.js";
import { AdmissionRequest } from "../src/admission/schema.js";
import { RedisAdmissionState } from "../src/admission/state.js";
import { loadConfig } from "../src/config/index.js";
import { DEFAULT_TRIGGERS, trigger } from "../src/router/routes.js";
import { startTelemetry } from "../src/telemetry/index.js";
import type { Notifier } from "../src/task.js";
import { routerFor } from "./router-fakes.js";

const exporter = new InMemorySpanExporter();
const telemetry = startTelemetry({ exporter })!;

const base = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_JOB_KEY: "j", O2_ADMISSION_KEY: "a" };
const cfgFor = (admission = "") => {
  const cfg = loadConfig({ ...base, NEOTAGS_CONFIG: "f" }, () => `jobsApi: { enabled: true, callers: { job: { keyFromEnv: MOOSE_JOB_KEY } } }\nadmission: { enabled: true${admission ? `, ${admission}` : ""} }\n`).admission;
  return { ...cfg, policy: { ...cfg.policy, holdout: { ratio: 0 } } };
};

const silent = { info: () => {}, warn: () => {} } as never;
const single = () => AdmissionRequest.parse(JSON.parse(readFileSync(new URL("./fixtures/admission/single-admit.request.json", import.meta.url), "utf8")));
// A known case makes the policy suppress this group.
const request = (): AdmissionRequest => {
  const r = single();
  return { ...r, alert: { ...r.alert, name: "Rule" }, groups: [{ ...r.groups[0]!, labels: { cluster: "c1" } }] };
};
const known: Case[] = [{ id: "k", status: "active", match: { alert: "Rule", labels: { cluster: "c1" } }, note: "Known noisy." }];
const history = { flaps: async () => undefined, firing: async () => undefined } as never;

function build(operators = ["UOP"]) {
  const cfg = cfgFor();
  const cache = new MemoryAdmissionCache();
  const state = new RedisAdmissionState(undefined, silent);
  const decide = createDecide({ cfg, history, state, cases: known, log: silent });
  const ask = createAdmission({ cfg, metrics: new AdmissionMetrics(), log: silent, decide, cache });
  const logs: object[] = [];
  const log = { info: (o: object, m: string) => logs.push({ ...o, m }), warn: () => {} } as never;
  const commands = new AdmissionCommands({ operators, cache, state, log });
  return { cache, state, commands, logs, ask: (req = request()) => ask(async () => req).then((r) => r.results[0]!) };
}

afterEach(() => vi.useRealTimers());

describe("command parsing and triggers", () => {
  const parse = parseAdmissionCommand;

  it("release: case-insensitive, trailing punctuation, backticks", () => {
    expect(parse("admission release adm_0a1b")).toEqual({ kind: "release", id: "adm_0a1b" });
    expect(parse("  Admission RELEASE `adm_0a1b`.  ")).toEqual({ kind: "release", id: "adm_0a1b" });
    expect(parse("admission release adm_0a1b!")).toEqual({ kind: "release", id: "adm_0a1b" });
  });

  it("off: rule name with optional duration, default 2 h", () => {
    expect(parse("admission off Disk Full")).toEqual({ kind: "off", rule: "Disk Full", sec: 7200 });
    expect(parse("Admission OFF Disk_Full 30m.")).toEqual({ kind: "off", rule: "Disk_Full", sec: 1800 });
    expect(parse("admission off `Disk Full` 3h")).toEqual({ kind: "off", rule: "Disk Full", sec: 10_800 });
    expect(parse("admission off Rule 24h")).toEqual({ kind: "off", rule: "Rule", sec: 86_400 });
  });

  it("on", () => {
    expect(parse("admission on Disk Full?")).toEqual({ kind: "on", rule: "Disk Full" });
  });

  it("refuses what it cannot read, over 24 h or zero", () => {
    expect(parse("admission release")).toMatchObject({ error: expect.any(String) });
    expect(parse("admission release nonsense")).toMatchObject({ error: expect.any(String) });
    expect(parse("admission off")).toMatchObject({ error: expect.any(String) });
    expect(parse("admission off Rule 25h")).toMatchObject({ error: expect.stringContaining("24") });
    expect(parse("admission off Rule 0m")).toMatchObject({ error: expect.any(String) });
    expect(parse("admission on")).toMatchObject({ error: expect.any(String) });
  });

  it("is not another request", () => {
    expect(parse("what is admission?")).toBeUndefined();
    expect(parse("admissions release adm_1")).toBeUndefined();
  });

  it("the route's triggers claim the commands and nothing else", () => {
    const triggers = DEFAULT_TRIGGERS.admission!.map(trigger);
    const hit = (t: string) => triggers.some((r) => r.test(t));
    for (const t of ["admission release adm_1", "Admission Off Rule 2h.", "ADMISSION ON Rule!", "admission release"]) expect(hit(t)).toBe(true);
    for (const t of ["what is admission", "please admission release adm_1", "admission status"]) expect(hit(t)).toBe(false);
  });
});

describe("release", () => {
  it("the next request for the fingerprint is admit/released", async () => {
    const t = build();
    const first = await t.ask();
    expect(first).toMatchObject({ verdict: "suppress", reason: "known_case" });
    const out = await t.commands.run({ kind: "release", id: first.id }, "UOP");
    expect(out).toContain("next evaluation");
    expect(await t.ask()).toMatchObject({ verdict: "admit", reason: "released" });
  });

  it("looks the fingerprint up from the id the decision was cached under, and drops the cached verdict", async () => {
    const t = build();
    const r = request();
    const first = await t.ask(r);
    const fp = fingerprint(r.org, r.alert.id, r.alert.updated_at, r.groups[0]!.labels);
    expect(await t.cache.fpOf(first.id)).toBe(fp);
    await t.commands.run({ kind: "release", id: first.id }, "UOP");
    expect(await t.cache.get(fp)).toBeUndefined();
    expect(await t.state.released(fp)).toBe(true);
  });

  it("an unknown or expired id changes nothing", async () => {
    const t = build();
    const out = await t.commands.run({ kind: "release", id: "adm_unknown" }, "UOP");
    expect(out).toMatch(/unknown or expired/);
  });

  it("the marker lasts 2 h", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-12-01T12:00:00Z"));
    const t = build();
    const r = request();
    const first = await t.ask(r);
    await t.commands.run({ kind: "release", id: first.id }, "UOP");
    vi.setSystemTime(Date.parse("2026-12-01T13:59:00Z"));
    expect(await t.ask(r)).toMatchObject({ reason: "released" });
    vi.setSystemTime(Date.parse("2026-12-01T14:00:01Z"));
    expect(await t.ask(r)).toMatchObject({ verdict: "suppress" });
  });
});

describe("off and on", () => {
  it("the rule is no longer suppressed until `on`", async () => {
    const t = build();
    expect(await t.ask()).toMatchObject({ verdict: "suppress" });
    expect(await t.commands.run({ kind: "off", rule: "Rule", sec: 7200 }, "UOP")).toContain("2h");
    expect((await t.ask()).verdict).not.toBe("suppress");
    expect(await t.commands.run({ kind: "on", rule: "Rule" }, "UOP")).toContain("back on");
    expect(await t.ask()).toMatchObject({ verdict: "suppress" });
  });

  it("expires at the given time", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-12-01T12:00:00Z"));
    const t = build();
    await t.commands.run({ kind: "off", rule: "Rule", sec: 1800 }, "UOP");
    vi.setSystemTime(Date.parse("2026-12-01T12:29:00Z"));
    expect((await t.ask()).verdict).not.toBe("suppress");
    vi.setSystemTime(Date.parse("2026-12-01T12:30:01Z"));
    expect(await t.ask()).toMatchObject({ verdict: "suppress" });
  });
});

describe("permission and audit", () => {
  it("a non-operator is refused and nothing changes", async () => {
    const t = build();
    const first = await t.ask();
    expect(await t.commands.run({ kind: "release", id: first.id }, "UNOPE")).toMatch(/permission/);
    expect(await t.commands.run({ kind: "off", rule: "Rule", sec: 7200 }, "UNOPE")).toMatch(/permission/);
    expect(await t.ask()).toMatchObject({ verdict: "suppress" });
    expect(t.logs).toContainEqual(expect.objectContaining({ m: "admission command", command: "off", target: "Rule", user: "UNOPE", result: "denied" }));
  });

  it("no operators configured: nobody may", async () => {
    const t = build([]);
    expect(await t.commands.run({ kind: "off", rule: "Rule", sec: 60 }, "UOP")).toMatch(/permission/);
  });

  it("a member of an operator user group may; a failed group lookup refuses", async () => {
    const t = build(["S123"]);
    const withGroups = (members: () => Promise<string[]>) => new AdmissionCommands({ operators: ["S123"], cache: t.cache, state: t.state, log: silent, groupMembers: members });
    expect(await withGroups(async () => ["UA", "UB"]).run({ kind: "on", rule: "Rule" }, "UB")).toContain("back on");
    expect(await withGroups(async () => ["UA"]).run({ kind: "on", rule: "Rule" }, "UB")).toMatch(/permission/);
    expect(await withGroups(async () => Promise.reject(new Error("boom"))).run({ kind: "on", rule: "Rule" }, "UB")).toMatch(/permission/);
  });

  it("logs one `admission command` line (command, target, user, result) and a span", async () => {
    exporter.reset();
    const t = build();
    await t.commands.run({ kind: "off", rule: "Rule", sec: 600 }, "UOP");
    expect(t.logs).toContainEqual(expect.objectContaining({ m: "admission command", command: "off", target: "Rule", user: "UOP", result: "ok" }));
    await telemetry.flush();
    const span = exporter.getFinishedSpans().find((s) => s.name === "admission command" && s.attributes["neotags.admission.command"] === "off");
    expect(span?.attributes).toMatchObject({ "neotags.admission.command": "off", "neotags.admission.target": "Rule", "user.id": "UOP", "neotags.admission.result": "ok" });
  });
});

describe("the route", () => {
  function setup(operators: string[]) {
    const t = build(operators);
    const ephemeral: { user: string; text: string }[] = [];
    const publicReplies: string[] = [];
    const notifier: Notifier = {
      reply: vi.fn(async (_t, text) => void publicReplies.push(text)),
      react: vi.fn(async () => {}),
      ephemeral: vi.fn(async (_t, user, text) => void ephemeral.push({ user, text })),
    };
    const chat = vi.fn(async () => ({ text: "", usage: { promptTokens: 1, completionTokens: 1 } }));
    const router = routerFor({ botName: "moose", notifier, log: pino({ level: "silent" }), skills: [], context: () => undefined, llm: { chat }, admission: () => t.commands });
    const task = (text: string, user = "UOP") => ({
      id: "e1", source: "slack" as const, actor: { id: user }, text, triggerTs: "2", reply: { kind: "slack" as const, channel: "C1", threadTs: "1" }, thread: { ts: "1" },
    });
    return { t, router, task, ephemeral, publicReplies, chat };
  }

  it("runs the commands without the LLM and answers only the sender", async () => {
    const s = setup(["UOP"]);
    const first = await s.t.ask();
    await s.router.handle(s.task(`Admission release ${first.id}.`));
    await s.router.handle(s.task("admission off Rule 1h"));
    await s.router.handle(s.task("admission on Rule"));
    expect(s.chat).not.toHaveBeenCalled();
    expect(s.publicReplies).toEqual([]);
    expect(s.ephemeral.map((e) => e.user)).toEqual(["UOP", "UOP", "UOP"]);
    expect(await s.t.ask()).toMatchObject({ reason: "released" });
  });

  it("refuses a non-operator with an ephemeral reply, still without the LLM", async () => {
    const s = setup(["UOP"]);
    await s.router.handle(s.task("admission off Rule", "UNOPE"));
    expect(s.chat).not.toHaveBeenCalled();
    expect(s.ephemeral).toEqual([{ user: "UNOPE", text: expect.stringMatching(/permission/) }]);
    expect(s.publicReplies).toEqual([]);
    expect(await s.t.ask()).toMatchObject({ verdict: "suppress" });
  });

  it("the model cannot pick it", async () => {
    const s = setup(["UOP"]);
    s.chat.mockResolvedValueOnce({ text: '{"route":"admission"}', usage: { promptTokens: 1, completionTokens: 1 } });
    await s.router.handle(s.task("please turn off the admission thing"));
    expect(s.ephemeral).toEqual([]);
  });
});

describe("config", () => {
  it("admission.operators defaults to nobody and takes user and group ids", () => {
    expect(cfgFor().operators).toEqual([]);
    expect(cfgFor("operators: [U01ABC, S02DEF]").operators).toEqual(["U01ABC", "S02DEF"]);
    expect(() => cfgFor("operators: [alice]")).toThrow();
  });
});
