import { sessionKey } from "../store/sessions.js";
import { commentReplySender, inert, type CommentApi } from "./gitlab.js";
import type { ReplySender } from "./sender.js";

// GitHub pull request comments: conversation comments and review threads.

/** GitHub takes 65,536 characters; the rest is room for the suggestion and markers. */
const MAX_TEXT_CHARS = 60_000;

/**
 * A comment GitHub and its bots cannot act on. Beyond GitLab's cases (a leading `/`, `@name` and `@org/team`): `#12`
 * and an issue's URL leave a "mentioned" event on that issue, and an HTML entity can spell any of them.
 */
export const githubInert = (text: string) =>
  inert(
    text
      .replace(/&(?=#?\w+;)/g, "&\u200B")
      .replace(/#(?=\d)/g, "#\u200B")
      .replace(/\bGH-(?=\d)/gi, "$&\u200B")
      .replace(/\/(issues|pull|discussions)\/(?=\d)/g, "/$1/\u200B"),
  );

export function githubReplySender(api: CommentApi, webUrl: string): ReplySender {
  const host = new URL(webUrl).host;
  return commentReplySender(api, {
    inert: githubInert,
    maxChars: MAX_TEXT_CHARS,
    url: (t, noteId) => `${webUrl}/${t.project}/pull/${t.iid}#${t.position || t.discussionId?.startsWith("r") ? "discussion_r" : "issuecomment-"}${noteId}`,
    sessionKey: (repo, n) => sessionKey.githubPr(host, repo, n),
  });
}
