import { z } from "zod";

// Write controls (docs/write-controls.md): who may stop and resume, and the change freezes.

const slackUser = z.string().regex(/^[UW][A-Z0-9]{2,}$/, "a Slack user id (U…)");
const value = z.string().min(1);

const WALL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const wall = z
  .string()
  .regex(WALL, "a local time, YYYY-MM-DDTHH:mm")
  .refine((s) => {
    // Date.parse rolls 30 February into March: only a date that reads back as written is one.
    const at = Date.parse(`${s}Z`);
    return !Number.isNaN(at) && new Date(at).toISOString().startsWith(s);
  }, "not a date");

/** What the zone's clock shows at `at`, as if it were UTC. */
function wallAt(zone: Intl.DateTimeFormat, at: number): number {
  const p = Object.fromEntries(zone.formatToParts(at).map((x) => [x.type, x.value]));
  return Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`);
}

/**
 * The instants a local time may mean: one, or two where the zone's clock repeats or skips it, so that a freeze takes
 * the wider reading.
 */
export function instants(local: string, timeZone: string): number[] {
  const zone = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const guess = Date.parse(`${local}Z`);
  // The offsets on both sides of a change of the clock.
  const both = [-36, 36].map((h) => {
    const near = guess + h * 3_600_000;
    return guess - (wallAt(zone, near) - near);
  });
  const exact = both.filter((t) => wallAt(zone, t) === guess);
  return exact.length ? exact : both;
}

const freezeSchema = z
  .strictObject({
    name: z.string().min(1),
    start: wall,
    end: wall,
    timeZone: z.string().refine((z) => {
      try {
        new Intl.DateTimeFormat("en-US", { timeZone: z });
        return true;
      } catch {
        return false;
      }
    }, "not an IANA time zone"),
    // Unset: everything. Strict, so a misspelt key does not widen or narrow a freeze unnoticed.
    scope: z.strictObject({ cluster: value.optional(), service: value.optional(), actionType: value.optional() }).prefault({}),
  })
  .transform((f, ctx) => {
    let start: Date;
    let end: Date;
    try {
      start = new Date(Math.min(...instants(f.start, f.timeZone)));
      end = new Date(Math.max(...instants(f.end, f.timeZone)));
    } catch {
      // The time zone or a time is already reported.
      return z.NEVER;
    }
    if (!(start < end)) ctx.addIssue({ code: "custom", path: ["end"], message: "must be after start" });
    return { name: f.name, start, end, scope: f.scope };
  });

export const writeControlsSchema = z
  .strictObject({
    // Who may stop and resume.
    sre: z.array(slackUser).default([]),
    // Who may exempt one action from a freeze (not their own).
    onCall: z.array(slackUser).default([]),
    // Where stops, resumes and exemptions are announced.
    notifyChannel: z.string().min(1).optional(),
    // Resuming a stop takes a second SRE, unless its scope names one of these clusters.
    nonProdClusters: z.array(value).default([]),
    // The API's callers: each SRE's own Bearer key, from the env var named here.
    apiKeys: z.record(slackUser, z.strictObject({ keyFromEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/, "an env var name") })).default({}),
    freezes: z.array(freezeSchema).default([]),
  })
  .prefault({});

export type WriteControlsConfig = z.infer<typeof writeControlsSchema>;

export function writeControlsIssues(cfg: {
  writeControls: WriteControlsConfig;
  database?: unknown;
  o2Gateway: { enabled: boolean };
  jobsApi: { enabled: boolean };
}): { path: (string | number)[]; message: string }[] {
  const w = cfg.writeControls;
  const issues: { path: (string | number)[]; message: string }[] = [];
  const add = (path: string, message: string) => issues.push({ path: ["writeControls", ...(path ? [path] : [])], message });
  const set = w.sre.length || w.onCall.length || w.freezes.length || Object.keys(w.apiKeys).length || w.nonProdClusters.length || w.notifyChannel;
  // Without the database nothing is gated, and a stop someone believes in would not exist.
  if (set && !cfg.database) add("", "needs database: stops are kept there");
  if (w.sre.length && new Set(w.sre).size < 2) add("sre", "needs two people: resuming production takes a second one");
  if (w.sre.length && !w.notifyChannel) add("notifyChannel", "needed with sre: stops and resumes are announced there");
  if (Object.keys(w.apiKeys).some((u) => !w.sre.includes(u))) add("apiKeys", "every key's user must be in sre");
  if (Object.keys(w.apiKeys).length && !cfg.o2Gateway.enabled && !cfg.jobsApi.enabled) add("apiKeys", "needs o2Gateway or jobsApi enabled: the API is on their port");
  return issues;
}
