import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { matchesGlob } from "../catalog/match.js";
import { isObj } from "../guardrails/tools.js";
import { credentialFields } from "./credentials.js";
import type { ApiDocument, ApiOperation, SchemaAt } from "./document.js";

// The rules file of an API (docs/design/024-api-operations.md §6): what is refused even with an approval. It names
// operations of a document that somebody else changes, so a name that is gone turns the API off instead of lifting a
// refusal; the lock file does the same for an operation or a field that a rule does not cover any more.

const names = z.array(z.string().min(1)).min(1);

const selector = {
  tags: names.optional(),
  except: names.optional(),
  operations: names.optional(),
  paths: names.optional(),
};
type Selector = { [K in keyof typeof selector]?: string[] | undefined };
const selects = (r: Selector) => !!(r.tags || r.operations || r.paths);

const reason = z.string().min(1);
const rulesSchema = z.strictObject({
  scope: z.record(z.string().min(1), names).default({}),
  refuse: z
    .array(
      z
        .strictObject({ ...selector, fields: names.optional(), allow_empty: z.boolean().optional(), unless: z.record(z.string().min(1), names).optional(), reason })
        .refine((r) => selects(r) || r.fields, "name tags, operations, paths or fields")
        .refine((r) => !(r.fields && r.unless), "fields and unless are two rules")
        .refine((r) => !r.unless || selects(r), "unless needs tags, operations or paths")
        .refine((r) => r.allow_empty === undefined || r.fields, "allow_empty is for fields"),
    )
    .default([]),
  refuse_reads: z.array(z.strictObject({ ...selector, reason }).refine(selects, "name tags, operations or paths")).default([]),
  allow_reads: z.array(z.string().min(1)).default([]),
  protected: names,
  flag: z
    .array(z.strictObject({ ...selector, fields: names.optional(), as: z.enum(["deletes", "grants_access", "returns_key"]) }).refine(selects, "name tags, operations or paths"))
    .default([]),
  show: z.array(z.strictObject({ operations: names, fields: names })).default([]),
  volatile: z.array(z.string().min(1)).default([]),
});
type RulesFile = z.infer<typeof rulesSchema>;
export type Flag = RulesFile["flag"][number]["as"];

const lockSchema = z.strictObject({ covered: z.record(z.string(), z.array(z.string())) });

export class RulesError extends Error {
  constructor(readonly problems: string[]) {
    super(problems.join("; "));
    this.name = "RulesError";
  }
}

/** `org_id`, `orgId` and `ORG-ID` are one name: an API is not always consistent. */
export const sameName = (a: string, b: string): boolean => plain(a) === plain(b);
const plain = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** What a step sets: each parameter and each field of its body, at any depth, with its value. */
export interface SetField {
  name: string;
  value: unknown;
}

export class ApiRules {
  /** What the file does to each operation it refuses or flags, reads included, both sorted: what the lock file holds. */
  readonly covered: Readonly<Record<string, readonly string[]>>;

  private constructor(
    private readonly file: RulesFile,
    private readonly doc: ApiDocument,
  ) {
    const covered: [string, string[]][] = [];
    for (const op of doc.operations) {
      const does = new Set<string>();
      const fields = file.refuse.some((r) => r.fields) || file.flag.some((r) => r.fields) ? fieldsOf(doc, op) : [];
      const add = (r: Selector & { fields?: string[] | undefined }, what: string) => {
        if (selects(r) && !covers(r, op)) return;
        if (!r.fields) does.add(what);
        // Each field where it stands: one that was renamed there is still known from other places.
        for (const f of r.fields ?? []) for (const x of fields) if (sameName(x.name, f)) does.add(`${what} with ${x.at}`);
      };
      for (const r of file.refuse) add(r, r.unless ? `refuse unless ${Object.keys(r.unless).sort().join(", ")}` : "refuse");
      for (const r of file.refuse_reads) add(r, "refuse read");
      for (const r of file.flag) add(r, `flag ${r.as}`);
      if (does.size) covered.push([op.name, [...does].sort()]);
    }
    this.covered = Object.fromEntries(covered.sort(([a], [b]) => (a < b ? -1 : 1)));
  }

