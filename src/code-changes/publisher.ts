import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { CodeChangesConfig } from "../config/code-changes.js";
import type { GitlabApi, GitlabCommitAction, GitlabMergeRequest } from "../integrations/gitlab.js";
import { redact } from "../integrations/redact.js";
import { inert } from "../replies/gitlab.js";
import { applyHunks, checkPatch, DENIED_PATHS, parsePatch, Refused, type FileChange } from "./patch.js";
import type { CodeChange } from "./store.js";

// The Git publisher (docs/design/019 §4): checks a job's patch, commits it to the change's own branch and opens a
// draft merge request, all through GitLab's API with the publishing account. It never merges or approves.

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_CI_FILES = 30;
const DEVELOPER = 30;

/** What Moose reads of a runner's report (runner/coding-host.ts). */
export const jobResultSchema = z.object({
  status: z.string(),
  reason: z.string().optional(),
  checks: z.array(z.object({ name: z.string(), status: z.string() })).default([]),
  claim: z.string().optional(),
  costUsd: z.number().optional(),
  patch: z.object({ base: z.string(), diff: z.string() }).optional(),
});
export type CodeJobReport = z.infer<typeof jobResultSchema>;

export type PublishApi = Pick<
  GitlabApi,
  "me" | "member" | "project" | "branch" | "file" | "commit" | "mergeRequestFrom" | "createMergeRequest" | "describeMergeRequest"
>;

export interface Published {
  sha: string;
  mr: GitlabMergeRequest;
}

/** Text for a merge request: secrets scrubbed, no quick action or mention, one quoted block. */
const quoted = (text: string, max: number) =>
  inert(redact(text).text.slice(0, max))
    .split(/\r\n|[\r\n\u2028\u2029]/)
    .map((l) => `> ${l}`)
    .join("\n");

export const checksText = (checks: CodeJobReport["checks"]): string =>
  checks.length
    ? checks.map((c) => `- ${c.name.replace(/[^\w .:-]/g, "?")}: ${c.status.replace(/[^\w]/g, "?")}`).join("\n")
    : "No checks were run: none are configured for this repository, or the run did not get that far.";

function description(change: CodeChange, report: CodeJobReport): string {
  return [
    `Requested by: ${inert(change.requester)}`,
    `Request:\n${quoted(change.instruction, 4000)}`,
    `Checks run by the runner on this patch:\n${checksText(report.checks)}`,
    ...(report.claim ? [`The coding agent's own summary (not verified):\n${quoted(report.claim, 4000)}`] : []),
    ...(report.costUsd !== undefined ? [`Model cost of the last run: $${report.costUsd.toFixed(2)}`] : []),
    "A person reviews and merges this. The requester's approval alone is not enough: someone else must approve too.",
    `Change \`${change.id}\`.`,
  ].join("\n\n");
}

/** Local paths and globs named by `include` anywhere in a CI file. */
function includesOf(doc: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 20 || doc === null || typeof doc !== "object") return out;
  for (const [key, value] of Object.entries(doc)) {
    if (key === "include") {
      for (const item of [value].flat()) {
        const local = typeof item === "string" ? item : (item as { local?: unknown } | null)?.local;
        if (typeof local === "string" && !local.includes("://")) out.push(local.replace(/\$\{?\w+\}?/g, "*"));
      }
    }
    includesOf(value, out, depth + 1);
  }
  return out;
}

