import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { redact } from "../src/integrations/redact.js";
import type { LlmClient } from "../src/llm/client.js";
import type { Task } from "../src/task.js";
import { parseAlertMessage } from "../src/triage/text.js";
import { parseCommand } from "../src/write-controls/commands.js";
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

});

describe("what the Slack entry removes", () => {
  const entry = (text: string) => redact(text, { knownOnly: true }).text;

  // Commands, code changes and notes are parsed from this text.
  it("leaves long arguments as typed", () => {
    for (const text of [
      "stop reason=INC-12345-checkout-latency-spike",
      "stop writes cluster=gke_my-project-123456_us-central1_prod",
      "resume 3f2b8c1a-9d4e-4a6b-8c2d-1e5f7a9b0c3d reason=Rollback-of-release-2024-11-finished",
      "add KAFKA_CONSUMER_GROUP=billing-export-v2-prod to the chart",
    ]) {
      expect(entry(text)).toBe(text);
    }
    expect(parseCommand(entry("stop writes cluster=gke_my-project-123456_us-central1_prod"))).toMatchObject({
      do: "stop",
      scope: { cluster: "gke_my-project-123456_us-central1_prod" },
    });
  });

  it("removes a secret of a known shape", () => {
    expect(entry(`use ${token} and password=hunter2-hunter2`)).toBe("use [REDACTED] and password=[REDACTED]");
  });

  it("keeps the rest of a link after a secret-named parameter", () => {
    for (const amp of ["&", "&amp;"]) {
      expect(entry(`<https://o2.example.com/web/logs?token=abc123def${amp}page_token=xyz987uvw${amp}org_identifier=prod|view>`)).toBe(
        `<https://o2.example.com/web/logs?token=[REDACTED]${amp}page_token=[REDACTED]${amp}org_identifier=prod|view>`,
      );
    }
    // Outside a query, `&` may be part of a password.
    expect(entry("password=abc&defghi")).toBe("password=[REDACTED]");
  });

  it("redacts a title before it is cut", () => {
    const post = { type: "message", subtype: "bot_message", channel: "C1", ts: "1.1", bot_id: "B1", text: `${"x ".repeat(90)}${token}` };
    expect(parseAlertMessage(post)!.title).not.toContain("glpat-");
  });

  it("stays linear on long hostile text", () => {
    for (const unit of ["?token=", "?token=a&", "token=ab&", `?${"a".repeat(80)}token=`, "&amp;password="]) {
      const start = performance.now();
      entry(unit.repeat(Math.ceil(1_000_000 / unit.length)));
      expect(performance.now() - start, unit).toBeLessThan(2000);
    }
  });
});
