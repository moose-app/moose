import { z } from "zod";
import { isProjectEntry } from "../gitlab-projects.js";

export const gitlabProject = z.string().refine(isProjectEntry, "a project path such as group/project, or group/* for every project under a group");

/**
 * The GitLab entry (needs `database`); off without this block. Secrets: GITLAB_TOKEN, GITLAB_WEBHOOK_SECRET; with
 * `via`, no token and the webhook secret only for direct delivery.
 */
export const gitlabSchema = z.strictObject({
  // https only: every request carries the token.
  baseUrl: z.url({ protocol: /^https$/ }).transform((u) => u.replace(/\/+$/, "")),
  // Project paths (group/project), or group/* (docs/gitlab.md). No other project gets an answer.
  projects: z.array(gitlabProject).min(1),
  // What a commenter must be in the project.
  minAccessLevel: z.enum(["reporter", "developer", "maintainer"]).default("developer"),
  // The webhook's own port, so that exposing it exposes nothing else.
  port: z.number().int().min(1).max(65535).default(3003),
  reconcileSec: z.number().int().min(60).max(3600).default(300),
  // One of `connectors`: only it reaches baseUrl, and it holds the token (docs/design/027).
  via: z.string().optional(),
});

export type GitlabConfig = z.infer<typeof gitlabSchema>;

export const GITLAB_ACCESS_LEVELS = { reporter: 20, developer: 30, maintainer: 40 } as const;

/** Records and session keys are by path: the config must write each path one way. */
export function spellingIssues(cfg: {
  gitlab?: { projects: readonly string[] } | undefined;
  review?: { mode?: string; projects: readonly string[] } | undefined;
  codeChanges?: { repos: Record<string, { project: string }> } | undefined;
}): { path: string[]; message: string }[] {
  const places = [
    ...(cfg.gitlab?.projects ?? []).map((p, i) => ({ p, path: ["gitlab", "projects", String(i)] })),
    ...(cfg.review && cfg.review.mode !== "off" ? cfg.review.projects : []).map((p, i) => ({ p, path: ["review", "projects", String(i)] })),
    ...Object.entries(cfg.codeChanges?.repos ?? {}).map(([name, r]) => ({ p: r.project, path: ["codeChanges", "repos", name, "project"] })),
    // A wildcard names no record.
  ].filter(({ p }) => !p.endsWith("/*"));
  const seen = new Map<string, (typeof places)[number]>();
  return places.flatMap((at) => {
    const first = seen.get(at.p.toLowerCase());
    if (!first) seen.set(at.p.toLowerCase(), at);
    return !first || first.p === at.p ? [] : [{ path: at.path, message: `${at.p} differs only in case from ${first.p} at ${first.path.join(".")}; write the path one way` }];
  });
}
