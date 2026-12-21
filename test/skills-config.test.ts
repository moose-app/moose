import { pino } from "pino";
import { describe, expect, it, vi } from "vitest";
import { configWarnings, loadConfig } from "../src/config/index.js";
import { routerFor } from "./router-fakes.js";
import { allSkills, selectSkills, skillsFor } from "../src/skills/registry.js";
import type { Notifier, Task } from "../src/task.js";

const base = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y" };
const cfgFor = (env: Record<string, string> = {}, yaml = "") =>
  loadConfig({ ...base, ...(yaml && { NEOTAGS_CONFIG: "f" }), ...env }, () => yaml);
// allSkills needs the opshub config slice; the default (no baseUrl) registers opshub-ask as a skill object
// that skillsFor then leaves off, so tests that only look at names still see the four.
const names = (disabled: string[]) => selectSkills(allSkills(cfgFor()), disabled).map((s) => s.name);

describe("skills.disabled config", () => {
  it("defaults to nothing disabled", () => {
    expect(cfgFor().skills.disabled).toEqual([]);
  });

  it("reads the file, and the env var overrides it (comma-separated, blank clears)", () => {
    const yaml = "skills:\n  disabled: [kb-ask]\n";
    expect(cfgFor({}, yaml).skills.disabled).toEqual(["kb-ask"]);
    expect(cfgFor({ NEOTAGS_DISABLED_SKILLS: "kb-files, kb-ask" }, yaml).skills.disabled).toEqual(["kb-files", "kb-ask"]);
    expect(cfgFor({ NEOTAGS_DISABLED_SKILLS: "" }, yaml).skills.disabled).toEqual([]);
    expect(cfgFor({ NEOTAGS_DISABLED_SKILLS: "kb-ask" }).skills.disabled).toEqual(["kb-ask"]);
  });
});

describe("selectSkills", () => {
  it("keeps every skill by default and removes only the disabled ones", () => {
    expect(names([])).toEqual(["kb-collect", "kb-files", "kb-ask", "ticket-create", "opshub-ask"]);
    expect(names(["kb-ask"])).toEqual(["kb-collect", "kb-files", "ticket-create", "opshub-ask"]);
    expect(names(["kb-ask", "kb-files"])).toEqual(["kb-collect", "ticket-create", "opshub-ask"]);
  });

  it("fails at startup on a name that is not a skill, so a typo cannot leave one running", () => {
    expect(() => names(["kb-asc"])).toThrow(/unknown skill\(s\): kb-asc \(known: kb-collect, kb-files, kb-ask, ticket-create, opshub-ask\)/);
  });

  it("does not register opshub-ask without opshub.baseUrl (fail closed, not a stub)", () => {
    expect(skillsFor(cfgFor()).map((s) => s.name)).not.toContain("opshub-ask");
    const env = { OPSHUB_GATEWAY_ACCESS_KEY: "k", OPSHUB_GATEWAY_API_SECRET: "s" };
    const yaml = "opshub:\n  baseUrl: https://gw.example.test\n  appName: example-app\n";
    expect(skillsFor(cfgFor(env, yaml)).map((s) => s.name)).toContain("opshub-ask");
  });

  it("fails at startup when opshub.baseUrl is set without the gateway env secrets", () => {
    const yaml = "opshub:\n  baseUrl: https://gw.example.test\n  appName: example-app\n";
    expect(() => cfgFor({}, yaml)).toThrow(/missing required env var OPSHUB_GATEWAY_ACCESS_KEY/);
    expect(() => cfgFor({ OPSHUB_GATEWAY_ACCESS_KEY: "k" }, yaml)).toThrow(/missing required env var OPSHUB_GATEWAY_API_SECRET/);
  });

  it("rejects opshub.baseUrl without opshub.appName", () => {
    const yaml = "opshub:\n  baseUrl: https://gw.example.test\n";
    expect(() => cfgFor({}, yaml)).toThrow(/opshub.baseUrl needs opshub.appName/);
  });

  it("rejects a plain-http baseUrl unless opshub.allowInsecure is set, and warns when it is", () => {
    const env = { OPSHUB_GATEWAY_ACCESS_KEY: "k", OPSHUB_GATEWAY_API_SECRET: "s" };
    const yaml = "opshub:\n  baseUrl: http://gw.example.test\n  appName: example-app\n";
    expect(() => cfgFor(env, yaml)).toThrow(/opshub.baseUrl must be https unless opshub.allowInsecure is set/);
    const optIn = cfgFor(env, "opshub:\n  baseUrl: http://gw.example.test\n  appName: example-app\n  allowInsecure: true\n");
    expect(optIn.opshub.allowInsecure).toBe(true);
    expect(configWarnings(optIn)).toContain("opshub.allowInsecure is on: the gateway session token travels in cleartext");
    // https stays silent: no gate, no warning.
    const https = cfgFor(env, "opshub:\n  baseUrl: https://gw.example.test\n  appName: example-app\n");
    expect(https.opshub.allowInsecure).toBe(false);
    expect(configWarnings(https)).not.toContain("opshub.allowInsecure is on: the gateway session token travels in cleartext");
  });

  it("scheme-checks by URL protocol, so casing cannot skip it and only https passes", () => {
    const env = { OPSHUB_GATEWAY_ACCESS_KEY: "k", OPSHUB_GATEWAY_API_SECRET: "s" };
    // Uppercase and mixed-case http, and a non-http scheme, are all refused without the opt-in.
    expect(() => cfgFor(env, "opshub:\n  baseUrl: HTTP://gw.example.test\n  appName: example-app\n")).toThrow(/must be https unless opshub.allowInsecure/);
    expect(() => cfgFor(env, "opshub:\n  baseUrl: Http://gw.example.test\n  appName: example-app\n")).toThrow(/must be https unless opshub.allowInsecure/);
    expect(() => cfgFor(env, "opshub:\n  baseUrl: ftp://gw.example.test\n  appName: example-app\n")).toThrow(/must be https unless opshub.allowInsecure/);
    // The opt-in covers them (a test gateway behind plain http), and https of any casing passes untouched.
    expect(cfgFor(env, "opshub:\n  baseUrl: HTTP://gw.example.test\n  appName: example-app\n  allowInsecure: true\n").opshub.baseUrl).toBe("HTTP://gw.example.test");
    expect(cfgFor(env, "opshub:\n  baseUrl: HTTPS://gw.example.test\n  appName: example-app\n").opshub.allowInsecure).toBe(false);
  });

  it("reads opshub.label for the ephemeral footer, defaulting to undefined", () => {
    const env = { OPSHUB_GATEWAY_ACCESS_KEY: "k", OPSHUB_GATEWAY_API_SECRET: "s" };
    expect(cfgFor(env, "opshub:\n  baseUrl: https://gw.example.test\n  appName: example-app\n").opshub.label).toBeUndefined();
    expect(cfgFor(env, "opshub:\n  baseUrl: https://gw.example.test\n  appName: example-app\n  label: SandBox\n").opshub.label).toBe("SandBox");
  });
});

