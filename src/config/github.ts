import { z } from "zod";

/**
 * The GitHub entry (needs `database`); off without this block. Moose acts as a GitHub App. Secrets:
 * GITHUB_APP_PRIVATE_KEY, GITHUB_WEBHOOK_SECRET.
 */
export const githubSchema = z.strictObject({
  // GitHub Enterprise Server: https://host/api/v3. https only: every request carries a token.
  apiUrl: z.url({ protocol: /^https$/ }).transform((u) => u.replace(/\/+$/, "")).default("https://api.github.com"),
  // Where people read it: comment links and session keys.
  webUrl: z.url({ protocol: /^https$/ }).transform((u) => u.replace(/\/+$/, "")).default("https://github.com"),
  appId: z.number().int().positive(),
  installationId: z.number().int().positive(),
  // owner/repo, all of the installation's account. No other repository gets an answer.
  repos: z
    .array(z.string().regex(/^[\w.-]+\/[\w.-]+$/, "a repository such as owner/repo"))
    .min(1)
    .refine((r) => new Set(r.map((p) => p.split("/")[0]!.toLowerCase())).size === 1, "all of one owner, the installation's"),
  // What a commenter must have on the repository.
  minPermission: z.enum(["write", "admin"]).default("write"),
  // The webhook's own port, so that exposing it exposes nothing else.
  port: z.number().int().min(1).max(65535).default(3004),
  reconcileSec: z.number().int().min(60).max(3600).default(300),
});

export type GithubConfig = z.infer<typeof githubSchema>;
