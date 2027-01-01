import type { Logger } from "pino";
import { PermanentError, type Handler } from "../inbox/worker.js";
import { inFlow } from "../sessions/cause.js";
import type { Transactor } from "../store/index.js";
import type { JobKind, WorkspaceJobs } from "../store/jobs.js";

// The inbox takes one handler per kind of event: this one hands each finished job to the handler of the job's kind.

export function jobDoneHandler(o: { db: Transactor; jobs: Pick<WorkspaceJobs, "get">; byKind: Partial<Record<JobKind, Handler>>; log: Pick<Logger, "warn"> }): Handler {
  const jobId = (e: { payload: unknown }) => String((e.payload as { jobId?: unknown }).jobId);
  const kindOf = (id: string) => o.db.transaction(async (tx) => (await o.jobs.get(tx, id))?.kind);
  const handlers = Object.values(o.byKind);
  // The longest schedule: one waits for GitLab through an outage.
  const backoffMs = handlers.map((h) => h.backoffMs ?? []).sort((a, b) => b.length - a.length)[0];
  return {
    ...(backoffMs?.length && { backoffMs }),
    async run(batch) {
      const unhandled = [];
      for (const e of batch.events) {
        if (batch.signal.aborted) return;
        const kind = await kindOf(jobId(e));
        const handler = kind && o.byKind[kind];
        if (handler) {
          const commit = await inFlow(e, () => handler.run({ ...batch, events: [e] }));
          if (commit) await batch.complete([e], commit);
        } else if (kind) {
          unhandled.push({ jobId: jobId(e), kind });
        } else {
          o.log.warn({ jobId: jobId(e) }, "a finished job that is gone");
          await batch.complete([e]);
        }
      }
      // Its feature is off: a dead letter keeps the result; an operator revives it (docs/database.md).
      if (unhandled.length) throw new PermanentError(`nothing handles ${unhandled.map((u) => `${u.kind} job ${u.jobId}`).join(", ")}`);
    },
    async dead(tx, events, error) {
      for (const e of events) {
        const kind = (await o.jobs.get(tx, jobId(e)))?.kind;
        await (kind && o.byKind[kind])?.dead?.(tx, [e], error);
      }
    },
  };
}
