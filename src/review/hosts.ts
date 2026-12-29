import { ForgeError } from "../integrations/forge-error.js";
import type { GithubApi } from "../integrations/github.js";
import type { GitlabApi } from "../integrations/gitlab.js";
import type { ReviewApi } from "./index.js";

/** Review's calls, each to the host its project is on. */
export function byProject(o: { gitlab?: GitlabApi; github?: GithubApi; githubRepos: readonly string[] }): ReviewApi {
  const repos = new Set(o.githubRepos.map((r) => r.toLowerCase()));
  const of = (project: string): GitlabApi | GithubApi => {
    const api = repos.has(project.toLowerCase()) ? o.github : o.gitlab;
    if (!api) throw new ForgeError(`no code host is configured for ${project}`, 422);
    return api;
  };
  return {
    me: (p) => of(p).me(),
    project: (p) => of(p).project(p),
    mergeRequest: (p, n) => of(p).mergeRequest(p, n),
    pipelineJobs: (p, id) => of(p).pipelineJobs(p, id),
    jobTrace: (p, id) => of(p).jobTrace(p, id),
    commitParents: (p, sha) => of(p).commitParents(p, sha),
    openMergeRequests: (p, since) => of(p).openMergeRequests(p, since),
    // Wildcards are GitLab's alone.
    openGroupMergeRequests: (group, since) => {
      if (!o.gitlab) throw new ForgeError("no GitLab is configured", 422);
      return o.gitlab.openGroupMergeRequests(group, since);
    },
    diffs: (p, n) => of(p).diffs(p, n),
    discussions: (p, n) => of(p).discussions(p, n),
    resolveDiscussion: (p, n, id) => of(p).resolveDiscussion(p, n, id),
    file: (p, file, ref) => of(p).file(p, file, ref),
  };
}
