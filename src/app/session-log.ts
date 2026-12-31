import type { Logger } from "pino";
import { z } from "zod";
import { PgLateTasks } from "../a2a/late.js";
import type { Config } from "../config/index.js";
import { reviewJobSpecSchema } from "../job-queue/protocol.js";
import { SessionLog } from "../sessions/log.js";
import { Places, type PlacesOptions } from "../sessions/places.js";
import type { Transactor } from "../store/index.js";
import type { Job } from "../store/jobs.js";
import { sessionKey } from "../store/sessions.js";

/** What a review and a command job have in common, of any version. */
const onRequest = z.object(reviewJobSpecSchema.pick({ provider: true, project: true, iid: true }).shape);
const onRepo = z.object({ repo: z.string() });

/** The session log (docs/design/033-session-log.md); undefined unless `sessionLog.enabled`. */
export function createSessionLog(o: PlacesOptions & {
  cfg: Pick<Config, "sessionLog" | "gitlab" | "github" | "codeChanges">;
  /** Config validation has made sure of it. */
  db: Transactor | undefined;
  log: Pick<Logger, "info" | "warn">;
}): SessionLog | undefined {
  const { cfg, db, log } = o;
  if (!cfg.sessionLog.enabled || !db) return undefined;
  const gitlabHost = cfg.gitlab ? new URL(cfg.gitlab.baseUrl).host : "";
  const githubHost = cfg.github ? new URL(cfg.github.webUrl).host : "";
  const late = new PgLateTasks();
  return new SessionLog({
    db,
    log,
    places: new Places(o),
    // A review runs in a session of its own; its end belongs to the merge request's.
    jobKey(job: Job) {
      const { data: on } = onRequest.safeParse(job.spec);
      return on && (on.provider === "github" ? sessionKey.githubPr(githubHost, on.project, on.iid) : sessionKey.gitlabMr(gitlabHost, on.project, on.iid));
    },
    jobPlace(job: Job) {
      const { data: on } = onRequest.safeParse(job.spec);
      if (on) return on.provider === "github" ? `github:${githubHost}:${on.project}` : `gitlab:${gitlabHost}:${on.project}`;
      const { data: code } = onRepo.safeParse(job.spec);
      const project = code && cfg.codeChanges?.repos[code.repo]?.project;
      return project && `gitlab:${gitlabHost}:${project}`;
    },
    onErase: (tx, keys) => late.drop(tx, keys),
  });
}
