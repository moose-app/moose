import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";

// Known cases: one YAML file each, matched exactly on the rule name and label values (docs/design/013 §3).

const Case = z.object({
  id: z.string().min(1),
  // Only active cases match.
  status: z.enum(["candidate", "active", "retired"]),
  match: z.object({ alert: z.string().min(1), labels: z.record(z.string(), z.string()).default({}) }),
  note: z.string().min(1).max(300),
  // After this time (RFC 3339) the case no longer matches. Required: a case also holds a rise in level until then.
  expires_at: z.iso.datetime({ offset: true }),
});
export type Case = z.infer<typeof Case>;

/** The cases of `dir` (*.yaml, *.yml); throws on a file that does not match the schema, so a bad case stops startup. */
export function loadCases(dir: string): Case[] {
  return readdirSync(dir)
    .filter((f) => /\.ya?ml$/.test(f))
    .sort()
    .map((f) => {
      const r = Case.safeParse(parse(readFileSync(join(dir, f), "utf8")));
      if (!r.success) throw new Error(`admission case ${f}: ${z.prettifyError(r.error)}`);
      return r.data;
    });
}

export function matchCase(cases: readonly Case[], alertName: string, labels: Record<string, string>, now: number): Case | undefined {
  return cases.find(
    (c) =>
      c.status === "active" &&
      Date.parse(c.expires_at) > now &&
      c.match.alert === alertName &&
      Object.entries(c.match.labels).every(([k, v]) => labels[k] === v),
  );
}
