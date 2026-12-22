import { markdownToMrkdwn } from "../skills/kb-ask/index.js";

/** Slack limits: a section's mrkdwn text, a table's rows and columns, cell characters across a message, and blocks. */
const MAX_SECTION_CHARS = 3_000;
const MAX_TABLE_ROWS = 100;
const MAX_TABLE_COLUMNS = 20;
const MAX_CELL_CHARS = 10_000;
const MAX_BLOCKS = 50;

/** Cut a string to `max` chars without splitting a surrogate pair; returns the cut length. */
function cutAt(s: string, max: number): number {
  let n = Math.min(max, s.length);
  if (n > 0 && n < s.length) {
    const c = s.charCodeAt(n - 1);
    if (c >= 0xd800 && c <= 0xdbff) n--;
  }
  return n;
}

/** A section's text chunks: `text` split at line boundaries (hard cut on an over-long line) within 3,000 chars. */
function sectionBlocks(text: string): unknown[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const blocks: unknown[] = [];
  let buf = "";
  const flush = () => {
    if (buf) blocks.push({ type: "section", text: { type: "mrkdwn", text: buf } });
    buf = "";
  };
  const append = (piece: string) => {
    buf = buf ? `${buf}\n${piece}` : piece;
  };
  for (const line of trimmed.split("\n")) {
    if (line.length <= MAX_SECTION_CHARS) {
      if (buf && buf.length + 1 + line.length > MAX_SECTION_CHARS) flush();
      append(line);
      continue;
    }
    // A single over-long line: fill the current section if there is room, then hard-cut within the cap.
    let rest = line;
    while (rest.length > 0) {
      const room = MAX_SECTION_CHARS - (buf ? buf.length + 1 : 0);
      if (room <= 0) {
        flush();
        continue;
      }
      const n = cutAt(rest, room);
      append(rest.slice(0, n));
      rest = rest.slice(n);
      if (rest.length > 0) flush();
    }
  }
  flush();
  return blocks;
}

/** A plain text segment rendered as escaped mrkdwn section blocks, with the same escaping as the non-table path. */
function textBlocks(text: string): unknown[] {
  return sectionBlocks(markdownToMrkdwn(text));
}

/** An over-wide table rendered as mrkdwn code blocks instead of a table block. */
function codeTableBlocks(lines: string[]): unknown[] {
  const blocks: unknown[] = [];
  const budget = MAX_SECTION_CHARS - "```\n\n```".length;
  let buf: string[] = [];
  let used = 0;
  const flush = () => {
    if (!buf.length) return;
    blocks.push({ type: "section", text: { type: "mrkdwn", text: "```\n" + buf.join("\n") + "\n```" } });
    buf = [];
    used = 0;
  };
  for (const line of lines) {
    let s = line;
    while (s.length > 0) {
      const sep = buf.length ? 1 : 0;
      const room = budget - used - sep;
      if (room <= 0) {
        flush();
        continue;
      }
      const n = cutAt(s, room);
      const piece = s.slice(0, n);
      buf.push(piece);
      used += sep + piece.length;
      s = s.slice(n);
      if (s.length > 0) flush();
    }
  }
  flush();
  return blocks;
}

