import { describe, expect, it } from "vitest";
import { answerBlocks } from "../src/router/slack-blocks.js";
import { markdownToMrkdwn, toMrkdwn } from "../src/integrations/mrkdwn.js";

type Block = { type: string; text?: { type: string; text: string }; rows?: { type: string; text: string }[][]; column_settings?: { is_wrapped: boolean }[] };

const table = (rows: string[][]) => rows.map((r) => r.map((text) => ({ type: "raw_text", text })));

describe("answerBlocks", () => {
  it("renders a GFM table as a Slack table block with raw_text cells and a wrapped header", () => {
    const blocks = answerBlocks("Here it is:\n\n| Service | State |\n| :-- | --: |\n| checkout | **healthy** |\n| `payments` | down |") as Block[];
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toEqual({ type: "section", text: { type: "mrkdwn", text: "Here it is:" } });
    expect(blocks[1]).toMatchObject({
      type: "table",
      rows: table([
        ["Service", "State"],
        ["checkout", "healthy"],
        ["payments", "down"],
      ]),
      column_settings: [{ is_wrapped: true }, { is_wrapped: true }],
    });
  });

  it("keeps mentions and URLs inside table cells as plain raw_text (no escaping, no link or mention parsing)", () => {
    const blocks = answerBlocks("| who | link |\n| --- | --- |\n| <!channel> <@U1> | https://evil.test/x |") as Block[];
    expect(blocks[0]!.rows).toEqual(
      table([
        ["who", "link"],
        ["<!channel> <@U1>", "https://evil.test/x"],
      ]),
    );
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
    expect(blocks[0]!.rows).toEqual(
      table([
        ["a", "b"],
        ["x | y", "too"],
        ["only", "-"],
      ]),
    );
  });

  it("keeps code spans and __ intact, strips only paired ** markers, and renders Markdown links as label (url)", () => {
    const cells = ["**bold**", "__name__", "`__init__`", "a__b", "src/**/*.ts", "[label](https://example.test/x)"];
    const answer = "| v |\n| --- |\n" + cells.map((c) => `| ${c} |`).join("\n");
    const blocks = answerBlocks(answer) as Block[];
    expect(blocks[0]!.rows!.slice(1).map((r) => r[0]!.text)).toEqual(["bold", "__name__", "__init__", "a__b", "src/**/*.ts", "label (https://example.test/x)"]);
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

  it("keeps mentions, links and code fences in a >20-column table inert in the code-block fallback", () => {
    const cols = 21;
    const wrap = (cells: string[]) => "| " + cells.join(" | ") + " |";
    const header = wrap(Array.from({ length: cols }, (_, i) => `c${i}`));
    const sep = wrap(Array.from({ length: cols }, () => "---"));
    const row = wrap(Array.from({ length: cols }, (_, i) => (i === 0 ? "<!channel> <@U1>" : i === 1 ? "<https://evil.test/|bank>" : i === 2 ? "```x```" : "v")));
    const blocks = answerBlocks(`${header}\n${sep}\n${row}`) as Block[];
    expect(blocks.every((b) => b.type === "section")).toBe(true);
    const all = blocks.map((b) => b.text!.text).join("\n");
    // Inside the code block: escaped angle brackets, no raw mention/link token, and no run of 3 backticks that could close the fence.
    expect(all).toContain("&lt;!channel&gt; &lt;@U1&gt;");
    expect(all).toContain("&lt;https://evil.test/|bank&gt;");
    expect(all).not.toContain("<!channel>");
    expect(all).not.toContain("<@U1>");
    expect(all).not.toContain("<https://evil.test/|bank>");
    for (const b of blocks) {
      const lines = b.text!.text.split("\n");
      expect(lines[0]).toBe("```");
      expect(lines.at(-1)).toBe("```");
      for (const inner of lines.slice(1, -1)) expect(inner).not.toMatch(/`{3,}/);
    }
  });

  it("defuses plain @here/@channel/@everyone in block text and the code-table path, only after a non-word char", () => {
    const answer = "Ping @here, @channel, @everyone; email foo@here and a@channel stay.";
    const plain = answerBlocks(answer) as Block[];
    expect(plain[0]!.text!.text).toBe("Ping @\u2060here, @\u2060channel, @\u2060everyone; email foo@here and a@channel stay.");
    // kb-ask's own converter is untouched.
    expect(markdownToMrkdwn(answer)).toBe(answer);
    // Code-table fallback path too.
    const wrap = (cells: string[]) => "| " + cells.join(" | ") + " |";
    const cols = 21;
    const wide = [wrap(Array.from({ length: cols }, (_, i) => `c${i}`)), wrap(Array.from({ length: cols }, () => "---")), wrap(Array.from({ length: cols }, (_, i) => (i === 0 ? "@here" : "v")))].join(
      "\n",
    );
    const code = answerBlocks(wide) as Block[];
    expect(code.map((b) => b.text!.text).join("")).toContain("@\u2060here");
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

  it("splits long text at 3,000 chars at line boundaries and caps total block text at 12,000 with a note", () => {
    const line = "a".repeat(1_000);
    const blocks = answerBlocks(Array.from({ length: 60 }, () => line).join("\n")) as Block[];
    expect(blocks.every((b) => b.type === "section" && b.text!.text.length <= 3_000)).toBe(true);
    expect(blocks.at(-1)).toEqual({ type: "section", text: { type: "mrkdwn", text: "…(answer truncated)" } });
    const total = blocks.reduce((n, b) => n + b.text!.text.length, 0);
    expect(total).toBeLessThanOrEqual(12_000);
    expect(blocks.length).toBeGreaterThan(1);
  });

  it("caps a message at 50 blocks even when the text is short", () => {
    const tables = Array.from({ length: 60 }, (_, i) => `| k${i} |\n| --- |\n| v${i} |`).join("\n\n");
    const blocks = answerBlocks(tables) as Block[];
    expect(blocks).toHaveLength(50);
    expect(blocks.slice(0, 49).every((b) => b.type === "table")).toBe(true);
    expect(blocks[49]).toEqual({ type: "section", text: { type: "mrkdwn", text: "…(answer truncated)" } });
  });

  it("renders a table whose header alone exceeds the 10,000 cell budget as escaped code blocks", () => {
    const big = "x".repeat(900);
    const first = "| a | b |\n| --- | --- |\n" + Array.from({ length: 11 }, () => `| ${big} | y |`).join("\n"); // 9,922
    const header = "| " + Array.from({ length: 2 }, () => "h".repeat(80)).join(" | ") + " |";
    const second = `${header}\n| --- | --- |\n| v | w |`;
    const blocks = answerBlocks(`${first}\n\n${second}`) as Block[];
    expect(blocks.filter((b) => b.type === "table")).toHaveLength(1);
    const code = blocks.slice(1).filter((b) => b.type === "section");
    expect(code.map((b) => b.text!.text).join("")).toContain(`| ${"h".repeat(80)} | ${"h".repeat(80)} |`);
    expect(code[0]!.text!.text.startsWith("```\n")).toBe(true);
  });

  it("closes and reopens a fence (same info string) when long code spans sections", () => {
    const body = Array.from({ length: 100 }, (_, i) => `line ${String(i).padStart(3, "0")} ${"x".repeat(24)}`);
    const blocks = answerBlocks("```ts\n" + body.join("\n") + "\n```") as Block[];
    expect(blocks.length).toBeGreaterThan(1);
    for (const b of blocks) {
      const t = b.text!.text;
      expect(t.length).toBeLessThanOrEqual(3_000);
      const lines = t.split("\n");
      expect(lines[0]).toBe("```ts");
      expect(lines.at(-1)).toBe("```");
    }
    const inner = blocks.flatMap((b) => b.text!.text.split("\n").slice(1, -1));
    expect(inner).toEqual(body);
  });

  it("does not convert a table inside an indented fence (e.g. in a list item)", () => {
    const answer = "1. Run this:\n\n    ```\n    | a | b |\n    | --- | --- |\n    | 1 | 2 |\n    ```";
    const blocks = answerBlocks(answer) as Block[];
    expect(blocks.every((b) => b.type === "section")).toBe(true);
    expect(JSON.stringify(blocks)).toContain("| a | b |");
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

  it("terminates on a near-3,000-char fence opener followed by text or an emoji, with well-formed bounded sections", () => {
    for (const tail of ["a", "😀"]) {
      for (const len of [2_990, 2_995, 3_000]) {
        const opener = "`".repeat(len);
        const blocks = answerBlocks(`${opener}\n${tail}\n${tail}`) as Block[];
        expect(blocks.length).toBeGreaterThan(0);
        for (const b of blocks) {
          const t = b.text!.text;
          expect(t.length).toBeLessThanOrEqual(3_000);
          expect(t).toMatch(/^(?:[\uD800-\uDBFF][\uDC00-\uDFFF]|[^\uD800-\uDFFF])*$/);
        }
        expect(blocks.map((b) => b.text!.text).join("\n")).toContain(tail);
      }
    }
    // Long info string (over 50 chars) reopens with the bare marker.
    const opener = "``` " + "i".repeat(100);
    const body = Array.from({ length: 200 }, () => "code line " + "x".repeat(30)).join("\n");
    const blocks = answerBlocks(opener + "\n" + body + "\n```") as Block[];
    for (const b of blocks) {
      const t = b.text!.text;
      expect(t.length).toBeLessThanOrEqual(3_000);
      if (b !== blocks[0]) expect(t.startsWith("```\n") || t.startsWith("```")).toBe(true);
    }
  });

  it("keeps prose and a partial table under the 12,000 total cap, with the rows note", () => {
    const prose = "p".repeat(2_500);
    const rows = Array.from({ length: 97 }, (_, i) => `| row-${String(i).padStart(3, "0")} | ${"v".repeat(100)} |`);
    const table = "| a | b |\n| --- | --- |\n" + rows.join("\n");
    const blocks = answerBlocks(`${prose}\n\n${table}`) as Block[];
    expect(blocks[0]!.text!.text).toBe(prose);
    const t = blocks.find((b) => b.type === "table")!;
    expect(t).toBeDefined();
    expect(t.rows!.length).toBeGreaterThan(1);
    expect(t.rows!.length).toBeLessThan(98);
    const note = blocks.find((b) => b.type === "section" && b.text!.text.includes("more rows not shown"));
    expect(note).toBeDefined();
    const total = blocks.reduce((n, b) => n + (b.type === "section" ? b.text!.text.length : b.rows!.reduce((m, r) => m + r.reduce((k, c) => k + c.text.length, 0), 0)), 0);
    expect(total).toBeLessThanOrEqual(12_000);
  });

  it("treats a single-line ```code``` span as inline code, not an open fence", () => {
    const answer = "```kubectl get pods```\nThen check:\n\n| a | b |\n| --- | --- |\n| 1 | 2 |";
    const blocks = answerBlocks(answer) as Block[];
    expect(blocks.some((b) => b.type === "table")).toBe(true);
    expect(blocks[0]!.text!.text).toBe("```kubectl get pods```\nThen check:");
  });

  it("does not throw when a hard split leaves exactly one code unit before a surrogate pair (prose, fence, code table)", () => {
    // Prose: ~2,998 chars then a >3,000-char line starting with an emoji.
    for (const prefix of [2_994, 2_995, 2_996, 2_997, 2_998, 2_999]) {
      const blocks = answerBlocks("p".repeat(prefix) + "\n" + "😀".repeat(2_000)) as Block[];
      for (const b of blocks) {
        expect(b.text!.text.length).toBeLessThanOrEqual(3_000);
        expect(b.text!.text).toMatch(/^(?:[\uD800-\uDBFF][\uDC00-\uDFFF]|[^\uD800-\uDFFF])*$/);
      }
    }
    // Fence: code line fills a reopened chunk to one unit of room, then an emoji line.
    for (const fill of [2_988, 2_989, 2_990, 2_991]) {
      const blocks = answerBlocks("```\n" + "a".repeat(fill) + "\n" + "😀".repeat(200) + "\n```") as Block[];
      for (const b of blocks) {
        expect(b.text!.text.length).toBeLessThanOrEqual(3_000);
        expect(b.text!.text).toMatch(/^(?:[\uD800-\uDBFF][\uDC00-\uDFFF]|[^\uD800-\uDFFF])*$/);
      }
    }
    // Code-table fallback: wide table with a row filling a code block to one unit of room, then an emoji row.
    const wrap = (cells: string[]) => "| " + cells.join(" | ") + " |";
    for (const fill of [2_960, 2_970, 2_975, 2_980, 2_985, 2_990]) {
      const header = wrap(Array.from({ length: 21 }, (_, i) => `c${i}`));
      const sep = wrap(Array.from({ length: 21 }, () => "---"));
      const heavy = wrap(Array.from({ length: 21 }, (_, i) => (i === 0 ? "a".repeat(fill) : "x")));
      const emoji = wrap(Array.from({ length: 21 }, (_, i) => (i === 0 ? "😀".repeat(200) : "y")));
      const blocks = answerBlocks(`${header}\n${sep}\n${heavy}\n${emoji}`) as Block[];
      for (const b of blocks) {
        expect(b.text!.text.length).toBeLessThanOrEqual(3_000);
        expect(b.text!.text).toMatch(/^(?:[\uD800-\uDBFF][\uDC00-\uDFFF]|[^\uD800-\uDFFF])*$/);
      }
    }
  });

  it("caps sections when the closing fence line is padded or the info string is long", () => {
    const padded = "```" + " ".repeat(2_990);
    const blocks = answerBlocks("```\n" + Array.from({ length: 120 }, (_, i) => `line ${i} ${"x".repeat(20)}`).join("\n") + `\n${padded}`) as Block[];
    for (const b of blocks) expect(b.text!.text.length).toBeLessThanOrEqual(3_000);
    const longInfo = "``` " + "i".repeat(100);
    const blocks2 = answerBlocks(`${longInfo}\n${Array.from({ length: 120 }, (_, i) => `line ${i} ${"x".repeat(20)}`).join("\n")}\n${padded}`) as Block[];
    for (const b of blocks2) expect(b.text!.text.length).toBeLessThanOrEqual(3_000);
  });

  it("keeps kb-ask's toMrkdwn slice unchanged while markdownToMrkdwn is unsliced", () => {
    const long = "x".repeat(5_000);
    expect(toMrkdwn(long)).toHaveLength(2_800);
    expect(markdownToMrkdwn(long)).toHaveLength(5_000);
  });
});
