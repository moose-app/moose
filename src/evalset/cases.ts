// Eval cases from triage's run records and reason labels (docs/design/006-alert-triage.md §12). Real cases stay in
// internal storage: they are written outside any git checkout, and the holdout set apart from the dev set.
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import type { ArtifactStore } from "../artifacts/index.js";
import type { AlertEvent } from "../triage/event.js";
import type { TriageOutput } from "../triage/output.js";
import { FEEDBACK_LABELS, type FeedbackLabel } from "../triage/render.js";
import { outcomeDir, recordKey } from "../triage/service.js";

export const OUTCOME_KINDS = ["alert_resolved", "ticket_closed", "mr_merged", "mr_reverted"] as const;
export type OutcomeKind = (typeof OUTCOME_KINDS)[number];

export interface Outcome {
  kind: OutcomeKind;
  at: string;
  ref?: string;
}

export interface Label {
  label: FeedbackLabel;
  user: string;
  at: string;
  record: string;
  /** The verdict the label was clicked on. */
  verdict?: TriageOutput["verdict"];
  note?: string;
}

export interface EvalCase {
  v: 1;
  id: string;
  record: string;
  /** Who may see it: the places it was triaged in, taken as private (src/sessions/visibility.ts). */
  audience: { kind: "place"; place: string }[];
  /** All a replay gives the model: no answer, thread reply, note or outcome. */
  input: { alert: AlertEvent; groups?: { groupKey: string; labels: Record<string, string> }[]; message?: string };
  /** What a replay is graded against: the last label of the firing, and the verdict it was given on. */
  expected: { label: FeedbackLabel; verdict: TriageOutput["verdict"]; note?: string };
  history: Label[];
  outcomes: Outcome[];
}

interface StoredRun {
  alert: AlertEvent;
  threads?: { channel: string }[];
  groups?: { groupKey: string; labels: Record<string, string> }[];
  message?: string;
  requested?: boolean;
  /** Context a case doesn't hold: the incident's other alerts, a request's thread, an earlier incident update. */
  incident?: string[];
  thread?: boolean;
  superseded?: unknown[];
  phases?: { full?: { output?: TriageOutput }; firstLook?: { output?: TriageOutput } };
}

export interface ExportSummary {
  /** Triaged firings with an answer. */
  triaged: number;
  labelled: number;
  /** Labelled firings left out: their runs read more than a case holds. */
  skipped: number;
  dev: number;
  holdout: number;
}

const json = async <T>(store: ArtifactStore, key: string): Promise<T | undefined> => {
  const got = await store.get(key);
  if (!got) return undefined;
  try {
    return JSON.parse(got.body) as T;
  } catch {
    return undefined;
  }
};

const shown = (r: StoredRun) => r.phases?.full?.output ?? r.phases?.firstLook?.output;

