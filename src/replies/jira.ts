import { createHash } from "node:crypto";
import { JiraError, type JiraApi, type JiraPart } from "../integrations/jira.js";
import type { Receipt, Reply } from "../store/replies.js";
import { WriteRefused } from "../write-controls/gate.js";
import { SendError, type ReplySender } from "./sender.js";

// Jira comments. Jira shows everything in a comment, so the marker is its last line.

/** `channel` is the issue again: each issue is paced by itself. */
export type JiraTarget = { kind: "jira"; issueId: string; channel: string };
export type JiraBody = { parts: JiraPart[] };

export const jiraTarget = (issueId: string): JiraTarget => ({ kind: "jira", issueId, channel: issueId });

const MAX_PAGES = 100;

const marker = (key: string) => `moose-ref-${createHash("sha256").update(key).digest("hex").slice(0, 32)}`;

const isPart = (p: unknown): p is JiraPart =>
  typeof p === "object" && p !== null && (("md" in p && typeof p.md === "string") || ("text" in p && typeof p.text === "string"));

function parse(reply: Reply): { issueId: string; parts: JiraPart[] } {
  const { issueId, channel } = reply.target as Partial<JiraTarget>;
  const parts = (reply.body as Partial<JiraBody> | null)?.parts;
  if (typeof issueId !== "string" || !/^\d+$/.test(issueId) || channel !== issueId) throw new SendError("a Jira target needs the issue's id, also as its channel", "rejected");
  if (!Array.isArray(parts) || !parts.length || !parts.every(isPart)) throw new SendError("a Jira body needs parts", "rejected");
  return { issueId, parts };
}

function sendError(what: string, err: unknown): SendError {
  const message = `${what}: ${(err as Error).message}`;
  if (err instanceof WriteRefused) return new SendError(message, "held");
  if (!(err instanceof JiraError)) return new SendError(message, "unsure");
  if (err.status === 429) return new SendError(message, "rate_limited", err.retryAfterMs ?? 30_000);
  return new SendError(message, ({ later: "retry", refused: "rejected", lost: "unsure" } as const)[err.outcome]);
}

export function jiraReplySender(api: Pick<JiraApi, "me" | "comments" | "comment">): ReplySender {
  return {
    lane: (reply) => `jira:${parse(reply).issueId}`,

    async find(reply, onPage) {
      const { issueId } = parse(reply);
      const wanted = marker(reply.idempotencyKey);
      const ask = <T>(p: Promise<T>) => p.catch((err: unknown) => Promise.reject(sendError("marker search", err)));
      const me = await ask(api.me());
      for (let page = 0, at: number | undefined = 0; page < MAX_PAGES; page++) {
        const { comments, next }: Awaited<ReturnType<JiraApi["comments"]>> = await ask(api.comments(issueId, at));
        // Only Moose's own comment, and only its last line: anyone can type a marker, and a text may quote one.
        const found = comments.find((c) => c.author === me && c.end === wanted);
        if (found) return { ts: found.id };
        if (next === undefined) return undefined;
        at = next;
        await onPage?.();
      }
      return "unsure";
    },

    async send(reply): Promise<Receipt> {
      const { issueId, parts } = parse(reply);
      try {
        return { ts: await api.comment(issueId, parts, marker(reply.idempotencyKey)) };
      } catch (err) {
        throw sendError("comment", err);
      }
    },

    // An issue is no thread that people talk to Moose in.
    sessionKeys: () => [],
  };
}
