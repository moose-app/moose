import { z } from "zod";

/** The GitLab entry (needs `database`); off without this block. Secrets: GITLAB_TOKEN, GITLAB_WEBHOOK_SECRET. */
export const gitlabSchema = z.strictObject({
  // https only: every request carries the token.
  baseUrl: z.url({ protocol: /^https$/ }).transform((u) => u.replace(/\/+$/, "")),
  // Project paths (group/project). No other project gets an answer.
  projects: z.array(z.string().regex(/^[\w.-]+(\/[\w.-]+)+$/, "a project path such as group/project")).min(1),
  // What a commenter must be in the project.
  minAccessLevel: z.enum(["reporter", "developer", "maintainer"]).default("developer"),
  // The webhook's own port, so that exposing it exposes nothing else.
  port: z.number().int().min(1).max(65535).default(3003),
  reconcileSec: z.number().int().min(60).max(3600).default(300),
});

export type GitlabConfig = z.infer<typeof gitlabSchema>;

export const GITLAB_ACCESS_LEVELS = { reporter: 20, developer: 30, maintainer: 40 } as const;
