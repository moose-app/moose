import { isObj } from "../guardrails/tools.js";
import { schemaErrors, schemaValidator } from "../runs/output.js";
import { isOutputField, type Scalar } from "./events.js";
import type { Subscription } from "./match.js";

/**
 * Checks each `where` on `output.<field>` against the output schema of the agent it names (docs/design/034 §3). Not part of
 * the configuration's checks: a schema is known once the packs are loaded. Only what the schema states under `properties`
 * counts as a field.
 */
export function outputIssues(agents: Record<string, { on: Subscription[] }>, schemaOf: (agent: string) => Record<string, unknown> | undefined): string[] {
  const issues: string[] = [];
  for (const [name, { on }] of Object.entries(agents)) {
    on.forEach((o, i) => {
      for (const [field, value] of Object.entries(o.where)) {
        if (!isOutputField(o.event, field)) continue;
        const agent = String(o.where.agent);
        const schema = schemaOf(agent);
        const why = schema ? outputFieldIssue(schema, field, value) : "the agent has no output schema";
        if (why) issues.push(`agents.${name}.on.${i}.where.${field}: ${why} (agent ${agent})`);
      }
    });
  }
  return issues;
}

/**
 * Each `requires` of `create_ticket` whose command its pack does not declare. A pack that did not load, or has another
 * digest than pinned, is no reason to stop the start: its agent is off.
 */
export function requiresIssues(
  agents: Record<string, { actions?: { create_ticket?: { requires: readonly { pack: string; digest: string; argv: readonly string[] }[] } | undefined } | undefined }>,
  packOf: (name: string) => { digest?: string; sandbox?: { tools: readonly string[] } } | undefined,
): string[] {
  return Object.entries(agents).flatMap(([name, a]) =>
    (a.actions?.create_ticket?.requires ?? []).flatMap((r, i) => {
      const pack = packOf(r.pack);
      return pack?.digest !== r.digest || pack.sandbox?.tools.includes(r.argv[0]!)
        ? []
        : [`agents.${name}.actions.create_ticket.requires.${i}.argv: ${JSON.stringify(r.argv[0])} is not one of the pack's sandbox.tools`];
    }),
  );
}

/** Likewise each `where.agent` that the configuration could not check: `known` are its own agents, `extensions` the others that answer in channels. */
export function followIssues(agents: Record<string, { on: Subscription[] }>, known: readonly string[], extensions: readonly string[]): string[] {
  return Object.entries(agents).flatMap(([name, { on }]) =>
    on.flatMap(({ where: { agent } }, i) =>
      agent === undefined || [...known, ...extensions].includes(String(agent)) ? [] : [`agents.${name}.on.${i}.where.agent: no agent "${agent}" that answers in channels`],
    ),
  );
}

function outputFieldIssue(schema: Record<string, unknown>, field: string, value: Scalar): string | undefined {
  let at: unknown = schema;
  for (const part of field.split(".").slice(1)) {
    const properties = isObj(at) ? at.properties : undefined;
    if (!isObj(properties) || !Object.hasOwn(properties, part)) {
      const through = isObj(at) && ["$ref", "allOf", "anyOf", "oneOf"].find((k) => Object.hasOwn(at as object, k));
      return through ? `the field cannot be checked through ${through}: only \`properties\` is read` : "the output schema has no such field";
    }
    at = properties[part];
  }
  if (!isObj(at)) return "the output schema does not describe this field";
  try {
    const validate = schemaValidator(at);
    return validate(value) ? undefined : `the field cannot have this value: ${schemaErrors(validate).replace(/\n/g, "; ")}`;
  } catch (err) {
    // Such as a $ref, which needs the whole schema.
    return `the field's schema cannot be checked on its own: ${(err as Error).message}`;
  }
}