/** Every labelled firing of the store as a case. A firing without a label is no case: silence is not success. */
export async function buildCases(store: ArtifactStore): Promise<{ cases: EvalCase[]; triaged: number; skipped: string[] }> {
  const { keys } = await store.list("triage/");
  const under = (dir: string) => keys.filter((k) => k.startsWith(`${dir}/`) && k.endsWith(".json")).sort();
  // A `triage again` has a record of its own: one firing, one case.
  const firings = new Map<string, { record: string; run: StoredRun }[]>();
  for (const key of keys.filter((k) => k.endsWith("/run.json")).sort()) {
    const run = await json<StoredRun>(store, key);
    if (!run?.alert || !shown(run)) continue;
    const base = recordKey(run.alert);
    firings.set(base, [...(firings.get(base) ?? []), { record: key.slice(0, -"/run.json".length), run }]);
  }
  const cases: EvalCase[] = [];
  const skipped: string[] = [];
  for (const [base, records] of firings) {
    const history: Label[] = [];
    for (const { record } of records) {
      const notes = [];
      for (const k of under(`${record}/notes`)) notes.push(await json<Label>(store, k));
      for (const k of under(`${record}/feedback`)) {
        const f = await json<Label>(store, k);
        if (!f || !FEEDBACK_LABELS.includes(f.label)) continue;
        history.push({ label: f.label, user: f.user, at: f.at, record, ...(f.verdict && { verdict: f.verdict }) });
      }
      // Each note goes to its author's latest click of that label before it.
      for (const n of notes) {
        const of =
          n &&
          history
            .filter((h) => h.record === record && h.user === n.user && h.label === n.label && h.at <= n.at)
            .sort((a, b) => a.at.localeCompare(b.at))
            .at(-1);
        if (of) of.note = n.note!;
      }
    }
    history.sort((a, b) => a.at.localeCompare(b.at));
    const last = history.at(-1);
    if (!last) continue;
    const { run } = records.find((r) => r.record === last.record)!;
    const id = base.slice("triage/".length).replace("/", "_");
    if (run.incident?.length || run.thread || run.superseded?.length) {
      skipped.push(id);
      continue;
    }
    const outcomes: Outcome[] = [];
    for (const dir of new Set([base, ...records.map((r) => r.record)])) {
      for (const k of under(outcomeDir(dir))) {
        const o = await json<Outcome>(store, k);
        if (o) outcomes.push(o);
      }
    }
    // A requested run of O2's post read it as it was by then, its recovery perhaps written in.
    const message = run.requested && run.alert.identity === "o2" ? undefined : run.message;
    cases.push({
      v: 1,
      id,
      record: base,
      audience: [...new Set([run.alert.channel, ...(run.threads ?? []).map((t) => t.channel)])].map((c) => ({ kind: "place", place: `slack:${c}` })),
      input: {
        alert: { ...run.alert, status: "firing", edited: false, refireCount: 0 },
        ...(run.groups && { groups: run.groups }),
        ...(message && { message }),
      },
      expected: { label: last.label, verdict: last.verdict ?? shown(run)!.verdict, ...(last.note && { note: last.note }) },
      history,
      outcomes: outcomes.sort((a, b) => a.at.localeCompare(b.at)),
    });
  }
  return { cases, triaged: firings.size, skipped };
}

/** `path` with its symlinks followed, as far as it exists. */
const real = (path: string): string => (existsSync(path) ? realpathSync(path) : join(real(dirname(path)), basename(path)));

/** A real case must not end up in a repository. */
function outside(dir: string): string {
  const full = real(resolve(dir));
  for (let d = full; ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) throw new Error(`${dir} is inside a git checkout: cases stay in internal storage`);
    if (d === dirname(d)) return full;
  }
}

const within = (a: string, b: string) => !relative(a, b).startsWith("..");

/**
 * Writes firings that started before `holdoutFrom` to `dev`, the rest to `holdout`. The two directories are apart, so
 * that whatever proposes changes from the dev set can be given that one alone.
 */
export async function exportCases(store: ArtifactStore, o: { dev: string; holdout: string; holdoutFrom: Date }): Promise<ExportSummary> {
  const dev = outside(o.dev);
  const holdout = outside(o.holdout);
  const apart = (a: string, b: string) => {
    if (within(a, b) || within(b, a)) throw new Error("the dev and holdout directories must be apart");
  };
  apart(dev, holdout);
  const { cases, triaged, skipped } = await buildCases(store);
  for (const dir of [dev, holdout]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Again: a link whose target didn't exist resolves only now.
  apart(outside(dev), outside(holdout));
  const summary = { triaged, labelled: cases.length + skipped.length, skipped: skipped.length, dev: 0, holdout: 0 };
  // An earlier export may have written a firing that is left out now.
  for (const id of skipped) for (const dir of [dev, holdout]) rmSync(join(dir, `${id}.json`), { force: true });
  for (const c of cases) {
    const held = c.input.alert.firingStartedAt / 1000 >= o.holdoutFrom.getTime();
    summary[held ? "holdout" : "dev"]++;
    // A moved cutoff leaves no copy on the other side.
    rmSync(join(held ? dev : holdout, `${c.id}.json`), { force: true });
    writeFileSync(join(held ? holdout : dev, `${c.id}.json`), `${JSON.stringify(c, null, 2)}\n`, { mode: 0o600 });
  }
  return summary;
}
