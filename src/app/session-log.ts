import type { Logger } from "pino";
import { z } from "zod";
import { PgLateTasks } from "../a2a/late.js";
import type { Config } from "../config/index.js";
import { PgInbox } from "../inbox/pg.js";
import { reviewJobSpecSchema } from "../job-queue/protocol.js";
import { jobEnded } from "../job-queue/queue.js";
import { SessionLog } from "../sessions/log.js";
import { Places, type PlacesOptions } from "../sessions/places.js";
import type { Transactor, Tx } from "../store/index.js";
import type { Job } from "../store/jobs.js";
import { sessionKey } from "../store/sessions.js";

/** What a review and a command job have in common, of any version. */
const onRequest = z.object(reviewJobSpecSchema.pick({ provider: true, project: true, iid: true }).shape);
const onRepo = z.object({ repo: z.string() });

type Hosts = Pick<Config, "gitlab" | "github" | "codeChanges">;
const hostsOf = (cfg: Hosts) => ({ gitlabHost: cfg.gitlab ? new URL(cfg.gitlab.baseUrl).host : "", githubHost: cfg.github ? new URL(cfg.github.webUrl).host : "" });

/** Whose code a job is about (`Places`). */
export function jobPlaceOf(cfg: Hosts): (job: Pick<Job, "spec">) => string | undefined {
  const { gitlabHost, githubHost } = hostsOf(cfg);
  return (job) => {
    const { data: on } = onRequest.safeParse(job.spec);
    if (on) return on.provider === "github" ? `github:${githubHost}:${on.project}` : `gitlab:${gitlabHost}:${on.project}`;
    const { data: code } = onRepo.safeParse(job.spec);
    const project = code && cfg.codeChanges?.repos[code.repo]?.project;
    return project && `gitlab:${gitlabHost}:${project}`;
  };
}

/** The session log (docs/design/033-session-log.md); undefined unless `sessionLog.enabled`. */
export function createSessionLog(
  o: PlacesOptions & {
    cfg: Pick<Config, "sessionLog" | "gitlab" | "github" | "codeChanges" | "review">;
    /** Config validation has made sure of it. */
    db: Transactor | undefined;
    /** `secrets.sessionLogKey`. */
    key?: string | undefined;
    log: Pick<Logger, "info" | "warn">;
    /** What else a deletion clears (SessionLog's `onErase`). */
    onErase?: (tx: Tx, keys: string[]) => Promise<void>;
  },
): SessionLog | undefined {
  const { cfg, db, log } = o;
  if (!cfg.sessionLog.enabled || !db) return undefined;
  const { gitlabHost, githubHost } = hostsOf(cfg);
  const late = new PgLateTasks();
  const inbox = new PgInbox();
  return new SessionLog({
    db,
    log,
    places: new Places(o),
    // A review runs in a session of its own; its end belongs to the merge request's.
    jobKey(job) {
      const { data: on } = onRequest.safeParse(job.spec);
      return on && (on.provider === "github" ? sessionKey.githubPr(githubHost, on.project, on.iid) : sessionKey.gitlabMr(gitlabHost, on.project, on.iid));
    },
    jobPlace: jobPlaceOf(cfg),
    jobEnded: {
      kinds: [...(cfg.codeChanges ? (["code"] as const) : []), ...(cfg.review && cfg.review.mode !== "off" ? (["review", "command"] as const) : [])],
      wake: (tx, job) => jobEnded(inbox, tx, job),
    },
    onErase: async (tx, keys) => {
      await late.drop(tx, keys);
      await o.onErase?.(tx, keys);
    },
    runs: cfg.sessionLog.runs,
    key: o.key,
  });
}
