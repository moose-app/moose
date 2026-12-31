// Peer-authored text that reaches the model or the router: fenced as untrusted, mention-neutralised, redacted and
// capped. One rule for every way of reaching an agent.

import { redact } from "../integrations/redact.js";

/**
 * Peer-authored text cannot mention the channel, a group or a user: what starts like `<!channel>` or `<@U…>` loses its
 * `<`, closed or not. That takes one pass, whatever the text.
 */
export function neutraliseMentions(s: string): string {
  return s.replace(/<(?=[!@])/g, "‹");
}

/** Every peer-authored piece is redacted, mention-neutralised and cannot open or close the fence tag. */
export function cleanPeerText(s: string): string {
  return neutraliseMentions(redact(s.slice(0, MAX_RAW_CHARS)).text).replace(/<(\/?peer_answer)/gi, "&lt;$1");
}

/** Before anything else reads it: more than any answer keeps, and little enough for every rule that follows. */
export const MAX_RAW_CHARS = 64 * 1024;

export function capText(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}… (truncated)` : s;
}

/** A peer's untrusted answer, fenced so the model can tell it apart from its own observations. */
export function fencePeerAnswer(peer: string, skill: string, body: string): string {
  return `<peer_answer peer="${peer}" skill="${skill}" untrusted="true">${body}</peer_answer>`;
}

/** The fence of an answer that came after the run and was posted in the thread, as a run's history holds it. */
export const fenceLateAnswer = (body: string): string => fencePeerAnswer("another team's agent", "late", body);
