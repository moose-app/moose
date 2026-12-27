// What a GitLab comment asks of the bot. The text is any commenter's, up to GitLab's megabyte, and is read before any
// permission check: everything here takes one pass, or a regex that cannot backtrack across lines.

export type GitlabCommand = "review" | "question";

/** GitLab's Markdown ends a line at `\n`, `\r\n` or `\r`, not at U+2028. */
const LINE_END = /\r\n?|\n/;
const LIST_ITEM = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+/;
// `[\s\S]`, not `.`: `.` stops at U+2028, and the run before it would be retried at every length.
const FENCE = /^(`{3,}|~{3,})([\s\S]*)$/;

/** The paragraphs a comment says in its own words: quotes, code blocks and block comments left out. */
function paragraphs(text: string): string[] {
  const all: string[] = [];
  let lines: string[] = [];
  const end = () => {
    if (lines.length) all.push(lines.join("\n"));
    lines = [];
  };
  let fence: { run: string; indent: number } | undefined;
  let comment = false;
  let quote = false;
  let list = false;
  let blank = true;
  let indented = false;
  for (let line of text.split(LINE_END)) {
    const indent = /^[ \t]*/.exec(line)![0].replaceAll("\t", "    ").length;
    const body = line.trimStart();
    if (fence) {
      const close = FENCE.exec(body.trimEnd());
      if (close && !close[2] && close[1]!.startsWith(fence.run) && indent <= fence.indent + 3) fence = undefined;
      continue;
    }
    if (quote) {
      quote = line.trimEnd() !== ">>>";
      continue;
    }
    if (comment) {
      const at = line.indexOf("-->");
      if (at < 0) continue;
      comment = false;
      line = line.slice(at + 3);
    }
    if (!body) {
      end();
      blank = true;
      continue;
    }
    // An indented code block starts after a blank line. In a list, indented lines are the item's paragraphs.
    indented = indent >= 4 && !list && (blank || indented);
    if (indented) {
      blank = false;
      continue;
    }
    const item = LIST_ITEM.exec(line);
    if (item) list = true;
    else if (blank && indent < 2) list = false;
    blank = false;
    const rest = item ? line.slice(item[0].length) : body;
    const open = item || list || indent <= 3 ? FENCE.exec(rest) : null;
    // A backtick fence's info string has no backtick: otherwise it is inline code.
    if (open && !(open[1]![0] === "`" && open[2]!.includes("`"))) {
      end();
      fence = { run: open[1]!, indent };
    } else if (line.trimEnd() === ">>>") {
      end();
      quote = true;
    } else if (rest.startsWith(">")) {
      end();
    } else if (indent <= 3 && rest.startsWith("<!--")) {
      end();
      const at = rest.indexOf("-->", 4);
      if (at < 0) comment = true;
      else lines.push(rest.slice(at + 3));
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
  const marks = [...paragraph.matchAll(/`+|<!--/g)];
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
      const same = runs.get(m[0].length)!;
      while (same.next < same.at.length && same.at[same.next]! <= m.index) same.next++;
      const close = same.at[same.next];
      if (close !== undefined) end = close + m[0].length;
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
