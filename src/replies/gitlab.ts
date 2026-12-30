import { createHash } from "node:crypto";
import { ForgeError } from "../integrations/forge-error.js";
import { type GitlabApi, type GitlabPosition, type GitlabNote } from "../integrations/gitlab.js";
import { redact } from "../integrations/redact.js";
import type { Receipt, Reply } from "../store/replies.js";
import { sessionKey } from "../store/sessions.js";
import { SendError, type ReplySender } from "./sender.js";

// GitLab merge request comments. The marker is an HTML comment, which GitLab does not show.

export type GitlabTarget = {
  /** `github`: a pull request, `project` its owner/repo (src/replies/github.ts). */
  kind: "gitlab" | "github";
  project: string;
  iid: number;
  discussionId?: string;
  channel: string;
  /** A new discussion on this line of the diff. */
  position?: GitlabPosition;
  /** One comment kept up to date: the bot's comment with this key is edited, or posted if there is none. */
  upsert?: string;
  /** Of an upsert: a later text is not replaced by an earlier one that was retried. */
  version?: number;
  /**
   * Of a versioned upsert: a line kept above the comment's text, until a text of its `version` or later replaces the
   * comment. `ended` outranks `running` of the same version.
   */
  status?: "running" | "ended";
  /** The reply's session is not the merge request's: bind no key to it. */
  detached?: boolean;
};
/** `suggestion`: a suggestion block, appended as it is; its maker checks it, since `inert` would change the code. */
/** `bareFences`: the posted text keeps no fence's info string (`bareFences` below). */
export type GitlabBody = { text: string; suggestion?: string; bareFences?: boolean };

const MAX_TEXT_CHARS = 100_000;

export const marker = (key: string) => `<!-- moose_reply:${createHash("sha256").update(key).digest("hex")} -->`;

/** Closes the status line, which opens the comment. A model's text holds no HTML comment. */
const STATUS_END = /<!-- moose_status:(\d+):([01]) -->/;

/**
 * The comment to write over `old`, so that a status line and a text may arrive in either order; undefined when `old`
 * already says something later.
 */
function merged(old: string, body: string, { version, status, upsert }: GitlabTarget): string | undefined {
  if (version === undefined) return body;
  const tag = STATUS_END.exec(old);
  const end = tag ? tag.index + tag[0].length : 0;
  const line = old.slice(0, end);
  const text = old.slice(end).trim();
  // Moose's own marker is the last: a model's text comes before it.
  const shown = Number([...text.matchAll(/<!-- moose_version:(\d+) -->/g)].at(-1)?.[1] ?? 0);
  const at = Number(tag?.[1] ?? 0);
  if (!status) return shown > version ? undefined : [at > version && line, body].filter(Boolean).join("\n\n");
  const later = at > version || (at === version && tag?.[2] === "1" && status === "running");
  if (later || shown > version || (shown === version && status === "running")) return undefined;
  // A run that ends so has no result: a text of its version is its running line, posted by a Moose that knew no status.
  return `${body}\n\n${shown === version ? marker(upsert!) : text}`;
}

/**
 * A comment GitLab cannot act on: a line starting with `/` runs as a quick action (`/merge`, `/approve`) with the
 * bot's permissions, and `@name` notifies people.
 */
export const inert = (text: string) =>
  text
    // No line end in the indent, or a run of U+2028 is read once from each of them.
    .replace(/(^|[\n\r\u2028\u2029])([^\S\n\r\u2028\u2029]*)\//g, "$1$2\\/")
    // After a backtick too: an unpaired one makes no code span.
    // Not after `_`: emphasis underscores are gone when GitLab looks for names.
    .replace(/(?<![A-Za-z0-9])@(?=\w)/g, "@\u200B");

/** A line that may open a fence: only indent, quote and list markers before its first run. */
const FENCE_LINE = /^((?:[ \t]|>|[-*+][ \t]|\d{1,9}[.)][ \t])*(?:`{3,}|~{3,}))([^`]*)$/;

/**
 * Leaves every run of three or more backticks or tildes at its line's end, so that no fence, however a host parses the
 * text, has an info string such as `suggestion`, which a person could apply. A fence line loses its info string; a run
 * anywhere else is broken up. Linear.
 */