  /**
   * `lock`: the text of the lock file. Throws a RulesError with everything that is wrong: the bot then keeps the API
   * off. `undefined` skips that check, for the command that writes it.
   */
  static load(text: string, doc: ApiDocument, lock: string | undefined): ApiRules {
    let raw: unknown;
    try {
      raw = parseYaml(text);
    } catch (err) {
      throw new RulesError([`the rules file is not YAML: ${(err as Error).message.split("\n")[0]}`]);
    }
    const parsed = rulesSchema.safeParse(raw);
    if (!parsed.success) throw new RulesError(parsed.error.issues.map((i) => `${i.path.join(".") || "rules"}: ${i.message}`));
    const rules = new ApiRules(parsed.data, doc);
    const problems = [...rules.unknownNames(), ...(lock === undefined ? [] : rules.lockProblems(lock))];
    if (problems.length) throw new RulesError(problems);
    return rules;
  }

  get scope(): Readonly<Record<string, readonly string[]>> {
    return this.file.scope;
  }

  get volatile(): readonly string[] {
    return this.file.volatile;
  }

  /** Why a change is refused, whoever approves it; undefined when no rule does. */
  refusesChange(op: ApiOperation, set: readonly SetField[]): string | undefined {
    for (const r of this.file.refuse) {
      if (selects(r) && !covers(r, op)) continue;
      if (r.fields) {
        // An empty list may be a change (it clears what the field replaces), so only the file can say that it is none.
        const hit = set.find((f) => r.fields!.some((n) => sameName(n, f.name)) && !(r.allow_empty && Array.isArray(f.value) && !f.value.length));
        if (hit) return `${r.reason} (it sets ${hit.name})`;
      } else if (r.unless) {
        // Every parameter it names, each time it is set, has one of its values; one that is not set has none.
        const ok = Object.entries(r.unless).every(([name, values]) => {
          const given = set.filter((f) => sameName(f.name, name));
          return given.length > 0 && given.every((f) => values.includes(String(f.value)));
        });
        if (!ok) return r.reason;
      } else return r.reason;
    }
    return undefined;
  }

  /** Whether a change of this operation can never be allowed, whatever it sets. */
  neverChanges(op: ApiOperation): string | undefined {
    return this.file.refuse.find((r) => !r.fields && !r.unless && covers(r, op))?.reason;
  }

  /** Why a read is refused; undefined when it may run. */
  refusesRead(op: ApiOperation): string | undefined {
    const rule = this.file.refuse_reads.find((r) => covers(r, op));
    if (rule) return rule.reason;
    if (this.file.allow_reads.some((n) => this.doc.get(n) === op)) return undefined;
    const { described, fields } = credentialFields(this.doc, op.responses);
    if (fields.length) return `its answer has a credential (${fields.slice(0, 3).join(", ")})`;
    // What the document does not say could be one.
    if (op.undescribedResponse || !described) return "the document does not describe its answer";
    return undefined;
  }

  /** What to warn about: what the file says, and what the operation itself shows. */
  flags(op: ApiOperation, set: readonly SetField[]): Set<Flag> {
    const out = new Set<Flag>();
    if (op.method === "DELETE") out.add("deletes");
    if (credentialFields(this.doc, op.responses).fields.length) out.add("returns_key");
    for (const r of this.file.flag) {
      if (covers(r, op) && (!r.fields || set.some((f) => r.fields!.some((n) => sameName(n, f.name))))) out.add(r.as);
    }
    return out;
  }

  /** The fields of the current state that the file wants on a proposal: names at the top, or JSON pointers. */
  shows(op: ApiOperation): string[] {
    return [...new Set(this.file.show.filter((r) => r.operations.some((n) => this.doc.get(n) === op)).flatMap((r) => r.fields))];
  }

  /** The first of these texts that names something protected, alone or in a list with commas. */
  protects(texts: Iterable<string>): string | undefined {
    const held = (t: string) => this.file.protected.some((p) => matchesGlob(p.toLowerCase(), t.trim().toLowerCase()));
    for (const t of texts) if (held(t) || (/[,;]/.test(t) && t.split(/[,;]/).some(held))) return t;
    return undefined;
  }

