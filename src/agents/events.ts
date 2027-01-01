/**
 * The events that agents subscribe to, and the fields a `where` may name (docs/design/034 §4): a type, or the values a field
 * can have. Whoever sends an event maps what it knows onto these. A field may be absent.
 */
const ALERT = {
  // o2: a stored rule; text: read from the text of a post.
  "alert.identity": ["o2", "text"],
  "alert.org": "string",
  "alert.name": "string",
  "alert.priority": "number",
} as const;

export const EVENTS = {
  "alert.posted": ALERT,
  "alert.resolved": ALERT,
  // Also `output.<field>`, which is the other agent's: outputs.ts.
  "run.completed": {
    agent: "string",
    state: ["done", "budget_exhausted"],
    complete: "boolean",
    ...ALERT,
    // request: someone asked about a thread that starts with no alert.
    "alert.identity": ["o2", "text", "request"],
    "alert.primary": "boolean",
  },
} as const satisfies Record<string, Record<string, "string" | "number" | "boolean" | readonly string[]>>;

export type EventName = keyof typeof EVENTS;
export const EVENT_NAMES = Object.keys(EVENTS) as [EventName, ...EventName[]];

/** A field's value in a `where`. */
export type Scalar = string | number | boolean;
export type Where = Record<string, Scalar>;

/** Whether `field` is one of another agent's output. */
export const isOutputField = (event: EventName, field: string) => event === "run.completed" && field.startsWith("output.");

/** Why `where` cannot compare `field` with `value`, or undefined. */
export function fieldIssue(event: EventName, field: string, value: Scalar): string | undefined {
  if (isOutputField(event, field)) return undefined;
  const fields: Record<string, string | readonly string[]> = EVENTS[event];
  if (!Object.hasOwn(fields, field)) return `${event} has no such field; it has ${Object.keys(fields).join(", ")}${event === "run.completed" ? ", output.<field>" : ""}`;
  const type = fields[field]!;
  if (typeof type === "string") return typeof value === type ? undefined : `must be a ${type}`;
  return type.includes(value as string) ? undefined : `must be one of ${type.join(", ")}`;
}
