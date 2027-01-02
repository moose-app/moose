import type { Logger } from "pino";
import { pathMatches } from "../guardrails/patch.js";
import type { ReviewConfig } from "../config/review.js";
import type { GitlabApi } from "../integrations/gitlab.js";
import type { JiraClient } from "../integrations/jira.js";
import { redact } from "../integrations/redact.js";
import type { Transactor } from "../store/index.js";
import { wellFormed } from "../db/json.js";
import { incidentsNaming, type Refs } from "./store.js";

// What the engine is told besides the diff: the CI plan, the services the change touches and what is known of them.

export type ContextApi = Pick<GitlabApi, "project" | "mergeRequest" | "pipelineJobs" | "jobTrace" | "commitParents">;

export interface ContextSources {
  cfg: ReviewConfig;
  api: ContextApi;
  db: Transactor;
  catalog?: { byRepo(project: string, path?: string): { matched: boolean; service?: { name: string; team: string } } };
  jira?: Pick<JiraClient, "findOpen">;
  log: Pick<Logger, "warn">;
}

/** Under the engine's default artifact limit of 50,000 characters. */
const MAX_CONTEXT = 45_000;
const MAX_PATHS = 50;
const MAX_PLAN_JOBS = 3;

const line = (s: string) => wellFormed(redact(s).text.replace(/\s+/g, " ").trim().slice(0, 200));

/** Each source that fails is left out: a review without it beats no review. */
export async function gather(o: ContextSources, mr: { project: string; iid: number; sha: string; title: string }, paths: string[]): Promise<{ text: string; refs: Refs }> {
  const attempt = async <T>(what: string, fn: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      o.log.warn({ project: mr.project, iid: mr.iid, source: what, err: (err as Error).message }, "review context source left out");
      return fallback;
    }
  };

  const services = new Map<string, string>();
  for (const path of paths.slice(0, MAX_PATHS)) {
    const found = o.catalog?.byRepo(mr.project, path);
    if (found?.matched && found.service) services.set(found.service.name, found.service.team);
  }
  const names = [...services.keys()];

  // Internal records must not reach a repository anyone can read.
  const internal = await attempt("project", async () => (await o.api.project(mr.project)).visibility !== "public", false);
  const incidents = internal && o.cfg.context.incidents ? await attempt("incidents", () => o.db.transaction((tx) => incidentsNaming(tx, names)), []) : [];
  const tickets = new Map<string, Refs["tickets"][number]>();
  if (internal && o.jira) {
    for (const project of o.cfg.context.jiraProjects) {
      for (const words of (names.length ? names : [mr.title]).slice(0, 3)) {
        for (const t of await attempt("jira", () => o.jira!.findOpen(project, words, 3), [])) tickets.set(t.key, { key: t.key, summary: line(t.summary), url: t.url });
      }
    }
  }
  const refs: Refs = {
    services: internal ? names.map((name) => ({ name, team: services.get(name)! })) : [],
    incidents: incidents.map((i) => ({ title: line(i.title), url: i.url })),
    tickets: [...tickets.values()].slice(0, 5),
  };

  const plan = await attempt("ci plan", () => planLogs(o, mr), []);
  const section = (title: string, items: string[]) => (items.length ? `## ${title}\n${items.join("\n")}` : "");
  const text = [
    section(
      "Services this change touches",
      refs.services.map((s) => `- ${s.name} (team ${s.team})`),
    ),
    section(
      "Past incidents of these services",
      refs.incidents.map((i) => `- ${i.title}`),
    ),
    section(
      "Open tickets that may be related",
      refs.tickets.map((t) => `- ${t.key}: ${t.summary}`),
    ),
  ]
    .filter(Boolean)
    .join("\n\n");
  // The end of a log carries the plan's summary.
  const room = Math.floor((MAX_CONTEXT - text.length - 200 * plan.length) / (plan.length || 1));
  const logs = plan.map((j) => `## CI job ${line(j.name)}\n${j.trace.slice(-room)}`);
  return { text: wellFormed([text, ...logs].filter(Boolean).join("\n\n").slice(0, MAX_CONTEXT)), refs };
}

const ENDED = ["success", "failed", "manual"];
const COMING = ["created", "waiting_for_resource", "preparing", "pending", "running"];

/** The plan jobs of the head's pipeline; undefined while it has none. */
async function headPlanJobs(o: Pick<ContextSources, "cfg" | "api">, mr: { project: string; iid: number; sha: string }) {
  if (!o.cfg.planJobs.length) return [];
  const p = (await o.api.mergeRequest(mr.project, mr.iid))?.head_pipeline;
  if (!p) return undefined;
  // A merged-results pipeline runs on a temporary commit that merges the head.
  if (p.sha !== mr.sha && !(await o.api.commitParents(mr.project, p.sha)).includes(mr.sha)) return undefined;
  return (await o.api.pipelineJobs(mr.project, p.id)).filter((j) => o.cfg.planJobs.some((g) => pathMatches(g, j.name.replace(/\//g, " "))));
}

/** What is still to come: the head's `plan`, or its `pipeline` itself. */
export async function planPending(o: Pick<ContextSources, "cfg" | "api">, mr: { project: string; iid: number; sha: string }): Promise<"plan" | "pipeline" | undefined> {
  const jobs = await headPlanJobs(o, mr);
  if (!jobs) return "pipeline";
  return jobs.some((j) => COMING.includes(j.status)) ? "plan" : undefined;
}

/** The logs of the head pipeline's plan jobs that have ended. */
async function planLogs(o: ContextSources, mr: { project: string; iid: number; sha: string }): Promise<{ name: string; trace: string }[]> {
  const out = [];
  for (const j of ((await headPlanJobs(o, mr)) ?? []).filter((j) => ENDED.includes(j.status)).slice(0, MAX_PLAN_JOBS)) {
    // eslint-disable-next-line no-control-regex
    const trace = redact((await o.api.jobTrace(mr.project, j.id)).replace(/\x1b\[[0-9;]*[A-Za-z]|\0/g, "")).text;
    if (trace.trim()) out.push({ name: j.name, trace });
  }
  return out;
}
