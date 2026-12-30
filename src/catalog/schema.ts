import { z } from "zod";
import { pathGlobError } from "./match.js";

// The catalog's YAML format (docs/design/022-service-catalog.md §2). Every object is strict: a misspelt key must fail the
// check, not silently leave a service without its selector.

const text = z.string().trim().min(1).max(200);
/** A label value, cluster or namespace; `*` stands for any run of characters. */
const pattern = z.string().min(1).max(200);
const slackMember = z.string().regex(/^[UWS][A-Z0-9]{2,}$/, "a Slack user id (U…) or user group id (S…)");
const atLeastOne = "needs at least one entry";

/** A person or a Slack user group. The name is what people see: showing a mention would page them. */
const contact = z.strictObject({ name: text, slack: slackMember });

const oncall = z
  .strictObject({
    name: text,
    // Whoever is on call now is this group's membership, or behind the schedule's link; the catalog holds no shifts.
    slack: slackMember.optional(),
    url: z.string().regex(/^https?:\/\/[^\s<>|]+$/, "an http(s) URL").optional(),
  })
  .refine((o) => o.slack !== undefined || o.url !== undefined, "needs slack (a user or user group) or url (the schedule)");

const ownership = {
  team: text,
  // Channel ids, the main one first.
  channels: z.array(z.string().regex(/^[CG][A-Z0-9]{2,}$/, "a Slack channel id (C…)")).min(1, atLeastOne),
  oncall,
  // Who may approve actions on the service later, next to its on-call.
  owners: z.array(contact).default([]),
};

const service = z.strictObject({
  name: z.string().regex(/^[a-z0-9](?:[a-z0-9._-]{0,98}[a-z0-9])?$/, "lowercase letters, digits, dots, dashes and underscores, at most 100"),
  ...ownership,
  repos: z
    .array(
      z.strictObject({
        // The project's full path on the Git server, e.g. payments/payment-api.
        project: z.string().regex(/^[\w.-]+(?:\/[\w.-]+)+$/, "a project path, e.g. group/project"),
        paths: z
          .array(
            z
              .string()
              .min(1)
              .max(300)
              .superRefine((p, ctx) => {
                const why = pathGlobError(p);
                if (why) ctx.addIssue({ code: "custom", message: `path "${p}": ${why}` });
              }),
          )
          .min(1, atLeastOne)
          .default(["**"]),
      }),
    )
    .default([]),
  // Each entry is one selector: all its labels must match; any entry is enough.
  alerts: z
    .array(
      z.strictObject({
        match: z
          .record(z.string().regex(/^[A-Za-z_][\w.-]*$/, "a label name"), pattern)
          .refine((m) => Object.keys(m).length > 0, "needs at least one label"),
      }),
    )
    .default([]),
  runtime: z.array(z.strictObject({ cluster: pattern, namespaces: z.array(pattern).min(1, atLeastOne) })).default([]),
});

export const catalogFileSchema = z.strictObject({
  // Who answers for everything the catalog does not cover. Exactly one file of a catalog has it.
  default: z.strictObject(ownership).optional(),
  services: z.array(service).default([]),
});

export type Service = z.infer<typeof service>;
/** Who answers for something: a service's own fields, or the catalog's `default`. */
export type Ownership = Pick<Service, "team" | "channels" | "oncall" | "owners">;
