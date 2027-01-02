import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/index.js";
import { createSlack } from "../src/entries/slack.js";
import { redact } from "../src/integrations/redact.js";
import { markdownToMrkdwn, toMrkdwn } from "../src/integrations/mrkdwn.js";
import { slackReplySender, type ReplySlackApi } from "../src/replies/slack.js";
import { answerBlocks } from "../src/router/slack-blocks.js";
import type { Notifier } from "../src/task.js";

type Message = { text: string; blocks?: unknown[] };

const cfg = loadConfig({ SLACK_BOT_TOKEN: "xoxb-1", SLACK_SIGNING_SECRET: "y", MOOSE_CONFIG: "f" }, () => "slack:\n  port: 0\n");

/** What Slack gets on each way a reply goes out: queued, direct and ephemeral. */
async function posted(text: string, blocks?: unknown[]): Promise<Message[]> {
  const sent: Message[] = [];
  const post = async ({ text, blocks }: Message) => (sent.push({ text, ...(blocks && { blocks }) }), { ok: true, ts: "1.000001" });
  const api = { chat: { postMessage: post, getPermalink: async () => ({}) } } as unknown as ReplySlackApi;
  const body = { text, ...(blocks && { blocks }), keepLinks: true };
  await slackReplySender(api, pino({ level: "silent" })).send({ idempotencyKey: "k", target: { kind: "slack", team: "T1", channel: "C1" }, body } as never);

  let notifier: Notifier | undefined;
  const g = createSlack(cfg, pino({ level: "silent" }), (d) => ((notifier = d.notifier), {} as never));
  Object.assign(g.app.client.chat, { postMessage: post, postEphemeral: post });
  const t = { kind: "slack" as const, channel: "C1", threadTs: "100" };
  await notifier!.reply(t, text, blocks);
  await notifier!.ephemeral!(t, "U1", text, blocks);
  expect(sent).toHaveLength(3);
  return sent;
}

const SECRETS: [name: string, raw: string, secret: RegExp][] = [
  ["& in a password", "password=Pa&word123456", /word123456/],
  ["> in a password", "password=hunter>2secretvalue", /2secretvalue/],
  ["< in a password", "password: abc<defghijkl", /defghijkl/],
  ["an XML element", "<password>hunter2hunter2</password>", /hunter2/],
  ["an XML element with attributes", '<secret type="db">hunter2hunter2</secret>', /hunter2/],
  ["an XML attribute", '<add key="DbPassword" value="hunter2hunter2"/>', /hunter2/],
];

describe("a model's answer", () => {
  it.each(SECRETS)("loses %s on every way out", async (_, raw, secret) => {
    for (const answer of [raw, `| log |\n| --- |\n| ${raw} |`, `\`\`\`\n${raw}\n\`\`\``]) {
      for (const m of await posted(toMrkdwn(answer), answerBlocks(answer))) expect(JSON.stringify(m)).not.toMatch(secret);
    }
    expect(markdownToMrkdwn(raw)).not.toMatch(secret);
  });

  it("is redacted before a cut or a section split can part a secret", () => {
    const xml = "<password>hunter2hunter2</password>";
    const cut = toMrkdwn(`${"a ".repeat(1_385)}${xml}`);
    const blocks = answerBlocks(`${"a ".repeat(1_485)}${xml}`) as { text: { text: string } }[];
    expect(cut.length).toBeLessThanOrEqual(2_800);
    expect(blocks.length).toBe(2);
    for (const b of blocks) expect(b.text.text.length).toBeLessThanOrEqual(3_000);
    expect(cut + blocks.map((b) => b.text.text).join("")).not.toMatch(/hunter/);
  });

  it("keeps long rule names", async () => {
    const name = "NodePoolCRUDLatencyBudgetFastBurn";
    expect(toMrkdwn(name)).toBe(name);
    for (const m of await posted(name)) expect(m.text).toBe(name);
    expect(answerBlocks(name)).toEqual([{ type: "section", text: { type: "mrkdwn", text: name } }]);
  });

  it("keeps a placeholder to fill in", async () => {
    const answer = "export API_KEY=<your-api-key> --password=<password>. **token=<your-token>** secret=<your-secret>，然后重启 ?token=<your-token>&from=1";
    const shown = markdownToMrkdwn(answer);
    expect(shown).not.toContain("[REDACTED]");
    for (const m of await posted(toMrkdwn(answer), answerBlocks(answer))) {
      expect(m.text).toBe(shown);
      expect(m.blocks).toEqual([{ type: "section", text: { type: "mrkdwn", text: shown } }]);
    }
    for (const secret of ["password=<hunter2>hunter2", "password=<hunter2hunter2", "password=<Pa>&word123456", "password=<Pa>|word123456"]) expect(toMrkdwn(secret)).toBe("password=[REDACTED]");
    // Only an answer shows placeholders; a log's value stays redacted.
    expect(redact("password=<Zq8kfakepw>").text).toBe("password=[REDACTED]");
  });

  it("keeps its links", async () => {
    // Long and mixed, as an encoded query is: only a link may carry it.
    const answer = "see [logs](https://example.com/logs?a=1&b=q8Zr2LmX9vTn4KbW7yHc1JdF6sGp3aQe0RuY5iOx)";
    const text = answer.replace("&", "&amp;");
    for (const m of await posted(toMrkdwn(answer), answerBlocks(answer))) {
      expect(m.text).toBe(text);
      expect(m.blocks).toEqual([{ type: "section", text: { type: "mrkdwn", text } }]);
    }
  });
});

describe("a reply's last pass, queued or direct", () => {
  const TOKEN = `xoxb-${"1".repeat(12)}-${"a".repeat(24)}`;

  it("redacts text and blocks, and keeps links, ids and button values", async () => {
    const link = "<https://example.com/a?x=1&amp;y=2|open>";
    const button = { type: "button", action_id: "kb:undo", value: "token=aaaaaaaa", text: { type: "plain_text", text: TOKEN } };
    for (const m of await posted(`${link} ${TOKEN}`, [{ type: "actions", block_id: "password=abcdefgh", elements: [button] }])) {
      expect(m.text).toBe(`${link} [REDACTED]`);
      expect(m.blocks).toEqual([{ type: "actions", block_id: "password=abcdefgh", elements: [{ ...button, text: { type: "plain_text", text: "[REDACTED]" } }] }]);
    }
  });

  it("cuts a long text to Slack's limit and says so", async () => {
    for (const m of await posted("a ".repeat(30_000))) expect(m.text).toBe(`${"a ".repeat(19_000)}\n…`);
  });
});