describe("router with kb-ask disabled", () => {
  const notifier = (sent: string[]): Notifier => ({ reply: vi.fn(async (_t, text) => void sent.push(text)), react: vi.fn() });
  const task: Task = { id: "e", source: "slack", actor: { id: "U1" }, text: "what's the max bandwidth of the SN5600?", reply: { kind: "slack", channel: "C1" } };
  const log = pino({ level: "silent" });

  it("does not offer kb-ask, drops the 'questions go to kb-ask' rule, and answers an unmatched question with the help text", async () => {
    const sent: string[] = [];
    const chat = vi.fn(async () => ({ text: JSON.stringify({ route: "none" }), usage: { promptTokens: 1, completionTokens: 1 } }));
    const router = routerFor({ botName: "moose", notifier: notifier(sent), llm: { chat }, log, context: () => undefined, skills: selectSkills(allSkills(cfgFor()), ["kb-ask"]) });
    await router.handle(task);
    const system = (chat.mock.calls[0] as unknown as [{ content: string }[]])[0][0]!.content;
    expect(system).not.toMatch(/kb-ask/);
    expect(system).not.toMatch(/no other route handles/);
    expect(sent[0]).toMatch(/not sure what you need/);
    expect(sent[0]).not.toMatch(/kb-ask/); // help text lists only what is registered
  });

  it("refuses to run a disabled skill even if the model names it", async () => {
    const sent: string[] = [];
    const chat = vi.fn(async () => ({ text: JSON.stringify({ route: "kb-ask" }), usage: { promptTokens: 1, completionTokens: 1 } }));
    const router = routerFor({ botName: "moose", notifier: notifier(sent), llm: { chat }, log, context: () => undefined, skills: selectSkills(allSkills(cfgFor()), ["kb-ask"]) });
    await router.handle(task);
    expect(sent[0]).toMatch(/not sure what you need/); // an unregistered name is "no skill", not an error
  });

  it("ignores button clicks for a disabled skill", async () => {
    const router = routerFor({ botName: "moose", notifier: notifier([]), llm: undefined, log, context: () => undefined, skills: selectSkills(allSkills(cfgFor()), ["kb-files"]) });
    expect(await router.handleAction("kb-files:undo", "x", { id: "U1" }, "C1")).toBeUndefined();
  });
});
