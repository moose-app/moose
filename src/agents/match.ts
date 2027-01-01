import { isObj } from "../guardrails/tools.js";
import type { Json } from "../store/index.js";
import type { EventName, Where } from "./events.js";

export interface Subscription {
  event: EventName;
  where: Where;
  /** Absent: any channel. */
  channels?: string[] | undefined;
}

export interface AgentEvent {
  name: EventName;
  channel?: string;
  /** Nested: `alert.name` is `data.alert.name`. */
  data: unknown;
}

/** An event as whoever receives it hands it out. */
export interface PostedEvent extends AgentEvent {
  /** Unique for good, and the same each time it is delivered. */
  key: string;
  /** ISO 8601. */
  at: string;
  channel: string;
  /** The thread it is about, where an agent replies. */
  threadTs: string;
  /** `threadTs` may be a reply's: the thread is looked up before a run. */
  maybeReply?: true;
  data: { [key: string]: Json };
  /** 1 from outside; one that a run caused is one deeper than the run's own. */
  depth: number;
  /** The agents whose runs led to it, one after the other: none of them gets it. */
  by?: string[];
  /** It was read from the message's text: void if the message carries metadata of this type after all. */
  unless?: string;
  /** It is a conclusion, and may be one of several about one thing: the agent acts once on them (conclusions.ts). */
  about?: About;
}

export interface About {
  /** What it is about, for a triage the firing. At most 200 characters. */
  subject: string;
  /** When it was asked for, if it is not the first about the subject, and when it concluded, in ms. */
  asked?: number;
  concluded: number;
  /** All threads that show it: an agent gets the first one that it listens to. Empty in what is kept for an agent. */
  threads: { channel: string; ts: string }[];
  /** What a person's rating of it names. */
  answer: string;
  /** What `AgentDeliveriesOptions.current` finds the subject by. */
  ref?: string;
}

/** Own fields of plain objects only: an array's or a string's `length` is no field. */
function valueAt(data: unknown, field: string): unknown {
  let at = data;
  for (const part of field.split(".")) {
    if (!isObj(at) || !Object.hasOwn(at, part)) return undefined;
    at = at[part];
  }
  return at;
}

/** Whether every field named in `where` has exactly its value. An absent field matches nothing. */
export const whereMatches = (where: Where, data: unknown): boolean => Object.entries(where).every(([field, value]) => valueAt(data, field) === value);

export function matches(on: Subscription, event: AgentEvent): boolean {
  if (on.event !== event.name) return false;
  if (on.channels && (event.channel === undefined || !on.channels.includes(event.channel))) return false;
  return whereMatches(on.where, event.data);
}

/** Whether one event may match both: no field they share has two values, and no channel list keeps them apart. */
export function canBothMatch(a: Subscription, b: Subscription): boolean {
  if (a.event !== b.event) return false;
  if (a.channels && b.channels && !a.channels.some((c) => b.channels!.includes(c))) return false;
  return Object.entries(a.where).every(([field, value]) => !Object.hasOwn(b.where, field) || b.where[field] === value);
}
