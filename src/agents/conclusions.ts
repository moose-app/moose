// Several conclusions about one thing (docs/design/034 §4): whether an agent may act on a subject, and what a new
// conclusion does to its delivery. Of the conclusions that count, the one asked for last and the one that concluded
// last are kept; the agent acts only while both match `where`.
//
// What the caller guarantees: it reads the subject, calls `conclude`, and stores the result and the change of the
// delivery in one transaction, under a lock on agent and subject that also works before there is a row. The checks of
// `eventToActOn` and the changes of `waiting` and `ended` below take the same lock.

export interface Conclusion {
  /** When it was asked for; absent for the first one about the subject. Compared only with other `asked`. */
  asked?: number;
  /** When it concluded. */
  concluded: number;
  /** The agent's `where` matches it. */
  matches: boolean;
  /** One of its channels is in the agent's `channels`. */
  listed: boolean;
  /** The key of its event: each conclusion has its own. */
  event: string;
}

export interface Kept {
  asked?: number;
  concluded: number;
  /** Absent when it does not match: nothing of what it says is kept. */
  event?: string;
}

/** What is kept for one agent and one subject; `{ waiting: false, ended: false }` at first. */
export interface Subject {
  askedLast?: Kept;
  concludedLast?: Kept;
  /** There is a delivery: it waits, its run is under way, or it will be tried again. The caller clears it when it drops one. */
  waiting: boolean;
  /** A run ended with a result, for good; the caller then also clears `waiting`. Not set by a run whose proposal was refused for its conclusion. */
  ended: boolean;
}

/** `replace`: the delivery keeps its due time, and a run under way its event; the next try gets the new one. */
export type DeliveryChange = "start" | "replace" | "end" | "none";

/**
 * The event to act on: that of the conclusion asked for last, while both kept ones match. Asked when the timer fires,
 * before a retry and when a proposal is accepted; absent, the agent must not act.
 */
export function eventToActOn(s: Pick<Subject, "askedLast" | "concludedLast">): string | undefined {
  return s.concludedLast?.event === undefined ? undefined : s.askedLast?.event;
}

export function conclude(s: Subject, c: Conclusion): { subject: Subject; delivery: DeliveryChange } {
  // From a channel that is not listed, one that matches is as if it had never come.
  if (c.matches && !c.listed) return { subject: s, delivery: "none" };
  const k: Kept = { concluded: c.concluded, ...(c.asked !== undefined && { asked: c.asked }), ...(c.matches && { event: c.event }) };
  const kept = { askedLast: last(s.askedLast, k, byAsked), concludedLast: last(s.concludedLast, k, byConcluded) };
  const event = eventToActOn(kept);
  const delivery = change(s, event);
  return { subject: { ...kept, waiting: delivery === "none" ? s.waiting : delivery !== "end", ended: s.ended }, delivery };
}

function change(s: Subject, event: string | undefined): DeliveryChange {
  if (s.ended) return "none";
  if (event === undefined) return s.waiting ? "end" : "none";
  // The same event starts nothing again after its delivery was dropped, for a rating for example.
  if (event === eventToActOn(s)) return "none";
  return s.waiting ? "replace" : "start";
}

type Order = (a: Kept, b: Kept) => number;
const last = (a: Kept | undefined, b: Kept, order: Order) => (a && order(a, b) >= 0 ? a : b);

const asked: Order = (a, b) => (a.asked ?? -1) - (b.asked ?? -1);
const concluded: Order = (a, b) => a.concluded - b.concluded;
/** At equal times one that does not match counts as later; the rest only makes the result independent of the order of arrival. */
const tie: Order = (a, b) =>
  Number(a.event === undefined) - Number(b.event === undefined) || asked(a, b) || Number((a.event ?? "") > (b.event ?? "")) - Number((a.event ?? "") < (b.event ?? ""));
const byAsked: Order = (a, b) => asked(a, b) || concluded(a, b) || tie(a, b);
const byConcluded: Order = (a, b) => concluded(a, b) || tie(a, b);
