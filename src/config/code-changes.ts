import { z } from "zod";
import { projectList } from "../gitlab-projects.js";

/**
 * Change code on request and open a draft merge request (docs/code-changes.md). Off without this block; needs
 * `database`, `gitlab`, a `code` runner and `writeControls.sre`. Secret: GITLAB_PUBLISH_TOKEN; with `gitlab.via`, the connector's.
 */
export const codeChangesSchema = z.strictObject({
  // By the repository's name in the coding runner's configuration. No other repository is changed.
  repos: z
    .record(
      z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
      z.strictObject({
        // One of gitlab.projects, or under one of its group/* entries.
        project: z.string().min(1),
        targetBranch: z.string().min(1).optional(),
        // Refused besides the CI files: globs, `*` within a path segment, `**` across.
        denyPaths: z.array(z.string().min(1)).default([]),
      }),
    )
    .refine((r) => Object.keys(r).length > 0, "needs at least one repository"),
  // GitLab user ids who may ask for changes in a merge request comment (SREs). Slack's are writeControls.sre.
  gitlabUsers: z.array(z.number().int().positive()).default([]),
  maxFiles: z.number().int().min(1).max(100).default(20),
  maxPatchBytes: z.number().int().min(1).max(5_000_000).default(200_000),
  // How often open merge requests' pipelines are looked at.
  ciCheckSec: z.number().int().min(5).max(3600).default(60),
});

export type CodeChangesConfig = z.infer<typeof codeChangesSchema>;

export function codeChangesIssues(cfg: {
  codeChanges?: CodeChangesConfig | undefined;
  database?: unknown;
  gitlab?: { projects: readonly string[] } | undefined;
  jobQueue: { runners: Record<string, { kinds: readonly string[]; hosts?: readonly string[] }> };
  writeControls: { sre: readonly string[] };
}): { path: string[]; message: string }[] {
  const c = cfg.codeChanges;
  if (!c) return [];
  const issues: { path: string[]; message: string }[] = [];
  const add = (path: string[], message: string) => issues.push({ path: ["codeChanges", ...path], message });
  if (!cfg.database) add([], "needs database");
  if (!cfg.gitlab) add([], "needs gitlab");
  // Code jobs are GitLab's.
  if (!Object.values(cfg.jobQueue.runners).some((r) => r.kinds.includes("code") && (r.hosts?.includes("gitlab") ?? true))) add([], "needs a jobQueue runner of kind code that serves gitlab");
  if (!cfg.writeControls.sre.length) add([], "needs writeControls.sre: only they may ask for changes");
  for (const [name, r] of Object.entries(c.repos)) {
    if (cfg.gitlab && !cfg.gitlab.projects.includes(r.project) && !projectList(cfg.gitlab.projects).underGroup(r.project))
      add(["repos", name, "project"], "must be one of gitlab.projects, or under a group/* there");
    // A wildcard entry is no project.
    if (r.project.includes("*")) add(["repos", name, "project"], "must be a project path, not a wildcard");
  }
  return issues;
}
