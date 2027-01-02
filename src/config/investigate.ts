import { z } from "zod";
import { MAX_DIRS, repoName, repoPath, versionName } from "../investigate/protocol.js";

// The investigation workspace (docs/design/036): repositories that alert triages may read, and how each is
// pinned to a version. Strict keys: a typo must fail at startup. The executor has its own file mapping each name
// to its Git project, so names here are Moose's own.

const LABEL = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Shown in replies, so nothing that lets someone in. */
const LINK = z.url({ protocol: /^https$/ }).refine((u) => !URL.canParse(u) || !(new URL(u).username || new URL(u).password), "no user or password in a link");

/** The container image a version came from: a registry and a name, never a tag or a digest. */
const imageName = z
  .string()
  .min(1)
  .refine((s) => !s.includes("@"), "name the image without a digest")
  .refine((s) => {
    const slash = s.lastIndexOf("/");
    const colon = s.lastIndexOf(":");
    return colon <= slash;
  }, "name the image without a tag: the running container's tag is the version");

const investigateRepo = z.strictObject({
  description: z.string().max(300).default(""),
  link: LINK,
  // Alert channels whose triages may read this repository; every channel of the triage must be one of these.
  channels: z.array(z.string().min(1)).min(1).max(200),
  images: z.array(imageName).min(1).max(100).optional(),
  // The tag a version becomes, with `{version}` once, e.g. "release-{version}". Default: the version as it is, or
  // with or without a leading "v".
  tag: z.string().min(1).max(200).optional(),
  // No image: the default branch as it was when the alert fired.
  at: z.literal("alert").optional(),
  // Directories of this repository that belong to the alert's cluster label, for "what changed just before".
  paths: z.record(z.string().min(1), z.array(repoPath).min(1).max(MAX_DIRS)).optional(),
});

export const investigateSchema = z.strictObject({
  keyFromEnv: z.string().regex(ENV_NAME),
  nextKeyFromEnv: z.string().regex(ENV_NAME).optional(),
  // The metric query of "which versions ran": kube-state-metrics' container info, by cluster label and image label.
  versions: z
    .strictObject({
      metric: z
        .string()
        .regex(/^[a-zA-Z_:][a-zA-Z0-9_:]*$/, "not a metric's name")
        .default("kube_pod_container_info"),
      cluster: z.string().regex(LABEL, "not a label's name").default("cluster"),
      image: z.string().regex(LABEL, "not a label's name").default("image"),
    })
    .prefault({}),
  repos: z.record(repoName, investigateRepo).refine((r) => Object.keys(r).length > 0, "at least one repository"),
});
export type InvestigateConfig = z.infer<typeof investigateSchema>;

/** Cross-field checks that zod does not see, as config issues. */
export function investigateIssues(cfg: { investigate?: InvestigateConfig | undefined; triage: { channels: readonly string[] } }): { path: (string | number)[]; message: string }[] {
  const inv = cfg.investigate;
  if (!inv) return [];
  const issues: { path: (string | number)[]; message: string }[] = [];
  const images = new Map<string, string>();
  for (const [name, repo] of Object.entries(inv.repos)) {
    const at = (...p: (string | number)[]) => ["investigate", "repos", name, ...p];
    const hasImages = repo.images !== undefined;
    const hasAt = repo.at !== undefined;
    if (hasImages === hasAt)
      issues.push({ path: at(hasImages ? "at" : "images"), message: hasImages ? "one of images and at: this repository has both" : "one of images and at: this repository has neither" });
    if (repo.tag !== undefined) {
      if (!hasImages) issues.push({ path: at("tag"), message: "tag needs images: a repository pinned by time has no running version" });
      else if (repo.tag.split("{version}").length !== 2) issues.push({ path: at("tag"), message: "tag must contain {version} exactly once" });
      else if (!versionName.safeParse(repo.tag.replace("{version}", "1")).success) issues.push({ path: at("tag"), message: "a tag may have letters, digits and . _ + - only" });
    }
    if (repo.paths !== undefined && !hasAt) issues.push({ path: at("paths"), message: "paths needs at: alert" });
    for (const img of repo.images ?? []) {
      const other = images.get(img);
      if (other !== undefined) issues.push({ path: at("images"), message: `image ${img} is also in repository ${other}` });
      else images.set(img, name);
    }
    for (const ch of repo.channels) {
      if (!cfg.triage.channels.includes(ch)) issues.push({ path: at("channels"), message: `channel ${ch} is not one of triage.channels` });
    }
  }
  return issues;
}