export function createPublisher(o: { cfg: CodeChangesConfig; api: PublishApi }) {
  const { cfg, api } = o;

  /** The publishing account must not be able to merge into or push to a protected branch. */
  async function checkAccount(project: string): Promise<void> {
    const me = await api.me();
    const member = await api.member(project, me.id);
    if (!member || member.access_level !== DEVELOPER) throw new Refused("the publishing account must be a Developer of the project, no more and no less");
  }

  async function read(project: string, path: string, ref: string): Promise<{ text: string; lastCommit: string }> {
    const file = await api.file(project, path, ref);
    if (!file) throw new Refused(`${path}: not in the base commit`);
    const bytes = Buffer.from(file.content, "base64");
    if (bytes.length > MAX_FILE_BYTES) throw new Refused(`${path}: larger than 1 MB`);
    try {
      return { text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes), lastCommit: file.last_commit_id };
    } catch {
      throw new Refused(`${path}: not UTF-8 text`);
    }
  }

  /** The project's CI file and every local file it includes. */
  async function ciFiles(project: string, root: string, ref: string): Promise<string[]> {
    const paths = [root];
    for (let i = 0; i < paths.length && i < MAX_CI_FILES; i++) {
      // A glob names no single file to read; it is refused as it stands.
      if (paths[i]!.includes("*")) continue;
      const file = await api.file(project, paths[i]!.replace(/^\//, ""), ref);
      if (!file) continue;
      let doc: unknown;
      try {
        doc = parseYaml(Buffer.from(file.content, "base64").toString("utf8"), { logLevel: "error", merge: true });
      } catch {
        throw new Refused(`I cannot read the CI file ${paths[i]}, so I cannot tell which files it includes`);
      }
      for (const p of includesOf(doc)) if (!paths.includes(p)) paths.push(p);
    }
    if (paths.length > MAX_CI_FILES) throw new Refused("the CI configuration includes too many files to check");
    return paths;
  }

  async function actions(project: string, files: FileChange[], base: string): Promise<GitlabCommitAction[]> {
    const out: GitlabCommitAction[] = [];
    for (const f of files) {
      const old = f.action === "create" ? undefined : await read(project, f.path, base);
      const content = applyHunks(f, old?.text ?? "");
      out.push({
        action: f.action,
        file_path: f.path,
        ...(f.action !== "delete" && { content: Buffer.from(content).toString("base64"), encoding: "base64" as const }),
        ...(old && { last_commit_id: old.lastCommit }),
      });
    }
    return out;
  }

  /**
   * Commits the report's patch on `base` to the change's branch and opens or updates its merge request. Safe to run
   * again for the same job: a commit or merge request already there is found, not made twice.
   */
  async function publish(change: CodeChange, job: { id: string; base: string }, report: CodeJobReport): Promise<Published> {
    const { project, branch } = change;
    const repo = cfg.repos[change.repo];
    if (!repo || repo.project !== project) throw new Refused("that repository is not allowed any more");
    if (!report.patch?.diff) throw new Refused("the run produced no change");
    if (report.patch.base !== job.base) throw new Refused("the patch is against another commit than the job's");
    const info = await api.project(project);
    // A person has to see a diff before it becomes public, and there is no step for that yet.
    if (info.visibility === "public") throw new Refused("the project is public; I only publish to private and internal ones");
    await checkAccount(project);

    const marker = `Moose-Job: ${job.id}`;
    const head = (await api.branch(project, branch))?.commit;
    let sha = head?.message.includes(marker) ? head.id : undefined;
    if (!sha) {
      // The branch holds nothing of anyone else's: new, or still at the commit Moose published.
      if (head ? head.id !== change.headSha || head.id !== job.base : change.headSha !== null) {
        throw new Refused(`someone else changed or removed \`${branch}\`, so I did not write to it`);
      }
      const diff = Buffer.from(report.patch.diff, "base64");
      const files = parsePatch(diff);
      const ci = info.ci_config_path || ".gitlab-ci.yml";
      const denied = [...DENIED_PATHS, ...repo.denyPaths, ...(ci.includes("@") || ci.includes("://") ? [] : await ciFiles(project, ci, job.base))];
      checkPatch(files, { bytes: diff.length, maxBytes: cfg.maxPatchBytes, maxFiles: cfg.maxFiles, denied });
      sha = (
        await api.commit(project, {
          branch,
          ...(!head && { start_sha: job.base }),
          commit_message: `Change requested through Moose\n\nChange: ${change.id}\n${marker}`,
          actions: await actions(project, files, job.base),
        })
      ).id;
    }
    const text = description(change, report);
    const existing = await api.mergeRequestFrom(project, branch);
    if (existing) {
      await api.describeMergeRequest(project, existing.iid, text);
      return { sha, mr: existing };
    }
    const title = inert(redact(change.instruction).text.replace(/\s+/g, " ").trim().slice(0, 70));
    const mr = await api.createMergeRequest(project, {
      source_branch: branch,
      target_branch: change.targetBranch,
      title: `Draft: ${title}`,
      description: text,
      remove_source_branch: true,
    });
    return { sha, mr };
  }

  return { publish };
}
