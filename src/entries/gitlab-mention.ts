// What a GitLab comment asks of the bot. The text is any commenter's, up to GitLab's megabyte, and is read before any
// permission check: everything here takes one pass, or a regex that cannot backtrack across lines.

export type GitlabCommand = "review" | "question";

/** GitLab's Markdown ends a line at `\n`, `\r\n` or `\r`, not at U+2028. */
const LINE_END = /\r\n?|\n/;
const LIST_ITEM = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+/;
// `[\s\S]`, not `.`: `.` stops at U+2028, and the run before it would be retried at every length.
const HEADING = /^#{1,6}(?![^ \t])/;
const FENCE = /^(`{3,}|~{3,})([\s\S]*)$/;

const columns = (s: string) => s.replaceAll("\t", "    ").length;

/** The paragraphs a comment says in its own words: quotes, code blocks and block comments left out. */
function paragraphs(text: string): string[] {
  const all: string[] = [];
  let lines: string[] = [];
  const end = () => {
    if (lines.length) all.push(lines.join("\n"));
    lines = [];
  };
  /** `indent` is its opener's; `column` where its list item's content starts, 0 outside a list. */
  let fence: { run: string; indent: number; column: number } | undefined;
  let comment = false;
  let quote = false;
  let list = false;
  let blank = true;
  /** No paragraph is open, so an indented line can start a code block. */
  let free = true;
  let indented = false;
  for (let line of text.split(LINE_END)) {
    if (quote) {
      quote = line.trimEnd() !== ">>>";
      continue;
    }
    if (comment) {
      const at = line.indexOf("-->");
      if (at < 0) continue;
      comment = false;
      // Only what follows it is read.
      line = line.slice(at + 3);
      if (!line.trim()) {
        free = true;
        continue;
      }
    }
    const spaces = /^[ \t]*/.exec(line)![0];
    const indent = columns(spaces);
    const body = line.trimStart();
    if (fence) {
      // A list item ends, and its code block with it, at a line indented less than its content.
      if (body && indent < fence.column) fence = undefined;
      else {
        const close = FENCE.exec(body.trimEnd());
        if (close && !close[2] && close[1]!.startsWith(fence.run) && indent <= fence.indent + 3) {
          fence = undefined;
          free = true;
        }
        continue;
      }
    }
    if (!body) {
      end();
      blank = free = true;
      continue;
    }
    // In a list, indented lines are the item's paragraphs.
    indented = indent >= 4 && !list && (free || indented);
    if (indented) {
      blank = false;
      continue;
    }
    const item = LIST_ITEM.exec(line);
    if (item) {
      end();
      list = true;
    } else if (blank && indent < 2) list = false;
    blank = free = false;
    const rest = item ? line.slice(item[0].length) : body;
    const open = item || list || indent <= 3 ? FENCE.exec(rest) : null;
    // A backtick fence's info string has no backtick: otherwise it is inline code.
    if (open && !(open[1]![0] === "`" && open[2]!.includes("`"))) {
      end();
      const column = item ? columns(item[0]) : list ? indent : 0;
      fence = { run: open[1]!, indent: item ? column : indent, column };
    } else if (line.trimEnd() === ">>>") {
      end();
      quote = true;
    } else if (rest.startsWith(">")) {
      end();
    } else if (indent <= 3 && rest.startsWith("<!--")) {
      end();
      const at = rest.indexOf("-->", 4);
      if (at < 0) comment = true;
      else if (rest.slice(at + 3).trim()) lines.push(rest.slice(at + 3));
      else free = true;
    } else if ((indent <= 3 && HEADING.test(rest)) || rest.startsWith("|")) {
      // A heading or a table row: its spans end with its line.
      end();
      lines.push(line);
      end();
      free = HEADING.test(rest);
    } else {
      lines.push(line);
    }
  }
  end();
  return all;
}

/**
 * The paragraph without its code spans and inline comments, whichever opens first. A run of backticks closes at the
 * next run of the same length; one that never closes, like a `<!--`, is plain text.
 */
function withoutSpans(paragraph: string): string {
  const marks = [...paragraph.matchAll(/`+|<!--/g)].map((m) => ({ 0: m[0], index: m.index }));
  /** By run length: the runs of that length, and how many are behind. */
  const runs = new Map<number, { at: number[]; next: number }>();
  for (const m of marks) {
    if (m[0][0] !== "`") continue;
    const same = runs.get(m[0].length) ?? { at: [], next: 0 };
    same.at.push(m.index);
    runs.set(m[0].length, same);
  }
  let out = "";
  let kept = 0;
  let commentEnd = 0;
  for (const m of marks) {
    if (m.index < kept) continue;
    let end: number | undefined;
    if (m[0][0] === "`") {
      // After an odd number of backslashes the first backtick is text. Inside a span they are text too, so a run
      // still closes as written. Each backslash is counted by one run only.
      let slashes = 0;
      while (paragraph[m.index - 1 - slashes] === "\\") slashes++;
      const escaped = slashes % 2;
      const length = m[0].length - escaped;
      const same = runs.get(length);
      if (!same) continue;
      while (same.next < same.at.length && same.at[same.next]! <= m.index) same.next++;
      const close = same.at[same.next];
      if (close !== undefined) end = close + length;
    } else {
      // Searched again only once passed, so that many unclosed ones cost one search.
      if (commentEnd >= 0 && commentEnd < m.index + 4) commentEnd = paragraph.indexOf("-->", m.index + 4);
      if (commentEnd >= 0) end = commentEnd + 3;
    }
    if (end === undefined) continue;
    out += `${paragraph.slice(kept, m.index)} `;
    kept = end;
  }
  return out + paragraph.slice(kept);
}

/**
 * What a comment asks of the bot: undefined unless it mentions `@username` in its own words, not in quoted text or
 * code.
 */
export function parseMention(text: string, username: string): GitlabCommand | undefined {
  const own = paragraphs(text).map(withoutSpans).join("\n\n");
  const name = username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const mention = new RegExp(`(?<![\\w.@/-])@${name}(?![\\w-]|\\.\\w)`, "gi");
  const review = /[^\S\n]*(?:[,:][^\S\n]*)?review\b/iy;
  let found = false;
  for (const m of own.matchAll(mention)) {
    found = true;
    review.lastIndex = m.index + m[0].length;
    if (review.test(own)) return "review";
  }
  return found ? "question" : undefined;
}
