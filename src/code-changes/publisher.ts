import { parseAllDocuments } from "yaml";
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
  "me" | "member" | "project" | "branch" | "file" | "fileMode" | "commit" | "mergeRequest" | "mergeRequestFrom" | "createMergeRequest" | "describeMergeRequest"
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

/** Untrusted text shown as it is: no link, image, mention or quick action is live in a code block. */
const fenced = (text: string, max: number) => {
  const body = redact(text).text.slice(0, max).replace(/\r\n|[\r\u2028\u2029]/g, "\n");
  const fence = "`".repeat(Math.max(2, ...(body.match(/`+/g) ?? []).map((run) => run.length)) + 1);
  return `${fence}text\n${body}\n${fence}`;
};

export const checksText = (checks: CodeJobReport["checks"]): string =>
  checks.length
    ? checks.map((c) => `- ${c.name.replace(/[^\w .:-]/g, "?")}: ${c.status.replace(/[^\w]/g, "?")}`).join("\n")
    : "No checks were run: none are configured for this repository, or the run did not get that far.";

function description(change: CodeChange, report: CodeJobReport): string {
  return [
    `Requested by: ${inert(change.requester)}`,
    `Request:\n${quoted(change.instruction, 4000)}`,
    `Checks run by the runner on this patch:\n${checksText(report.checks)}`,
    ...(report.claim ? [`The coding agent's own summary (not verified):\n${fenced(report.claim, 4000)}`] : []),
    ...(report.costUsd !== undefined ? [`Model cost of the last run: $${report.costUsd.toFixed(2)}`] : []),
    "A person reviews and merges this. The requester's approval alone is not enough: someone else must approve too.",
    `Change \`${change.id}\`.`,
  ].join("\n\n");
}

function unresolved(value: unknown): never {
  throw new Refused(`the CI configuration includes ${JSON.stringify(value)}, which I cannot resolve to one file, so I cannot tell which files to protect`);
}

/** A path of this repository that an include names. A glob or variable may name any file, so it is refused. */
function localPath(value: unknown): string {
  if (typeof value !== "string" || /[*$]/.test(value)) unresolved(value);
  return value.replace(/^(?:\.?\/)+/, "");
}

/** Whether `name` is this project, as a CI file may write it. */
const isProject = (name: string, project: string) => name.toLowerCase() === project.toLowerCase() || /^\$\{?CI_PROJECT_PATH\}?$/.test(name);

/** Whether a URL or component names this project: at segment boundaries, so that `group/app-templates` is another. */
function names(via: string, project: string): boolean {
  const path = project.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|/)${path}(?:/|@|$)`, "i").test(via.replace(/%2f/gi, "/"));
}

/** This repository's files named by `include` anywhere in a CI file. */
function includesOf(doc: unknown, project: string, out: string[] = [], depth = 0): string[] {
  if (depth > 20 || doc === null || typeof doc !== "object") return out;
  for (const [key, value] of Object.entries(doc)) {
    if (key === "include") {
      for (const item of [value].flat()) {
        if (typeof item === "string") {
          if (!item.includes("://")) out.push(localPath(item));
          continue;
        }
        const { local, project: from, file, component, remote } = (item ?? {}) as Record<string, unknown>;
        if (local !== undefined) out.push(localPath(local));
        if (from !== undefined) {
          if (typeof from === "string" && isProject(from, project)) out.push(...[file].flat().map(localPath));
          else if (typeof from !== "string" || from.includes("$")) unresolved(from);
        }
        // This project named through a URL or a component: which file that is, I cannot tell.
        for (const via of [component, remote]) {
          if (typeof via === "string" && (names(via, project) || /\$\{?CI_PROJECT_/.test(via))) unresolved(via);
        }
      }
    }
    includesOf(value, project, out, depth + 1);
  }
  return out;
}

/** The CI file in the project's own repository. One kept elsewhere may include this repository's files. */
function ciPath(configured: string, project: string): string {
  const [path, from] = (configured || ".gitlab-ci.yml").split("@");
  if (path!.includes("://") || (from !== undefined && !isProject(from.split(":")[0]!, project))) {
    throw new Refused("the CI configuration lives outside this repository, so I cannot tell which files it includes");
  }
  return path!.replace(/^(?:\.?\/)+/, "");
}

export interface PublishHooks {
  /** Why nothing may be written now; asked right before each write. */
  gate: () => Promise<string | undefined>;
  /** The change's commit is on its branch. */
  committed: (sha: string) => Promise<void>;
}

export function createPublisher(o: { cfg: CodeChangesConfig; api: PublishApi; commentBot: () => Promise<{ id: number }> }) {
  const { cfg, api } = o;

  /** The publishing account must not be able to merge into or push to a protected branch. */
  async function checkAccount(project: string): Promise<void> {
    const me = await api.me();
    if (me.id === (await o.commentBot()).id) throw new Refused("the publishing account is the comment account; it must be a second one");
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

  /** The project's CI file and every file of this repository it includes. */
  async function ciFiles(project: string, root: string, ref: string): Promise<string[]> {
    const paths = [root];
    for (let i = 0; i < paths.length && i < MAX_CI_FILES; i++) {
      const file = await api.file(project, paths[i]!, ref);
      // A missing include stays listed: creating it would change the CI configuration.
      if (!file) continue;
      let docs: unknown[];
      try {
        // A `spec:` header makes a second document.
        const parsed = parseAllDocuments(Buffer.from(file.content, "base64").toString("utf8"), { logLevel: "error", merge: true });
        docs = [parsed].flat().map((d) => {
          if (d.errors.length) throw d.errors[0];
          return d.toJS();
        });
      } catch {
        throw new Refused(`I cannot read the CI file ${paths[i]}, so I cannot tell which files it includes`);
      }
      for (const p of includesOf(docs, project)) if (!paths.includes(p)) paths.push(p);
    }
    if (paths.length > MAX_CI_FILES) throw new Refused("the CI configuration includes too many files to check");
    return paths;
  }

  async function actions(project: string, files: FileChange[], base: string): Promise<GitlabCommitAction[]> {
    const out: GitlabCommitAction[] = [];
    for (const f of files) {
      const old = f.action === "create" ? undefined : await read(project, f.path, base);
      // An update keeps the mode, so a link's new content is a new target; a patch need not state the mode.
      if (old) {
        const mode = await api.fileMode(project, f.path, base);
        if (mode === undefined) throw new Refused(`${f.path}: I cannot read its type, so I do not publish it`);
        if (mode !== "100644" && mode !== "100755") throw new Refused(`${f.path}: only regular files are published, not links or submodules (mode ${mode})`);
      }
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
  async function publish(change: CodeChange, job: { id: string; base: string }, report: CodeJobReport, hooks: PublishHooks): Promise<Published> {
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
      // The branch outlives a closed merge request: nothing goes onto a rejected change.
      if (change.mrIid && (await api.mergeRequest(project, change.mrIid))?.state !== "opened") throw new Refused("the merge request is merged or closed");
      const diff = Buffer.from(report.patch.diff, "base64");
      const files = parsePatch(diff);
      const ci = ciPath(info.ci_config_path ?? "", project);
      const denied = [...DENIED_PATHS, ...repo.denyPaths, ...(await ciFiles(project, ci, job.base))];
      checkPatch(files, { bytes: diff.length, maxBytes: cfg.maxPatchBytes, maxFiles: cfg.maxFiles, denied });
      const commit = {
        branch,
        ...(!head && { start_sha: job.base }),
        commit_message: `Change requested through Moose\n\nChange: ${change.id}\n${marker}`,
        actions: await actions(project, files, job.base),
      };
      const held = await hooks.gate();
      if (held) throw new Refused(held);
      sha = (await api.commit(project, commit)).id;
    }
    // Known before the merge request: a failure from here on must not make the branch look like someone else's.
    await hooks.committed(sha);
    const text = description(change, report);
    const existing = await api.mergeRequestFrom(project, branch);
    const held = await hooks.gate();
    if (held) throw new Refused(`${held}; the commit is on \`${branch}\`, and I did not ${existing ? "update" : "open"} a merge request`);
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
