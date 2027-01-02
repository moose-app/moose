import { markdownToMrkdwn, redactAnswer } from "../integrations/mrkdwn.js";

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
  /** Closing marker, and the line (marker plus a short info string) a continued fence reopens with. */
  close: string;
  reopen: string;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Slack resolves plain @here/@channel/@everyone in block mrkdwn; a word joiner after @ keeps them literal. */
export const defuseMentions = (s: string): string =>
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

/**
 * A CommonMark fence opener: any leading whitespace, 3+ backticks or tildes, then an info string. A backtick
 * fence's info string cannot contain a backtick, so a single-line ```code``` span is not an opener.
 */
function fenceOpen(line: string): Fence | undefined {
  const m = /^(\s*)(`{3,}|~{3,})(.*)$/.exec(line);
  if (!m) return undefined;
  const marker = m[2]!;
  const info = m[3]!;
  if (marker[0] === "`" && info.includes("`")) return undefined;
  const trimmed = info.trim();
  const reopen = marker + (trimmed.length > 0 && trimmed.length <= 50 ? info.replace(/\s+$/, "") : "");
  return { char: marker[0]!, len: marker.length, close: marker, reopen };
}

const fenceCloses = (line: string, fence: Fence): boolean => {
  const m = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
  return !!m && m[1]![0] === fence.char && m[1]!.length >= fence.len;
};

/**
 * Section blocks for mrkdwn `text`, split at line boundaries within 3,000 chars (hard cut on an over-long line).
 * A fenced code block that spans sections is closed at the end of each and reopened (with its marker and a short
 * info string) in the next. Every split loop asserts it consumed input, so a near-full reopening cannot stall.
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

  /** Emit the current chunk; when inside a fence, close it and start the next chunk with the fenced reopen line. */
  const breakChunk = () => {
    if (!buf) return;
    if (fence) {
      // The reopen line must leave room for at least one code unit and the closer, so breaking always makes room.
      if (fence.reopen.length + 1 + fence.close.length > MAX_SECTION_CHARS) {
        throw new Error("slack-blocks: fence reopen line leaves no room");
      }
      pushBlock(`${buf}\n${fence.close}`);
      buf = fence.reopen;
    } else {
      pushBlock(buf);
      buf = "";
    }
  };

  for (const line of trimmed.split("\n")) {
    if (fence) {
      const reserve = 1 + fence.close.length; // "\n" + closing marker
      if (fenceCloses(line, fence)) {
        if (buf && buf.length + 1 + fence.close.length > MAX_SECTION_CHARS) breakChunk();
        buf = buf ? `${buf}\n${fence.close}` : fence.close;
        fence = undefined;
        continue;
      }
      // Space for a line when starting a fresh (reopened) chunk; a longer line is hard-cut below.
      const freshMax = MAX_SECTION_CHARS - fence.reopen.length - 1 - reserve;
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
        const n = cutAt(rest, room);
        if (n <= 0) {
          // A surrogate pair at the start needs 2 code units; break to a fresh reopened chunk when one has content.
          if (buf.length > fence.reopen.length) {
            breakChunk();
            continue;
          }
          throw new Error("slack-blocks: fence split made no progress");
        }
        buf = buf ? `${buf}\n${rest.slice(0, n)}` : rest.slice(0, n);
        rest = rest.slice(n);
        if (rest.length > 0) breakChunk();
      }
      continue;
    }
    const open = fenceOpen(line);
    if (
      open &&
      line.length + 1 + 2 + 1 + open.close.length <= MAX_SECTION_CHARS &&
      open.reopen.length + 1 + 2 + 1 + open.close.length <= MAX_SECTION_CHARS
    ) {
      // Give the fence its own section room: flush prose so the opener always leaves space for content and its closer.
      if (buf) {
        pushBlock(buf);
        buf = "";
      }
      buf = line;
      fence = open;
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
      const n = cutAt(rest, room);
      if (n <= 0) {
        // A surrogate pair at the start needs 2 code units; start a new section when the current one has content.
        if (buf) {
          pushBlock(buf);
          buf = "";
          continue;
        }
        throw new Error("slack-blocks: split made no progress");
      }
      buf = buf ? `${buf}\n${rest.slice(0, n)}` : rest.slice(0, n);
      rest = rest.slice(n);
      if (rest.length > 0) {
        pushBlock(buf);
        buf = "";
      }
    }
  }
  if (fence) pushBlock(`${buf}\n${fence.close}`);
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
      const n = cutAt(s, room);
      if (n <= 0) {
        // A surrogate pair at the start needs 2 code units; flush and retry from an empty code block.
        if (buf.length) {
          flush();
          continue;
        }
        throw new Error("slack-blocks: code-table split made no progress");
      }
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
  // Whole, before a table, fence or section splits it.
  const lines = redactAnswer(answer).split("\n");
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
    // The header alone must also fit the message's total text budget, with room for both notes.
    const priorChars = blocks.reduce((n, b) => n + blockTextChars(b), 0);
    const moreRowsReserve = `…(${body.length} more rows not shown)`.length;
    const tableBudget = MAX_TOTAL_CHARS - priorChars - TRUNCATION_NOTE.length - moreRowsReserve;
    if (headerChars > MAX_CELL_CHARS - cellChars || headerChars > tableBudget) {
      // The header alone would break a budget: render the table as escaped code blocks instead.
      blocks.push(...codeTableBlocks(lines.slice(i, j)));
      i = j;
      continue;
    }
    cellChars += headerChars;
    let tableChars = headerChars;
    const rows: string[][] = [cleanHeader];
    let dropped = 0;
    for (const raw of body) {
      const cells = fit(raw);
      const chars = cells.reduce((n, c) => n + c.length, 0);
      if (rows.length >= MAX_TABLE_ROWS || cellChars + chars > MAX_CELL_CHARS || tableChars + chars > tableBudget) {
        dropped = body.length - (rows.length - 1);
        break;
      }
      cellChars += chars;
      tableChars += chars;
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
