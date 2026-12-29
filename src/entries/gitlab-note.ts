import type { NoteRef } from "../connector/protocol.js";
import type { GitlabUser } from "../integrations/gitlab.js";
import { parseMention } from "./gitlab-mention.js";

/**
 * The note a webhook body names, if it is one to act on. Untrusted: it only selects what to read from GitLab. The
 * entry and the private network connector (docs/design/027 §6) apply the same filter. `projects` are by lower-case
 * path.
 */
export async function noteOf(body: unknown, projects: ReadonlyMap<string, string>, me: () => Promise<GitlabUser>): Promise<NoteRef | undefined> {
  const b = body as {
    object_kind?: unknown;
    user?: { id?: unknown };
    project?: { path_with_namespace?: unknown };
    object_attributes?: { id?: unknown; note?: unknown; noteable_type?: unknown; system?: unknown };
    merge_request?: { iid?: unknown };
  } | null;
  const a = b?.object_attributes;
  if (b?.object_kind !== "note" || a?.noteable_type !== "MergeRequest" || a.system) return undefined;
  const path = b.project?.path_with_namespace;
  const project = typeof path === "string" ? projects.get(path.toLowerCase()) : undefined;
  const iid = b.merge_request?.iid;
  if (!project || !Number.isSafeInteger(iid) || !Number.isSafeInteger(a.id) || typeof a.note !== "string") return undefined;
  const bot = await me();
  if (b.user?.id === bot.id || !parseMention(a.note, bot.username)) return undefined;
  return { project, iid: iid as number, noteId: a.id as number };
}
