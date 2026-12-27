import { setTimeout as sleep } from "node:timers/promises";
import { isProtected } from "./checks.js";
import { KubeError, type Deployment, type Kube } from "./kube.js";
import { RESTARTED, type ClaimedAction, type Result } from "./protocol.js";

// Restarting a Deployment as `kubectl rollout restart` does, after a look at its state, then watching the rollout.
// `unknown` whenever it cannot tell whether the cluster did it, or whether the rollout finished.

export const RESTARTED_AT = "kubectl.kubernetes.io/restartedAt";
const POLL_MS = 2_000;

const failed = (detail: string): Result => ({ outcome: "failed", detail });
const unknown = (detail: string): Result => ({ outcome: "unknown", detail });
const why = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 300);

/** Why the Deployment's state forbids the restart, or nothing. */
function unfit(d: Deployment, approvedAt: string): string | undefined {
  const labels = d.metadata?.labels ?? {};
  if (["app.kubernetes.io/name", "app.kubernetes.io/instance", "app.kubernetes.io/part-of"].some((k) => labels[k] !== undefined && isProtected(labels[k]))) return "that target is protected";
  if (d.metadata?.deletionTimestamp) return "it is being deleted";
  if (d.spec?.paused) return "its rollout is paused";
  if (d.spec?.replicas === 0) return "it is scaled to zero";
  const last = d.spec?.template?.metadata?.annotations?.[RESTARTED_AT];
  if (last && Date.parse(last) > Date.parse(approvedAt)) return "it was restarted after this was approved";
  return undefined;
}

/** Done, or failed by the Deployment's own deadline; nothing while it is under way. */
function rollout(d: Deployment, generation: number): Result | undefined {
  const s = d.status ?? {};
  if ((s.observedGeneration ?? 0) < generation) return undefined;
  if (s.conditions?.some((c) => c.type === "Progressing" && c.reason === "ProgressDeadlineExceeded")) return failed(`${RESTARTED}, but the rollout passed its progress deadline`);
  const want = d.spec?.replicas ?? 1;
  const updated = s.updatedReplicas ?? 0;
  return updated >= want && (s.replicas ?? 0) === updated && (s.availableReplicas ?? 0) >= updated ? { outcome: "succeeded", detail: "rollout complete" } : undefined;
}

export async function restart(a: ClaimedAction, o: { kube: Kube; rolloutMs: number; signal: AbortSignal; pollMs?: number; now?: () => Date }): Promise<Result> {
  let before: Deployment;
  try {
    before = await o.kube.get(a.namespace, a.name);
  } catch (err) {
    return failed(`nothing was changed: the Deployment was not read: ${why(err)}`);
  }
  const no = unfit(before, a.approvedAt);
  if (no) return failed(`nothing was changed: ${no}`);
  if (o.signal.aborted) return failed("nothing was changed: the executor is stopping");

  let patched: Deployment;
  try {
    patched = await o.kube.patch(a.namespace, a.name, { spec: { template: { metadata: { annotations: { [RESTARTED_AT]: (o.now?.() ?? new Date()).toISOString() } } } } });
  } catch (err) {
    // A 4xx refused it. Anything else may have been applied.
    const status = err instanceof KubeError ? err.status : undefined;
    return status && status >= 400 && status < 500 ? failed(`the cluster refused the restart: ${why(err)}`) : unknown(`the restart may or may not have been applied: ${why(err)}`);
  }

  const until = Date.now() + o.rolloutMs;
  let d = patched;
  let lost = "";
  for (;;) {
    const done = rollout(d, patched.metadata?.generation ?? 0);
    if (done) return done;
    if (Date.now() >= until) {
      // Seen unfinished at the end is a failure; a cluster that stopped answering leaves it unknown.
      return lost ? unknown(`${RESTARTED}, but the rollout was not seen to finish (last read: ${lost})`) : failed(`${RESTARTED}, but the rollout did not finish within ${Math.round(o.rolloutMs / 1000)} s`);
    }
    try {
      await sleep(o.pollMs ?? POLL_MS, undefined, { signal: o.signal });
    } catch {
      return unknown(`${RESTARTED}; the executor stopped before the rollout finished`);
    }
    try {
      d = await o.kube.get(a.namespace, a.name);
      lost = "";
    } catch (err) {
      lost = why(err);
    }
  }
}
