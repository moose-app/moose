import { z } from "zod";
import { isProjectEntry, projectList } from "../gitlab-projects.js";

/**
 * Merge and pull request review (docs/code-review.md). Off without this block; needs `database`, `gitlab` or `github`,
 * and a `review` runner.
 */
export const reviewSchema = z.strictObject({
  // shadow: reviews run and are recorded, nothing is posted. manual: `@bot review`. auto: also new commits.
  mode: z.enum(["off", "shadow", "manual", "auto"]).default("off"),
  // The operating team's own repositories, each one of or within gitlab.projects, or one of github.repos. No other is
  // reviewed. `group/*` is GitLab's alone.
  projects: z
    .array(
      z
        .string()
        .min(1)
        .refine((p) => !p.includes("*") || isProjectEntry(p), "a wildcard is group/* alone, at the end"),
    )
    .default([]),
  // Other commands a comment may give the bot (docs/design/030), on `projects`; needs manual or auto. `ask` needs a
  // `command` runner; `improve` runs on the review runner.
  commands: z.array(z.enum(["ask", "improve"])).default([]),
  // A finding below this confidence (0 to 10, the engine's) is not posted.
  minConfidence: z.number().int().min(1).max(10).default(7),
  // How often open merge requests are looked at for new commits.
  pollSec: z.number().int().min(10).max(3600).default(60),
  // Globs of CI job names whose logs are the plan.
  planJobs: z.array(z.string().min(1)).default(["*plan*"]),
  // Internal sources a comment may quote: whoever reads a listed project must be allowed to read them.
  context: z
    .strictObject({
      incidents: z.boolean().default(false),
      jiraProjects: z.array(z.string().regex(/^[A-Z][A-Z0-9_]+$/)).default([]),
    })
    .prefault({}),
});

export type ReviewConfig = z.infer<typeof reviewSchema>;

type Runner = { kinds: readonly string[]; hosts?: readonly string[] };

export function reviewIssues(cfg: {
  review?: ReviewConfig | undefined;
  database?: unknown;
  gitlab?: { projects: readonly string[] } | undefined;
  github?: { repos: readonly string[] } | undefined;
  jobQueue: { runners: Record<string, Runner> };
  jira: { baseUrl?: string | undefined };
}): { path: string[]; message: string }[] {
  const c = cfg.review;
  const issues: { path: string[]; message: string }[] = [];
  const add = (path: string[], message: string) => issues.push({ path: ["review", ...path], message });
  // Otherwise ignored without a word.
  if (c?.commands.length && c.mode !== "manual" && c.mode !== "auto") add(["commands"], "needs review.mode manual or auto");
  if (!c || c.mode === "off") return issues;
  if (!cfg.database) add([], "needs database");
  if (!cfg.gitlab && !cfg.github) add([], "needs gitlab or github");
  const [runners, answering] = (["review", "command"] as const).map((kind) => Object.values(cfg.jobQueue.runners).filter((r) => r.kinds.includes(kind))) as [Runner[], Runner[]];
  if (!runners.length) add([], "needs a jobQueue runner of kind review");
  // `improve` is a review run.
  const asks = c.commands.includes("ask");
  if (asks && !answering.length) add(["commands"], "needs a jobQueue runner of kind command");
  if (!c.projects.length) add(["projects"], "needs at least one project");
  // Records and jobs name a project by its path alone.
  const [gitlab, github] = [cfg.gitlab?.projects ?? [], cfg.github?.repos ?? []];
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const listed = projectList(gitlab);
  for (const p of c.projects) {
    const [group] = projectList([p]).groups;
    const onGitlab = group === undefined ? gitlab.includes(p) || listed.underGroup(p) : listed.coversGroup(group);
    // A job no runner serves would stay queued for good.
    const host = github.includes(p) ? "github" : onGitlab ? "gitlab" : undefined;
    for (const [kind, of] of [
      ["review", runners],
      ["command", asks ? answering : []],
    ] as const) {
      if (host && of.length && !of.some((r) => r.hosts?.includes(host) ?? true)) add(["projects"], `${p} is on ${host}, which no jobQueue runner of kind ${kind} serves (hosts)`);
    }
    if ((cfg.gitlab || cfg.github) && !onGitlab && !github.includes(p)) add(["projects"], `${p} is not one of gitlab.projects or github.repos`);
    else if ((gitlab.some((g) => same(g, p)) || listed.underGroup(p)) && github.some((g) => same(g, p))) add(["projects"], `${p} is both on GitLab and on GitHub, which review cannot tell apart`);
    // Under the wildcard, the GitHub repository would be reviewed unlisted.
    for (const repo of github) if (projectList([p]).underGroup(repo)) add(["projects"], `${p} covers ${repo} on GitHub, which review cannot tell apart`);
  }
  if (c.context.jiraProjects.length && !cfg.jira.baseUrl) add(["context", "jiraProjects"], "needs jira.baseUrl");
  return issues;
}