export const bareFences = (text: string) =>
  text
    .split(/\r\n?|\n/)
    .map((line) => FENCE_LINE.exec(line)?.[1] ?? line.replace(/`{3,}|~{3,}/g, (run) => [...run].join("\u200B")))
    .join("\n");

function parse(reply: Reply): { target: GitlabTarget; text: string; suggestion?: string; bare: boolean } {
  const t = reply.target as Partial<GitlabTarget>;
  const text = (reply.body as Partial<GitlabBody> | null)?.text;
  if (typeof t.project !== "string" || !Number.isInteger(t.iid)) throw new SendError("a GitLab target needs project and iid", "rejected");
  if (typeof text !== "string") throw new SendError("a GitLab body needs text", "rejected");
  const { suggestion, bareFences: bare } = reply.body as Partial<GitlabBody>;
  return { target: t as GitlabTarget, text, bare: bare === true, ...(typeof suggestion === "string" && { suggestion }) };
}

function sendError(what: string, err: unknown): SendError {
  const { status, retryAfterSec, message } = err as ForgeError;
  const outcome = status === 429 ? "rate_limited" : status === 401 ? "retry" : status !== undefined && status < 500 ? "rejected" : "unsure";
  return new SendError(`${what}: ${message}`, outcome, status === 429 ? (retryAfterSec ?? 30) * 1000 : 0);
}

export type CommentApi = Pick<GitlabApi, "me" | "discussions" | "addNote" | "addDiffNote" | "editNote">;

/** What differs between the hosts whose comments this posts. */
export interface Flavor {
  inert(text: string): string;
  maxChars: number;
  url(target: GitlabTarget, noteId: number): string;
  sessionKey(project: string, iid: number): string;
}

export function gitlabReplySender(api: CommentApi, baseUrl: string): ReplySender {
  const host = new URL(baseUrl).host;
  return commentReplySender(api, {
    inert,
    maxChars: MAX_TEXT_CHARS,
    url: (t, noteId) => `${baseUrl}/${t.project}/-/merge_requests/${t.iid}#note_${noteId}`,
    sessionKey: (project, iid) => sessionKey.gitlabMr(host, project, iid),
  });
}

export function commentReplySender(api: CommentApi, flavor: Flavor): ReplySender {
  const receipt = (t: GitlabTarget, noteId: number): Receipt => ({
    ts: String(noteId),
    url: flavor.url(t, noteId),
    ...(t.discussionId && { discussionId: t.discussionId }),
  });

  async function findNote(target: GitlabTarget, wanted: string, onPage?: () => Promise<unknown>): Promise<GitlabNote | undefined> {
    const bot = await api.me();
    for await (const page of api.discussions(target.project, target.iid)) {
      // Only the bot's own note counts: anyone can type a marker.
      const found = page.flatMap((d) => d.notes).find((n) => n.author.id === bot.id && n.body.includes(wanted));
      if (found) return found;
      await onPage?.();
    }
    return undefined;
  }

  async function find(target: GitlabTarget, wanted: string, onPage?: () => Promise<unknown>): Promise<Receipt | undefined> {
    const note = await findNote(target, wanted, onPage);
    return note && receipt(target, note.id);
  }

  return {
    lane: (reply) => `${parse(reply).target.kind}:${parse(reply).target.project}!${parse(reply).target.iid}`,

    async find(reply, onPage) {
      try {
        return await find(parse(reply).target, marker(reply.idempotencyKey), onPage);
      } catch (err) {
        if (!(err instanceof ForgeError)) throw err;
        throw sendError("marker search", err);
      }
    },

    async send(reply) {
      const { target, text, suggestion, bare } = parse(reply);
      const clean = flavor.inert(redact(text).text);
      const version =
        target.version !== undefined &&
        (target.status ? `<!-- moose_status:${target.version}:${target.status === "ended" ? 1 : 0} -->` : `<!-- moose_version:${target.version} -->`);
      const clipped = clean.length > flavor.maxChars ? `${clean.slice(0, flavor.maxChars)}\n…` : clean;
      // Last: redaction can remove the backtick that kept a line from being a fence, and clipping too.
      const parts = [bare ? bareFences(clipped) : clipped, suggestion, marker(reply.idempotencyKey), version];
      const upsert = target.upsert && marker(target.upsert);
      // A status line alone: the upsert's marker is the text under it, which a later status keeps.
      const body = [...parts, upsert].filter(Boolean).join("\n\n");
      try {
        const { project, iid } = target;
        if (target.position) return receipt(target, (await api.addDiffNote(project, iid, target.position, body)).notes[0]!.id);
        const existing = target.upsert ? await findNote(target, marker(target.upsert)) : undefined;
        if (existing) {
          // Over an existing comment, a status line brings no text of its own.
          const next = merged(existing.body, target.status ? parts.filter(Boolean).join("\n\n") : body, target);
          if (next !== undefined) await api.editNote(project, iid, existing.id, next);
          return receipt(target, existing.id);
        }
        return receipt(target, (await api.addNote(project, iid, target.discussionId, body)).id);
      } catch (err) {
        throw sendError("comment", err);
      }
    },

    sessionKeys: (reply) => {
      const { target } = parse(reply);
      return target.detached ? [] : [flavor.sessionKey(target.project, target.iid)];
    },
  };
}
