import { describe, expect, it } from "vitest";
import { answerBlocks } from "../src/router/slack-blocks.js";
import { markdownToMrkdwn, toMrkdwn } from "../src/skills/kb-ask/index.js";

type Block = { type: string; text?: { type: string; text: string }; rows?: { type: string; text: string }[][]; column_settings?: { is_wrapped: boolean }[] };

const table = (rows: string[][]) => rows.map((r) => r.map((text) => ({ type: "raw_text", text })));

describe("answerBlocks", () => {
  it("renders a GFM table as a Slack table block with raw_text cells and a wrapped header", () => {
    const blocks = answerBlocks("Here it is:\n\n| Service | State |\n| :-- | --: |\n| checkout | **healthy** |\n| `payments` | down |") as Block[];
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toEqual({ type: "section", text: { type: "mrkdwn", text: "Here it is:" } });
    expect(blocks[1]).toMatchObject({
      type: "table",
      rows: table([["Service", "State"], ["checkout", "healthy"], ["payments", "down"]]),
      column_settings: [{ is_wrapped: true }, { is_wrapped: true }],
    });
  });

  it("keeps mentions and URLs inside table cells as plain raw_text (no escaping, no link or mention parsing)", () => {
    const blocks = answerBlocks("| who | link |\n| --- | --- |\n| <!channel> <@U1> | https://evil.test/x |") as Block[];
    expect(blocks[0]!.rows).toEqual(table([["who", "link"], ["<!channel> <@U1>", "https://evil.test/x"]]));
    // Text outside the table still takes the escaped mrkdwn path.
    const mixed = answerBlocks("Ping <!channel> <@U1>\n\n| a |\n| - |\n| <!here> |") as Block[];
    expect(mixed[0]).toEqual({ type: "section", text: { type: "mrkdwn", text: "Ping &lt;!channel&gt; &lt;@U1&gt;" } });
    expect(mixed[1]!.rows).toEqual(table([["a"], ["<!here>"]]));
  });

  it("does not convert a table inside a fenced code block (backticks or tildes)", () => {
    const answer = "```\n| a | b |\n| --- | --- |\n| 1 | 2 |\n```\n\n~~~md\n|x|y|\n|-|-|\n|3|4|\n~~~";
    const blocks = answerBlocks(answer) as Block[];
    expect(blocks.every((b) => b.type === "section")).toBe(true);
    expect(JSON.stringify(blocks)).toContain("| a | b |");
    expect(JSON.stringify(blocks)).toContain("|3|4|");
  });

  it("does not treat an unclosed fence as a table, and closes nothing", () => {
    const blocks = answerBlocks("```\n| a | b |\n| --- | --- |\n| 1 | 2 |") as Block[];
    expect(blocks.every((b) => b.type === "section")).toBe(true);
  });

  it("pads and clips body rows to the header's column count and unescapes \\| inside cells", () => {
    const blocks = answerBlocks("| a | b |\n| --- | --- |\n| x \\| y | too | many |\n| only |") as Block[];
    expect(blocks[0]!.rows).toEqual(table([["a", "b"], ["x | y", "too"], ["only", ""]]));
  });

  it("keeps the header and first 99 rows of a >100-row table, with a note", () => {
    const rows = Array.from({ length: 150 }, (_, i) => `| service-${i} | ok |`);
    const blocks = answerBlocks("| service | state |\n| --- | --- |\n" + rows.join("\n")) as Block[];
    expect(blocks).toHaveLength(2);
    const block = blocks[0]!;
    expect(block.type).toBe("table");
    expect(block.rows).toHaveLength(100); // header + 99
    expect(block.rows![0]).toEqual(table([["service", "state"]])[0]);
    expect(block.rows![1]).toEqual(table([["service-0", "ok"]])[0]);
    expect(block.rows![99]).toEqual(table([["service-98", "ok"]])[0]);
    expect(blocks[1]).toEqual({ type: "section", text: { type: "mrkdwn", text: "…(51 more rows not shown)" } });
  });

  it("renders a >20-column table as mrkdwn code blocks instead of a table block", () => {
    const header = "| " + Array.from({ length: 21 }, (_, i) => `c${i}`).join(" | ") + " |";
    const sep = "| " + Array.from({ length: 21 }, () => "---").join(" | ") + " |";
    const row = "| " + Array.from({ length: 21 }, (_, i) => `v${i}`).join(" | ") + " |";
    const blocks = answerBlocks(`${header}\n${sep}\n${row}`) as Block[];
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.type).toBe("section");
    expect(blocks[0]!.text!.text.startsWith("```\n| c0 | c1 |")).toBe(true);
    expect(blocks[0]!.text!.text.endsWith("\n```")).toBe(true);
    expect(blocks[0]!.text!.text.length).toBeLessThanOrEqual(3_000);
  });

  it("drops rows past 10,000 cell chars across all tables in the message, with a note", () => {
    const big = "x".repeat(900);
    const first = "| a | b |\n| --- | --- |\n" + Array.from({ length: 11 }, () => `| ${big} | y |`).join("\n"); // 11 × 902 = 9,922
    const second = "| c |\n| --- |\n" + Array.from({ length: 5 }, (_, i) => `| ${String(i)}${big} |`).join("\n");
    const blocks = answerBlocks(`${first}\n\n${second}`) as Block[];
    const tables = blocks.filter((b) => b.type === "table");
    expect(tables).toHaveLength(2);
    const allChars = tables.flatMap((t) => t.rows!.flat().map((c) => c.text.length)).reduce((a, b) => a + b, 0);
    expect(allChars).toBeLessThanOrEqual(10_000);
    // First table fits (9,922); the second keeps header + no body row (903 would exceed), so all 5 dropped.
    expect(tables[0]!.rows).toHaveLength(12);
    expect(tables[1]!.rows).toHaveLength(1);
    const notes = blocks.filter((b) => b.type === "section" && b.text!.text.includes("more rows not shown"));
    expect(notes).toHaveLength(1);
    expect(notes[0]!.text!.text).toBe("…(5 more rows not shown)");
  });

  it("splits long text at 3,000 chars at line boundaries and caps the message at 50 blocks", () => {
    const line = "a".repeat(2_000);
    const blocks = answerBlocks(Array.from({ length: 60 }, () => line).join("\n")) as Block[];
    expect(blocks).toHaveLength(50);
    expect(blocks.every((b) => b.type === "section" && b.text!.text.length <= 3_000)).toBe(true);
    expect(blocks.slice(0, 49).every((b) => b.text!.text === line)).toBe(true);
    expect(blocks[49]).toEqual({ type: "section", text: { type: "mrkdwn", text: "…(answer truncated)" } });
  });

  it("hard-cuts a single over-long line without splitting a surrogate pair", () => {
    const line = "😀".repeat(2_000); // 4,000 UTF-16 units
    const blocks = answerBlocks(line) as Block[];
    expect(blocks).toHaveLength(2);
    for (const b of blocks) {
      const t = b.text!.text;
      expect(t.length).toBeLessThanOrEqual(3_000);
      expect(t).toBe(Array.from(t).join(""));
      expect(t).not.toContain("\uFFFD");
    }
    expect(blocks.map((b) => b.text!.text).join("")).toBe(line);
  });

  it("renders a table-less answer as escaped mrkdwn section blocks (same conversion as today, unsliced)", () => {
    const answer = "## Heading\n\n- item **one**\n- <!channel> ping";
    const blocks = answerBlocks(answer) as Block[];
    expect(blocks).toEqual([{ type: "section", text: { type: "mrkdwn", text: markdownToMrkdwn(answer) } }]);
    expect(blocks[0]!.text!.text).toBe("*Heading*\n\n• item *one*\n• &lt;!channel&gt; ping");
  });

  it("keeps kb-ask's toMrkdwn slice unchanged while markdownToMrkdwn is unsliced", () => {
    const long = "x".repeat(5_000);
    expect(toMrkdwn(long)).toHaveLength(2_800);
    expect(markdownToMrkdwn(long)).toHaveLength(5_000);
  });
});
