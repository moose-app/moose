import markdownit from "markdown-it";
import { randomUUID } from "node:crypto";
import { redact } from "../integrations/redact.js";
import { bareFences } from "../replies/gitlab.js";
import { wellFormed } from "../db/json.js";

// The model's answer to `ask`, made safe to post (docs/design/030 §3). Every step is linear: the text is a model's, over
// a diff anyone may have written. Quick actions and `@name` are the reply sender's to break, and it drops info strings
// again after its own redaction (src/replies/gitlab.ts).

export const MAX_ANSWER = 20_000;

const markdown = markdownit("commonmark", { maxNesting: 40 });

/** Breaks raw HTML (Moose's markers among it), images, and references to issues and merge requests, in code too. */
const neutral = (text: string) =>
  text
    .replace(/\r\n?/g, "\n")
    // An entity can spell any of the below.
    .replace(/&(?=#?\w+;)/g, "&\u200B")
    .replace(/<(?=[A-Za-z!/?])/g, "<\u200B")
    .replace(/!\[/g, "!\u200B[")
    .replace(/[#!&](?=\d)/g, "$&\u200B")
    .replace(/\bGH-(?=\d)/gi, "$&\u200B")
    .replace(/\/(issues|pull|merge_requests|work_items|epics|discussions)\/(?=\d)/g, "/$1/\u200B")
    .replace(/\[(issue|work_item|epic|merge_request):/gi, "[$1\u200B:");

/** The text with a fence it leaves open closed, so that what is appended is not code. */
function closed(text: string): string {
  // Random: an answer that quotes it must not read as open.
  const sentinel = randomUUID();
  const open = markdown.parse(`${text}\n\n${sentinel}`, {}).find((t) => t.type === "fence" && t.content.includes(sentinel));
  return open ? `${text}\n${open.markup}` : text;
}

/** Empty when nothing is left to say. `cut`: the answer is longer than is posted. */
export function safeAnswer(answer: string): { text: string; cut: boolean } {
  const redacted = redact(answer.replaceAll("\0", "")).text;
  const made = neutral(redacted.slice(0, MAX_ANSWER));
  const text = bareFences(made.slice(0, MAX_ANSWER)).trim();
  return { text: closed(wellFormed(text)), cut: redacted.length > MAX_ANSWER || made.length > MAX_ANSWER };
}

/** A file's name, in a code span. */
export const safeName = (name: string) =>
  `\`${wellFormed(neutral(redact(name.replace(/[\s\0`]+/g, " ").replace(/~{3,}/g, "~~")).text.slice(0, 200))).trim()}\``;
