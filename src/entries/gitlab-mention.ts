import markdownit from "markdown-it";

// What a GitLab comment asks of the bot. The text is any commenter's, up to GitLab's megabyte, and is read before any
// permission check: markdown-it parses it in well under a second.

type Host = "gitlab" | "github";

export type GitlabCommand = "review" | "ask" | "improve" | "fix" | "useful" | "false_positive" | "question";

// At the preset's 20 levels, a list nested ten deep drops the rest of the comment; `![` costs time per level.
const markdown = markdownit("commonmark", { maxNesting: 40 }).enable("table");

/** GitLab's `>>>` quote and `$$` math: from a marker on its own line to the next one. The parser emits nothing. */
markdown.block.ruler.before(
  "fence",
  "gitlab_block",
  (state, start, end, silent) => {
    const at = (n: number) => state.src.slice(state.bMarks[n]! + state.tShift[n]!, state.eMarks[n]).trimEnd();
    const indented = (n: number) => state.sCount[n]! - state.blkIndent >= 4;
    const marker = at(start);
    const math = marker === "$$";
    // GitHub has no `>>>` quote: the line is an empty nested blockquote, and what follows is the commenter's own.
    if ((!math && (state.env.host === "github" || !/^>{3,}$/.test(marker))) || indented(start)) return false;
    // A longer quote marker closes a shorter one, so that `>>>>` can hold `>>>`.
    const closes = (line: string) => (math ? line === marker : line.startsWith(marker) && /^>+$/.test(line));
    let n = start + 1;
    let closed = false;
    for (; n < end && !closed; n++) {
      const line = at(n);
      // The enclosing list item ends here.
      if (line && state.sCount[n]! < state.blkIndent) break;
      closed = !indented(n) && closes(line);
    }
    // An unpaired `$$` is text. An unclosed quote runs on.
    if (math && !closed) return false;
    if (!silent) state.line = n;
    return true;
  },
  { alt: ["paragraph", "reference", "blockquote", "list"] },
);

/** HTML tags around code or quoted text. */
const HTML_TAG = /<(\/?)(pre|code|blockquote|q|samp|kbd|tt|script|style|textarea)(?=[\s/>])/gi;

/**
 * The comment's own words: no quotes, code, HTML or anything inside an element of `HTML_TAG`. One that never closes
 * runs to the end.
 */
function ownWords(text: string, host: Host): string {
  const open = new Map<string, number>();
  let depth = 0;
  const readTags = (html: string) => {
    for (const [, slash, tag] of html.replace(/<!--[\s\S]*?(?:-->|$)/g, "").matchAll(HTML_TAG)) {
      const name = tag!.toLowerCase();
      const count = open.get(name) ?? 0;
      if (slash && !count) continue;
      open.set(name, count + (slash ? -1 : 1));
      depth += slash ? -1 : 1;
    }
  };
  const blocks: string[] = [];
  let quoted = 0;
  for (const token of markdown.parse(text, { host })) {
    if (token.type === "blockquote_open") quoted++;
    else if (token.type === "blockquote_close") quoted--;
    else if (quoted) continue;
    else if (token.type === "html_block") readTags(token.content);
    else if (token.type === "inline") {
      let words = "";
      for (const child of token.children!) {
        if (child.type === "html_inline") readTags(child.content);
        if (child.type === "html_inline" || child.type === "code_inline" || child.type === "image") words += " ";
        else if (depth) continue;
        else if (child.type === "softbreak" || child.type === "hardbreak") words += "\n";
        else if (child.type === "text") words += child.content;
      }
      blocks.push(words);
    }
  }
  return blocks.join("\n\n");
}

const escaped = (username: string) => username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const ASK = String.raw`[^\S\n]*(?:[,:，：][^\S\n]*)?ask\b`;

/** Whether nothing follows the mention and `ask`: the raw text, so that a question in code counts. */
export function bareAsk(text: string, username: string): boolean {
  const m = new RegExp(`@${escaped(username)}${ASK}`, "i").exec(text);
  return !!m && !text.slice(m.index + m[0].length).trim();
}

/**
 * What a comment asks of the bot: undefined unless it mentions `@username` in its own words, not in quoted text or
 * code. `asks`, `improves`: whether `ask`, `improve` is a command here; otherwise it is a word like any other.
 */
export function parseMention(text: string, username: string, host: Host = "gitlab", asks = false, improves = false): GitlabCommand | undefined {
  const own = ownWords(text, host);
  const name = escaped(username);
  const ask = new RegExp(ASK, "iy");
  const mention = new RegExp(`(?<![\\w.@/-])@${name}(?![\\w-]|\\.\\w)`, "gi");
  const review = /[^\S\n]*(?:[,:][^\S\n]*)?review\b/iy;
  const improve = /[^\S\n]*(?:[,:，：][^\S\n]*)?improve\b/iy;
  const fix = /[^\S\n]*(?:[,:，：][^\S\n]*)?(?:(?:please[^\S\n]+)?fix\b|请?(?:帮忙修改|(?:帮忙)?(?:修一下|修改一下)))/iy;
  // A rating of the comment replied to: nothing else on the line.
  const rating = /[^\S\n]*(?:[,:，：][^\S\n]*)?(?:(useful|有用)|(false[- ]?positive|误报))[^\S\n]*(?:[.!。！][^\S\n]*)?$/imy;
  let found: GitlabCommand | undefined;
  // A later `review` still wins, as it does with `improve` off.
  let improved = false;
  for (const m of own.matchAll(mention)) {
    found ??= "question";
    review.lastIndex = fix.lastIndex = rating.lastIndex = m.index + m[0].length;
    if (review.test(own)) return "review";
    if (improved) continue;
    ask.lastIndex = m.index + m[0].length;
    if (asks && ask.test(own)) return "ask";
    improve.lastIndex = m.index + m[0].length;
    if (improves && improve.test(own)) {
      improved = true;
      continue;
    }
    const rated = rating.exec(own);
    if (rated) found = rated[1] ? "useful" : "false_positive";
    if (fix.test(own)) found = "fix";
  }
  return improved ? "improve" : found;
}
