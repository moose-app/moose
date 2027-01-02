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
  const routed = async (text: string) => {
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
    const task: Task = { id: "Ev1", source: "slack", actor: { id: "U1" }, text, reply: { kind: "slack", channel: "C1" } };
    await router.handle(task);
    expect(asked).toHaveLength(1);
    return asked[0]!;
  };

  it("is not in the router's LLM request", async () => {
    const asked = await routed(`why does ${token} fail?`);
    expect(asked).toContain("why does [REDACTED] fail?");
    expect(asked).not.toContain(token);
  });

  // The entry keeps a random string, so only the router's own redaction removes it here.
  it("has no random string of no known shape in the router's LLM request", async () => {
    const random = ["aB3dE6gH9j", "K2mN5pQ8sT", "1vW4yZ7cF0", "hL6xR9uIoM"].join("");
    expect(await routed(`why does ${random} fail?`)).toContain("why does [REDACTED] fail?");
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
    expect(entry("<https://o2.example.com/x?token=abc123def> and <https://o2.example.com/y?token=abc123def|the log>.")).toBe(
      "<https://o2.example.com/x?token=[REDACTED]> and <https://o2.example.com/y?token=[REDACTED]|the log>.",
    );
  });

  // Slack sends a typed `&`, `<` or `>` as an entity. Outside a query it may be part of a password.
  it("removes a password with characters that Slack escapes", () => {
    for (const typed of ["a&amp;cdefgh123", "abc&amp;defghi", "abc&lt;defghi", "abc&gt;defghi"]) {
      expect(entry(`password=${typed} next`)).toBe("password=[REDACTED] next");
    }
  });

  it("removes a form-body password with `#`, `|`, `<` or `>`", () => {
    for (const typed of ["P#ssw0rd99", "Summer#2026pass", "Summer|2026pass", "Summer&lt;2026pass", "Summer&gt;2026pass", "Summer<2026>pass"]) {
      expect(entry(`curl -d 'grant_type=password&amp;username=a&amp;password=${typed}' https://example.com`)).toBe(
        "curl -d 'grant_type=password&amp;username=a&amp;password=[REDACTED]' https://example.com",
      );
    }
  });

  it("ends a query value where the Slack link closes, whatever follows", () => {
    for (const after of ["\uff0c\u5e2e\u6211\u770b\u4e0b", "?", "!", "*", "_", "~", "-", "&gt;", "then"]) {
      for (const label of ["", "|view", "|Logs | prod", "|o2.example.com/x?token=abc123def"]) {
        const out = label.replace("abc123def", "[REDACTED]");
        expect(entry(`<https://o2.example.com/x?token=abc123def${label}>${after}`)).toBe(`<https://o2.example.com/x?token=[REDACTED]${out}>${after}`);
      }
    }
  });

  it("removes a form-body password with `>` or `|` before punctuation", () => {
    for (const typed of ["Summer<2026>!", "Summer<2026>.pass", "abcdef>*ghi", "abcdef|ghi>"]) {
      expect(entry(`curl -d 'a=1&password=${typed}' <https://example.com>`)).toBe("curl -d 'a=1&password=[REDACTED]' <https://example.com>");
    }
  });

  const shapes = [
    token,
    `ghp_${"a1B2".repeat(9)}`,
    `xoxb-${"1234567890-".repeat(2)}abc`,
    `AKIA${"ABCD2345".repeat(2)}`,
    `o2ut.${"a1B2".repeat(4)}.${"c3D4".repeat(4)}`,
    ["eyJ", "a1B2c3D4e5"].join("").concat(".", "f6G7h8I9j0", ".", "k1L2m3N4o5"),
  ];

  it("removes a token in Slack italics, at the entry and in full", () => {
    for (const secret of shapes) {
      for (const knownOnly of [true, false]) {
        const text = redact(`see _${secret}_ and *_${secret}_*.`, { knownOnly }).text;
        expect(text, secret).toMatch(/^see _\[REDACTED\]_? and \*_\[REDACTED\]_?\*\.$/);
      }
    }
  });

  it("leaves a token shape inside a longer name", () => {
    for (const text of [`build_${shapes[3]}`, `${shapes[3]}_id`, `my_${token}`, `x_${shapes[1]}`, "_ghp_short_ and _italic words_"]) {
      expect(entry(text)).toBe(text);
    }
  });

  it("removes a password written as inline code, at the entry and in full", () => {
    for (const knownOnly of [true, false]) {
      expect(redact("password: `hunter2-hunter2` ok", { knownOnly }).text).toBe("password: `[REDACTED]` ok");
      expect(redact("token=`abc123def`", { knownOnly }).text).toBe("token=`[REDACTED]`");
      // No complete interpolation inside its own backticks.
      expect(redact("password: `abc${defgh` and `${x}`", { knownOnly }).text).toBe("password: `[REDACTED]` and `${x}`");
      for (const text of [
        "the `password:` field",
        "set `token` = `x`",
        "const tokenKey = `${prefix}:${id}`;",
        "const token = `Bearer ${value}`;",
        "secretName = `moose-${name}-tls`",
        "password: `see the vault`",
      ]) {
        expect(redact(text, { knownOnly }).text).toBe(text);
      }
    }
  });

  it("redacts a title before it is cut", () => {
    const post = { type: "message", subtype: "bot_message", channel: "C1", ts: "1.1", bot_id: "B1", text: `${"x ".repeat(90)}${token}` };
    expect(parseAlertMessage(post)!.title).not.toContain("glpat-");
  });

  it("stays linear on long hostile text", () => {
    for (const unit of [
      "?token=",
      "?token=a&",
      "token=ab&",
      `?${"a".repeat(80)}token=`,
      "&amp;password=",
      "?token=a>",
      "?token=a|",
      "<https://a?token=abcdef",
      "?token=abcdef>",
      "<a:?token=abcdef|",
      "_glpat-",
      "-_ghp_",
      "__github_pat_",
      "_eyJ",
      "-_xoxb-",
      "password=`",
      "password=`${",
      "password=`a${{",
      "?token=abcdef|",
      "&token=ab>.?",
      "password=&amp;",
    ]) {
      const start = performance.now();
      entry(unit.repeat(Math.ceil(1_000_000 / unit.length)));
      expect(performance.now() - start, unit).toBeLessThan(2000);
    }
  });
});
