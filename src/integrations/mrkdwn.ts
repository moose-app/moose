// Slack caps a section block's text at 3000 characters.
const MAX_ANSWER_CHARS = 2800;

/** mrkdwn control characters in text the model or the alert wrote. */
export const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * Model markdown to Slack mrkdwn, unsliced. Escapes first so document text can never produce <!channel> or <@user>
 * pings. Callers enforce their own length limits (a section block caps text at 3,000 chars).
 */
export function markdownToMrkdwn(answer: string): string {
  return esc(answer.trim())
    .replace(/^#{1,6}\s+(.+)$/gm, "*$1*")
    .replace(/\*\*(.+?)\*\*/g, "*$1*")
    .replace(/^(\s*)[-*]\s+/gm, "$1• ");
}

/** Model markdown to Slack mrkdwn, cut to kb-ask's single-section answer cap. */
export function toMrkdwn(answer: string): string {
  return markdownToMrkdwn(answer).slice(0, MAX_ANSWER_CHARS);
}