  /** Names in the file that the document does not have. */
  private unknownNames(): string[] {
    const out: string[] = [];
    const { file, doc } = this;
    const tags = new Set(doc.operations.flatMap((op) => op.tags));
    const operation = (n: string, where: string) => {
      if (!doc.get(n)) out.push(`${where}: the document has no operation "${n}"`);
    };
    const fields = (list: readonly string[], ops: readonly ApiOperation[], where: string) => {
      const known = ops.flatMap((op) => fieldsOf(doc, op));
      for (const f of list) if (!known.some((k) => sameName(k.name, f))) out.push(`${where}: no operation it covers has a field "${f}"`);
    };
    for (const key of ["refuse", "refuse_reads", "flag"] as const) {
      file[key].forEach((r: Selector & { fields?: string[] | undefined; unless?: Record<string, string[]> | undefined }, i) => {
        const where = `${key}[${i}]`;
        for (const t of r.tags ?? []) if (!tags.has(t)) out.push(`${where}: the document has no tag "${t}"`);
        for (const n of [...(r.operations ?? []), ...(r.except ?? [])]) operation(n, where);
        for (const p of r.paths ?? []) if (!doc.operations.some((op) => matchesGlob(p, op.path))) out.push(`${where}: no path matches "${p}"`);
        const ops = selects(r) ? doc.operations.filter((op) => covers(r, op)) : doc.operations;
        if (r.fields) fields(r.fields, ops, where);
        if (r.unless) fields(Object.keys(r.unless), ops, where);
      });
    }
    for (const n of file.allow_reads) operation(n, "allow_reads");
    file.show.forEach((r, i) => r.operations.forEach((n) => operation(n, `show[${i}]`)));
    fields(Object.keys(file.scope), doc.operations, "scope");
    return out;
  }

  private lockProblems(text: string): string[] {
    let lock: z.infer<typeof lockSchema>;
    try {
      lock = lockSchema.parse(JSON.parse(text));
    } catch {
      return ["the lock file is not one: write it again with `api-rules --write`"];
    }
    const gone = Object.entries(lock.covered).flatMap(([op, does]) => {
      const now = Object.hasOwn(this.covered, op) ? this.covered[op]! : [];
      const lost = does.filter((d) => !now.includes(d));
      return lost.length ? [`${op} (${lost.join("; ")})`] : [];
    });
    return gone.length ? [`no longer covered by a rule: ${gone.slice(0, 10).join(", ")}${gone.length > 10 ? ` and ${gone.length - 10} more` : ""}. Review the rules, then write the lock file again`] : [];
  }
}

export const lockText = (rules: ApiRules): string => `${JSON.stringify({ covered: rules.covered }, null, 2)}\n`;

function covers(r: Selector, op: ApiOperation): boolean {
  // By either name: an operation can be written as its method and path.
  const named = (list: readonly string[] | undefined) => !!list?.some((n) => n === op.name || n === `${op.method} ${op.path}`);
  return (op.tags.some((t) => r.tags?.includes(t)) && !named(r.except)) || named(r.operations) || !!r.paths?.some((p) => matchesGlob(p, op.path));
}

/** What an operation takes: its parameters and the fields of its body, at any depth, each with where it stands. */
function fieldsOf(doc: ApiDocument, op: ApiOperation): { name: string; at: string }[] {
  const out = op.params.map((p) => ({ name: p.name, at: `${p.in} ${p.name}` }));
  const seen = new Set<string>();
  const walk = (schema: SchemaAt, where: string): void => {
    // Where its references lead: a schema may contain itself.
    const at = doc.resolve(schema);
    if (!at || seen.has(at.pointer)) return;
    seen.add(at.pointer);
    for (const part of doc.parts(at)) {
      for (const k of ["items", "additionalProperties"] as const) {
        const x = part.node[k];
        if (isObj(x)) walk({ pointer: `${part.pointer}/${k}`, node: x }, `${where}/*`);
      }
    }
    for (const [name, list] of doc.properties(at)) {
      out.push({ name, at: `${where}/${name}` });
      for (const s of list) walk(s, `${where}/${name}`);
    }
  };
  if (op.body?.schema) walk(op.body.schema, "body");
  return out;
}