/** Split a table row on unescaped pipes, trimming cells and dropping the optional outer pipes. */
function splitRow(line: string): string[] {
  const s = line.trim();
  const inner = s.startsWith("|") ? s.slice(1) : s;
  const end = inner.endsWith("|") && !inner.endsWith("\\|") ? inner.slice(0, -1) : inner;
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < end.length; i++) {
    const ch = end[i]!;
    if (ch === "\\" && end[i + 1] === "|") {
      cur += "\\|";
      i++;
    } else if (ch === "|") {
      cells.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

const isSeparator = (line: string): boolean => {
  const cells = splitRow(line);
  return cells.length > 0 && cells.every((c) => /^:?-+:?$/.test(c));
};

const isRow = (line: string): boolean => line.includes("|") && line.trim() !== "" && !fenceOpen(line);

/** Table cell text: trimmed, escaped pipes unescaped, Markdown emphasis and code markers stripped. */
const cleanCell = (cell: string): string => cell.replace(/\\\|/g, "|").replace(/\*\*|__|`/g, "").trim();

function fenceOpen(line: string): { char: string; len: number } | undefined {
  const m = /^ {0,3}(`{3,}|~{3,})/.exec(line);
  return m ? { char: m[1]![0]!, len: m[1]!.length } : undefined;
}

const fenceCloses = (line: string, fence: { char: string; len: number }): boolean => {
  const m = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
  return !!m && m[1]![0] === fence.char && m[1]!.length >= fence.len;
};

/**
 * Render an agent answer as Slack blocks: GFM tables (outside code fences) become `table` blocks with `raw_text`
 * cells, so Slack neither parses links nor recognizes mentions inside them; everything else stays escaped mrkdwn
 * section blocks (the existing conversion). Within Slack's limits: ≤3,000 chars per section, ≤100 rows and ≤20
 * columns per table (wider tables become code blocks), ≤10,000 cell chars across all tables (rows past the budget
 * dropped from the end, with a note), and ≤50 blocks (the tail dropped with a truncation note).
 */
export function answerBlocks(answer: string): unknown[] {
  const lines = answer.split("\n");
  const blocks: unknown[] = [];
  let cellChars = 0;
  let text: string[] = [];
  const flushText = () => {
    if (text.length) blocks.push(...textBlocks(text.join("\n")));
    text = [];
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const fence = fenceOpen(line);
    if (fence) {
      // A fenced code block is text, table-looking lines and all, until the matching closing fence (or the end).
      let j = i + 1;
      while (j < lines.length && !fenceCloses(lines[j]!, fence)) j++;
      const end = j < lines.length ? j + 1 : j;
      text.push(...lines.slice(i, end));
      i = end;
      continue;
    }
    const next = lines[i + 1];
    const header = next !== undefined && isRow(line) && next.includes("|") && isSeparator(next) ? splitRow(line) : undefined;
    if (!header || splitRow(next!).length !== header.length) {
      text.push(line);
      i++;
      continue;
    }
    // A GFM table: header, separator, then body rows until a blank or non-row line (or a fence).
    let j = i + 2;
    const body: string[][] = [];
    while (j < lines.length && isRow(lines[j]!)) {
      body.push(splitRow(lines[j]!));
      j++;
    }
    flushText();
    if (header.length > MAX_TABLE_COLUMNS) {
      // Too wide for a table block: keep the table as mrkdwn code blocks (Slack parses no links or mentions in a fence).
      blocks.push(...codeTableBlocks(lines.slice(i, j)));
      i = j;
      continue;
    }
    const cols = header.length;
    const fit = (cells: string[]) => Array.from({ length: cols }, (_, k) => cleanCell(cells[k] ?? ""));
    const cleanHeader = fit(header);
    cellChars += cleanHeader.reduce((n, c) => n + c.length, 0);
    const rows: string[][] = [cleanHeader];
    let complete = false;
    for (const raw of body) {
      const cells = fit(raw);
      const chars = cells.reduce((n, c) => n + c.length, 0);
      if (rows.length >= MAX_TABLE_ROWS || cellChars + chars > MAX_CELL_CHARS) {
        complete = true;
        break;
      }
      cellChars += chars;
      rows.push(cells);
    }
    // Rows dropped from the end: either over the row cap or over the message's cell-character budget.
    const dropped = complete ? body.length - (rows.length - 1) : 0;
    blocks.push({
      type: "table",
      rows: rows.map((cells) => cells.map((text) => ({ type: "raw_text", text }))),
      column_settings: Array.from({ length: cols }, () => ({ is_wrapped: true })),
    });
    if (dropped > 0) blocks.push({ type: "section", text: { type: "mrkdwn", text: `…(${dropped} more rows not shown)` } });
    i = j;
  }
  flushText();
  if (blocks.length > MAX_BLOCKS) {
    return [...blocks.slice(0, MAX_BLOCKS - 1), { type: "section", text: { type: "mrkdwn", text: "…(answer truncated)" } }];
  }
  return blocks;
}
