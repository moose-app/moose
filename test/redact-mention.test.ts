import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { redact } from "../src/integrations/redact.js";
import type { LlmClient } from "../src/llm/client.js";
import type { Task } from "../src/task.js";
import { routerFor } from "./router-fakes.js";

const token = `glpat-${"a1B2".repeat(6)}`;

describe("a secret typed into a mention", () => {
  it("is not in the router's LLM request", async () => {
    const asked: string[] = [];
    const llm = { chat: async (messages: unknown) => (asked.push(JSON.stringify(messages)), { text: '{"route":"none"}' }) } as unknown as LlmClient;
    const router = routerFor({
      botName: "moose",
      notifier: { reply: async () => {}, react: async () => {} },
      log: pino({ level: "silent" }),
      skills: [],
      context: () => undefined,
      llm,
    });
    const task: Task = { id: "Ev1", source: "slack", actor: { id: "U1" }, text: `why does ${token} fail?`, reply: { kind: "slack", channel: "C1" } };
    await router.handle(task);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("why does [REDACTED] fail?");
    expect(asked[0]).not.toContain(token);
  });

  // The entry redacts before a command reads the text, so what commands take must stay.
  it("leaves the arguments of commands as typed", () => {
    for (const text of [
      "identity link ABCDE23456",
      "identity link <@U0123456789> <mailto:someone@example.com|someone@example.com>",
      "resume 3f2b8c1a-9d4e-4a6b-8c2d-1e5f7a9b0c3d reason=done",
      "admission release adm_0123456789abcdef0123456789abcdef",
      "stop writes cluster=prod-1 service=checkout reason=deploy",
      "merge <https://example.slack.com/archives/C0123456789/p1700000000123456?thread_ts=1700000000.123456&amp;cid=C0123456789>",
      "handover <@U0123456789> team=platform",
    ]) {
      expect(redact(text, { keepUrls: true }).text).toBe(text);
    }
  });
});
