import { markdownToMrkdwn } from "../skills/kb-ask/index.js";

/** Slack limits: a section's mrkdwn text, a table's rows and columns, cell characters across a message, total text, and blocks. */
const MAX_SECTION_CHARS = 3_000;
const MAX_TABLE_ROWS = 100;
const MAX_TABLE_COLUMNS = 20;
const MAX_CELL_CHARS = 10_000;
const MAX_TOTAL_CHARS = 12_000;
const MAX_BLOCKS = 50;
const TRUNCATION_NOTE = "…(answer truncated)";

interface SectionBlock {
  type: "section";
  text: { type: "mrkdwn"; text: string };
}

interface TableBlock {
  type: "table";
  rows: { type: "raw_text"; text: string }[][];
  column_settings: { is_wrapped: boolean }[];
}

type Block = SectionBlock | TableBlock;

interface Fence {
  char: string;
  len: number;
  /** The opening line, repeated when a long fenced block continues in the next section. */
  openLine: string;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Slack resolves plain @here/@channel/@everyone in block mrkdwn; a word joiner after @ keeps them literal. */
const defuseMentions = (s: string): string =>
  s.replace(/(?<![\p{L}\p{N}])@(here|channel|everyone)(?![\p{L}\p{N}])/giu, "@\u2060$1");

/** Cut a string to `max` chars without splitting a surrogate pair; returns the cut length. */
function cutAt(s: string, max: number): number {
  let n = Math.min(max, s.length);
  if (n > 0 && n < s.length) {
    const c = s.charCodeAt(n - 1);
    if (c >= 0xd800 && c <= 0xdbff) n--;
  }
  return n;
}

function fenceOpen(line: string): { char: string; len: number } | undefined {
  const m = /^\s*(`{3,}|~{3,})/.exec(line);
  return m ? { char: m[1]![0]!, len: m[1]!.length } : undefined;
}

const fenceCloses = (line: string, fence: { char: string; len: number }): boolean => {
  const m = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
  return !!m && m[1]![0] === fence.char && m[1]!.length >= fence.len;
};

/**
 * Section blocks for mrkdwn `text`, split at line boundaries within 3,000 chars (hard cut on an over-long line).
 * A fenced code block that spans sections is closed at the end of each and reopened (same opening line) in the next.
 */
function sectionBlocks(text: string): SectionBlock[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const blocks: SectionBlock[] = [];
  const pushBlock = (content: string) => {
    if (content) blocks.push({ type: "section", text: { type: "mrkdwn", text: content } });
  };
  let buf = "";
  let fence: Fence | undefined;

  /** Emit the current chunk; when inside a fence, close it and start the next chunk with the opening line. */
  const breakChunk = () => {
    if (!buf) return;
    if (fence) {
      pushBlock(`${buf}\n${fence.char.repeat(fence.len)}`);
      buf = fence.openLine;
    } else {
      pushBlock(buf);
      buf = "";
    }
  };

  for (const line of trimmed.split("\n")) {
    if (fence) {
      if (fenceCloses(line, fence)) {
        if (buf && buf.length + 1 + line.length > MAX_SECTION_CHARS) breakChunk();
        buf = buf ? `${buf}\n${line}` : line;
        fence = undefined;
        continue;
      }
      const reserve = 1 + fence.char.length * fence.len; // "\n" + closing marker
      const freshMax = MAX_SECTION_CHARS - fence.openLine.length - 1 - reserve;
      if (line.length <= freshMax) {
        if (buf && buf.length + 1 + line.length + reserve > MAX_SECTION_CHARS) breakChunk();
        buf = buf ? `${buf}\n${line}` : line;
        continue;
      }
      // A single over-long code line: hard-cut it within the space left after the closing marker.
      let rest = line;
      while (rest.length > 0) {
        const sep = buf ? 1 : 0;
        const room = MAX_SECTION_CHARS - buf.length - sep - reserve;
        if (room <= 0) {
          breakChunk();
          continue;
        }
        const n = cutAt(rest, room);
        buf = buf ? `${buf}\n${rest.slice(0, n)}` : rest.slice(0, n);
        rest = rest.slice(n);
        if (rest.length > 0) breakChunk();
      }
      continue;
    }
    const open = fenceOpen(line);
    const closeLen = open ? open.char.length * open.len : 0;
    if (open && line.length + 1 + closeLen <= MAX_SECTION_CHARS) {
      if (buf && buf.length + 1 + line.length + 1 + closeLen > MAX_SECTION_CHARS) {
        pushBlock(buf);
        buf = "";
      }
      buf = buf ? `${buf}\n${line}` : line;
      fence = { ...open, openLine: line };
      continue;
    }
    if (line.length <= MAX_SECTION_CHARS) {
      if (buf && buf.length + 1 + line.length > MAX_SECTION_CHARS) {
        pushBlock(buf);
        buf = "";
      }
      buf = buf ? `${buf}\n${line}` : line;
      continue;
    }
    let rest = line;
    while (rest.length > 0) {
      const sep = buf ? 1 : 0;
      const room = MAX_SECTION_CHARS - buf.length - sep;
      if (room <= 0) {
        pushBlock(buf);
        buf = "";
        continue;
      }
      const n = cutAt(rest, room);
      buf = buf ? `${buf}\n${rest.slice(0, n)}` : rest.slice(0, n);
      rest = rest.slice(n);
      if (rest.length > 0) {
        pushBlock(buf);
        buf = "";
      }
    }
  }
  if (fence) pushBlock(`${buf}\n${fence.char.repeat(fence.len)}`);
  else pushBlock(buf);
  return blocks;
}

/** A plain text segment rendered as escaped mrkdwn section blocks, with the same escaping as the non-table path. */
function textBlocks(text: string): SectionBlock[] {
  return sectionBlocks(defuseMentions(markdownToMrkdwn(text)));
}

/** Break runs of 3+ backticks (with U+200B) so content can never close a code block. */
const breakFenceRuns = (s: string): string => s.replace(/`{3,}/g, (run) => Array.from(run).join("\u200B"));

/** An over-wide (or over-budget) table rendered as escaped mrkdwn code blocks instead of a table block. */
function codeTableBlocks(lines: string[]): SectionBlock[] {
  const blocks: SectionBlock[] = [];
  const budget = MAX_SECTION_CHARS - "```\n\n```".length;
  let buf: string[] = [];
  let used = 0;
  const flush = () => {
    if (!buf.length) return;
    blocks.push({ type: "section", text: { type: "mrkdwn", text: "```\n" + buf.join("\n") + "\n```" } });
    buf = [];
    used = 0;
  };
  for (const raw of lines) {
    const line = breakFenceRuns(defuseMentions(esc(raw)));
    if (line.length === 0) {
      const sep = buf.length ? 1 : 0;
      if (used + sep > budget) flush();
      buf.push("");
      used += buf.length > 1 ? 1 : 0;
      continue;
    }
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

/** Cell text outside code spans: `[label](url)` becomes `label (url)`, paired `**bold**` loses its markers. */
const cleanPlainCell = (s: string): string =>
  s.replace(/\[([^\]]*)\]\(([^)]+)\)/g, "$1 ($2)").replace(/\*\*(.+?)\*\*/g, "$1");

/**
 * Table cell text: trimmed, escaped pipes unescaped; a matched backtick code span keeps its contents exactly and
 * loses only the surrounding backticks; paired `**…**` loses its markers; `__` is left alone. Slack rejects empty
 * `raw_text`, so an empty cell becomes "-".
 */
function cleanCell(cell: string): string {
  const s = cell.replace(/\\\|/g, "|");
  let out = "";
  let plain = "";
  const flushPlain = () => {
    out += cleanPlainCell(plain);
    plain = "";
  };
  let i = 0;
  while (i < s.length) {
    if (s[i] !== "`") {
      plain += s[i];
      i++;
      continue;
    }
    let n = 0;
    while (i + n < s.length && s[i + n] === "`") n++;
    let close = -1;
    let j = i + n;
    while (j < s.length) {
      if (s[j] !== "`") {
        j++;
        continue;
      }
      let m = 0;
      while (j + m < s.length && s[j + m] === "`") m++;
      if (m === n) {
        close = j;
        break;
      }
      j += m;
    }
    if (close === -1) {
      plain += s.slice(i, i + n);
      i += n;
      continue;
    }
    flushPlain();
    out += s.slice(i + n, close);
    i = close + n;
  }
  flushPlain();
  const cleaned = out.trim();
  return cleaned || "-";
}

const blockTextChars = (b: Block): number =>
  b.type === "section" ? b.text.text.length : b.rows.reduce((n, r) => n + r.reduce((m, c) => m + c.text.length, 0), 0);

/**
 * Render an agent answer as Slack blocks: GFM tables (outside code fences) become `table` blocks with `raw_text`
 * cells, so Slack neither parses links nor recognizes mentions inside them; everything else stays escaped mrkdwn
 * section blocks (the existing conversion). Within Slack's limits: ≤3,000 chars per section, ≤100 rows and ≤20
 * columns per table (wider or over-budget headers become code blocks), ≤10,000 cell chars across all tables (rows
 * past the budget dropped from the end, with a note), ≤12,000 total text chars and ≤50 blocks (the tail dropped
 * with a truncation note).
 */
export function answerBlocks(answer: string): Block[] {
  const lines = answer.split("\n");
  const blocks: Block[] = [];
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
      // Too wide for a table block: keep the table as mrkdwn code blocks (escaped, mentions defused, fence runs broken).
      blocks.push(...codeTableBlocks(lines.slice(i, j)));
      i = j;
      continue;
    }
    const cols = header.length;
    const fit = (cells: string[]) => Array.from({ length: cols }, (_, k) => cleanCell(cells[k] ?? ""));
    const cleanHeader = fit(header);
    const headerChars = cleanHeader.reduce((n, c) => n + c.length, 0);
    if (headerChars > MAX_CELL_CHARS - cellChars) {
      // The header alone would break the message's cell budget: render the table as escaped code blocks instead.
      blocks.push(...codeTableBlocks(lines.slice(i, j)));
      i = j;
      continue;
    }
    cellChars += headerChars;
    const rows: string[][] = [cleanHeader];
    let dropped = 0;
    for (const raw of body) {
      const cells = fit(raw);
      const chars = cells.reduce((n, c) => n + c.length, 0);
      if (rows.length >= MAX_TABLE_ROWS || cellChars + chars > MAX_CELL_CHARS) {
        dropped = body.length - (rows.length - 1);
        break;
      }
      cellChars += chars;
      rows.push(cells);
    }
    blocks.push({
      type: "table",
      rows: rows.map((cells) => cells.map((text) => ({ type: "raw_text", text }))),
      column_settings: Array.from({ length: cols }, () => ({ is_wrapped: true })),
    });
    if (dropped > 0) blocks.push({ type: "section", text: { type: "mrkdwn", text: `…(${dropped} more rows not shown)` } });
    i = j;
  }
  flushText();

  const out: Block[] = [];
  let used = 0;
  let truncated = false;
  for (const b of blocks) {
    const len = blockTextChars(b);
    if (out.length >= MAX_BLOCKS - 1 || used + len > MAX_TOTAL_CHARS - TRUNCATION_NOTE.length) {
      truncated = true;
      break;
    }
    out.push(b);
    used += len;
  }
  if (truncated) out.push({ type: "section", text: { type: "mrkdwn", text: TRUNCATION_NOTE } });
  return out;
}
