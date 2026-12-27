import { describe, expect, it } from "vitest";
import { QUOTE_CHARS, QUOTE_MARK, removeQuoted } from "../src/guardrails/quoted.js";

const logLine = "2026-12-27T10:00:00Z ERROR request failed for user 42 at https://library.example.com/items/7: upstream timeout after 3 retries";
const csv = "namespace,errors\npayments,41\nauth,9\nweb,7\ncatalog,3";
const quotedSource = "The shelf gives: read, borrow. Ask a librarian before you lend anything from the archive.";

describe("removeQuoted", () => {
  it("keeps a long name, which an answer needs, but not a line that starts with one", () => {
    const pod = "payments-gateway-worker-7d9f8b6c5d-x2x4z.payments";
    const source = JSON.stringify({ pod, log: `${pod} restarted by sam` });
    expect(removeQuoted(`\`${pod}\` has no data.`, [source])).toBe(`\`${pod}\` has no data.`);
    expect(removeQuoted(`Seen: ${pod} restarted by sam`, [source])).toBe(`Seen: ${QUOTE_MARK}`);
  });

  it("keeps labels, names, links and tables that a source has too", () => {
    const pod = "payments-gateway-worker-7d9f8b6c5d-x2x4z";
    const border = `+${"-".repeat(60)}+`;
    for (const [text, source] of [
      [`Pod: ${pod}`, JSON.stringify({ pod })],
      [`- ${pod}\n- ${pod}-canary`, `${pod}\n${pod}-canary`],
      ["Runbook: https://wiki.example.com/runbooks/payments/restart", JSON.stringify({ runbook: "https://wiki.example.com/runbooks/payments/restart" })],
      [`${border}\n| payments | 41 |\n${border}`, `${border}\n| name |\n${border}`],
      ["| a | b |\n| ----------------- | ----------------- |\n| x | 1 |", "| ----------------- | ----------------- |"],
    ] as const) {
      expect(removeQuoted(text, [source])).toBe(text);
    }
  });

  it("removes a copy that hides in a link's label, behind invisible characters or in JSON text", () => {
    const hidden = logLine.replace(/https:\S+/, "the item").replace(/.{11}/g, "$&\u200b");
    const plain = logLine.replace(/https:\S+/, "the item");
    for (const text of [`[${plain}](https://x.example.com)`, `[${plain}](x)`, hidden]) {
      expect(removeQuoted(text, [plain]).replace(/\u200b/g, ""), text).not.toContain("upstream timeout");
    }
    const nested = JSON.stringify(JSON.stringify({ log: 'line one says "stop"\n\tline two says go on with it' }));
    expect(removeQuoted('line one says "stop" line two says go on with it', [nested])).toBe(QUOTE_MARK);
  });

  it("leaves the words around a quote in a script without spaces", () => {
    const quote = "数据库连接在三十秒后超时因为网关没有回应请稍后再试或者联系值班同事处理这个问题谢谢大家的配合与支持";
    expect(removeQuoted(`日志里写着${quote}所以要重启`, [quote])).toBe(`日志里写着${QUOTE_MARK}所以要重启`);
  });

  it("takes no longer on text that repeats itself", () => {
    const started = performance.now();
    removeQuoted("-----------------+".repeat(220), ["-".repeat(480_000), "-----+".repeat(30_000)]);
    removeQuoted("0".repeat(4000), ["0".repeat(100_000), "a0".repeat(50_000)]);
    removeQuoted("a".repeat(40_000), ["a".repeat(500_000)]);
    removeQuoted("[a](https://".repeat(3000), ["\\".repeat(200_000), "[a](https://".repeat(10_000)]);
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it("removes a log line split over list items or a blockquote", () => {
    const line = "ERROR 10:00:00 db timeout user=sam ip=10.1.2.3 after 30s";
    for (const mark of ["- ", "> "]) {
      const out = removeQuoted(`It says:\n${mark}${line.slice(0, 18)}\n${mark}${line.slice(18)}`, [JSON.stringify({ log: line })]);
      expect(out, mark).not.toContain("user=sam");
      expect(out, mark).not.toContain("ERROR");
    }
  });

  it("removes a pasted log line, plain or in a code block", () => {
    const plain = `The log says:\n${logLine}\nThat is all.`;
    expect(removeQuoted(plain, [logLine])).toContain(QUOTE_MARK);
    expect(removeQuoted(plain, [logLine])).not.toContain("request failed for user 42");
    expect(removeQuoted(plain, [logLine])).toContain("That is all.");
    const fenced = `The log says:\n\`\`\`\n${logLine}\n\`\`\`\nThat is all.`;
    // The URL stays; every copied stretch around it goes.
    const out = removeQuoted(fenced, [logLine]);
    expect(out).toContain("https://library.example.com/items/7");
    expect(out).not.toContain("request failed for user 42");
    expect(out).not.toContain("upstream timeout after 3 retries");
  });

  it("removes a re-cased and re-wrapped copy of the log line", () => {
    const pasted = `The log says:\n  ${logLine.slice(0, 30).toUpperCase()}\n    ${logLine.slice(30).replace(" ", "\n    ")}\nEnd.`;
    const out = removeQuoted(pasted, [logLine]);
    expect(out).not.toContain("ERROR request failed");
    expect(out).not.toContain("upstream timeout");
    expect(out).toContain("End.");
  });

  it("removes a copy whose source is JSON-escaped, with an emoji", () => {
    const copied = 'The shelf check failed on "nice 👍 work": upstream timeout after 3 retries';
    const text = `The API returned: ${copied}\nThanks for asking.`;
    const source = JSON.stringify({ error: copied, note: "line\nbreak" });
    const out = removeQuoted(text, [source]);
    expect(out).not.toContain("upstream timeout");
    expect(out).not.toContain("nice");
    expect(out).toContain("The API returned");
    expect(out).toContain("Thanks for asking.");
    // No lone surrogate left behind by the cut.
    expect(/[\uD800-\uDFFF]/u.test(out.replace(/\p{Extended_Pictographic}/gu, ""))).toBe(false);
  });

  it("removes exactly QUOTE_CHARS original characters and keeps one fewer", () => {
    const token = "abcdefghijklmnopqrstuvwxyz0123456789ABCD";
    expect(token).toHaveLength(QUOTE_CHARS);
    const source = [`prefix ${token} suffix`, `prefix ${token.slice(0, QUOTE_CHARS - 1)} suffix`];
    expect(removeQuoted(`copy: ${token} end`, [source[0]!])).toBe(`copy: ${QUOTE_MARK} end`);
    expect(removeQuoted(`copy: ${token.slice(0, QUOTE_CHARS - 1)} end`, [source[1]!])).toBe(`copy: ${token.slice(0, QUOTE_CHARS - 1)} end`);
  });

  it("uses one mark for two separate quotes and keeps the words between them", () => {
    const second = quotedSource;
    const text = `First: ${second}\nBetween the quotes.\nThen: ${second}`;
    const out = removeQuoted(text, [second]);
    expect(out.match(new RegExp(QUOTE_MARK.replace(/[[\]]/g, "\\$&"), "g"))).toHaveLength(2);
    expect(out).toContain("First: [text removed]");
    expect(out).toContain("Between the quotes.");
    expect(out).not.toContain("Ask a librarian");
  });

  it("keeps a URL alone, and in the middle of a quote keeps it while removing both sides", () => {
    const url = "https://library.example.com/items/7";
    expect(removeQuoted(`See ${url} now`, [url, logLine])).toBe(`See ${url} now`);
    const out = removeQuoted(`Quote: ${logLine}\nDone.`, [logLine]);
    expect(out).toContain(url);
    expect(out).not.toContain("request failed for user 42");
    expect(out).not.toContain("upstream timeout after 3 retries");
    expect(out).toContain("Done.");
  });

  it("keeps a URL inside Slack and Markdown links", () => {
    const link = `<https://library.example.com/items/7|item 7>`;
    const md = `[item 7](https://library.example.com/items/7)`;
    const source = `see ${link} and ${md} for the failed request details from the upstream service`;
    const text = `${source} — copied`;
    const out = removeQuoted(text, [source]);
    expect(out).toContain(link);
    expect(out).toContain(md);
    expect(out).not.toContain("for the failed request details");
  });

  it("keeps counts summarized as a table from a CSV result", () => {
    const table = "| namespace | errors |\n| --- | --- |\n| payments | 41 |\n| auth | 9 |\n| web | 7 |\n| catalog | 3 |";
    expect(removeQuoted(table, [csv])).toBe(table);
  });

  it("keeps a paraphrase", () => {
    const text = "The payments namespace had the most errors (41), followed by auth with 9 and web with 7.";
    expect(removeQuoted(text, [csv, quotedSource])).toBe(text);
  });

  it("keeps text listed in keep (the asker's words, skill pack text)", () => {
    const question = "Why does the shelf give read and borrow to everyone?";
    const source = `${question} The shelf gives: read, borrow. Ask a librarian before you lend anything from the archive.`;
    const text = `${question} According to the API: Ask a librarian before you lend anything from the archive.`;
    const out = removeQuoted(text, [source], [question]);
    expect(out).toContain(question);
    expect(out).not.toContain("Ask a librarian before you lend");
  });

  it("returns the same string when there are no sources", () => {
    expect(removeQuoted(logLine, [])).toBe(logLine);
    expect(removeQuoted("", [logLine])).toBe("");
  });

  it("stays fast on a 10,000-character text against 3 MB of sources", () => {
    // Deterministic pseudo-random text: windows are mostly unique, like real API results.
    let seed = 123456789;
    const next = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };
    const chunk = (n: number) => {
      let s = "";
      for (let i = 0; i < n; i++) s += String.fromCharCode(97 + (next() % 26));
      return s;
    };
    const sources: string[] = [];
    let total = 0;
    for (let i = 0; total < 3_000_000; i++) {
      const row = `id=${i} name=${chunk(20)} payload=${chunk(200)} status=ok\n`;
      sources.push(row);
      total += row.length;
    }
    // A quote in the middle of the text must still be found.
    sources.push(`record=42 detail="${logLine}"`);
    const text = `${chunk(4000)}\n${logLine}\n${chunk(4000)}`;
    const started = performance.now();
    const out = removeQuoted(text, sources);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(3000);
    expect(out).not.toContain("request failed for user 42");
    expect(out).toContain(QUOTE_MARK);
  }, 30_000);
});
