import { describe, expect, it } from "vitest";
import { conclude, eventToActOn, type Conclusion, type DeliveryChange, type Subject } from "../src/agents/conclusions.js";

// docs/design/034 §4, "Several conclusions about one thing".
const NEW: Subject = { waiting: false, ended: false };

/**
 * The rule, said of the whole set: of the conclusions that count, none asked for last and none that concluded last
 * fails to match. The event to act on, or undefined.
 */
function rule(all: readonly Conclusion[]): string | undefined {
  const count = all.filter((c) => c.listed || !c.matches);
  const most = (of: Conclusion[], time: (c: Conclusion) => number) => of.filter((c) => of.every((o) => time(o) <= time(c)));
  const askedLast = most(
    most(count, (c) => c.asked ?? 0),
    (c) => c.concluded,
  );
  const concludedLast = most(count, (c) => c.concluded);
  if (![...askedLast, ...concludedLast].every((c) => c.matches)) return undefined;
  return askedLast
    .map((c) => c.event)
    .sort()
    .at(-1);
}

type Kind = Omit<Conclusion, "event">;
const LISTED_OR_NOT_MATCHING = [
  { matches: true, listed: true },
  { matches: false, listed: true },
  { matches: false, listed: false },
];
const IGNORED = { matches: true, listed: false };
/** With `n` conclusions, `n` values of each time give every order of them, ties included; "not asked" is the earliest. */
const kinds = (n: number, of: Pick<Conclusion, "matches" | "listed">[]): Kind[] =>
  Array.from({ length: n * n }, (_, i) => ({ ...(i % n > 0 && { asked: i % n }), concluded: 1 + Math.floor(i / n) })).flatMap((t) => of.map((o) => ({ ...t, ...o })));
/** Not in the order of arrival, so that a tie is not always won by the later one. */
const EVENTS = ["c", "a", "d", "b"];

/** What the caller does with the delivery; throws on a change that does not fit what there is. */
function apply(now: string | undefined, change: DeliveryChange, s: Subject): string | undefined {
  if (change === "none") return now;
  if ((change === "start") !== (now === undefined)) throw new Error(`${change} with ${now ?? "no delivery"}`);
  return change === "end" ? undefined : eventToActOn(s);
}

/** Whether the concluding times are 1, 2, … without a gap: one with a gap has the same order as one without. */
const noGap = (all: Conclusion[]) => Math.max(...all.map((c) => c.concluded)) === new Set(all.map((c) => c.concluded)).size;

/** Every sequence of 1 to `n` conclusions; the number of them. */
function everySequence(n: number, of: Kind[], visit: (before: Subject, all: Conclusion[], after: ReturnType<typeof conclude>) => void): number {
  let count = 0;
  const all: Conclusion[] = [];
  const go = (s: Subject) => {
    for (const kind of of) {
      all.push({ ...kind, event: EVENTS[all.length]! });
      if (all.length < n || noGap(all)) {
        const after = conclude(s, all.at(-1)!);
        visit(s, all, after);
        count++;
        if (all.length < n) go(after.subject);
      }
      all.pop();
    }
  };
  go(NEW);
  return count;
}

describe("conclusions about one subject", () => {
  it.each([
    // 75 and 13: the orders, with ties, of four and of three concluding times.
    [4, LISTED_OR_NOT_MATCHING, 48 + 48 ** 2 + 48 ** 3 + 75 * 12 ** 4],
    [3, [...LISTED_OR_NOT_MATCHING, IGNORED], 36 + 36 ** 2 + 13 * 12 ** 3],
  ])(
    "give in every order of up to %i what the rule says of all of them",
    (n, of, sequences) => {
      const delivery: (string | undefined)[] = [];
      const wrong: unknown[] = [];
      const count = everySequence(n, kinds(n, of), (_before, all, { subject, delivery: change }) => {
        const i = all.length;
        const expected = rule(all);
        delivery[i] = apply(delivery[i - 1], change, subject);
        // The same one again changes nothing.
        const again = conclude(subject, all[i - 1]!);
        const ok =
          eventToActOn(subject) === expected && delivery[i] === expected && subject.waiting === (expected !== undefined) && again.delivery === "none" && eventToActOn(again.subject) === expected;
        if (!ok && wrong.length < 3) wrong.push({ all: structuredClone(all), expected, subject, change });
      });
      expect(wrong).toEqual([]);
      expect(count).toBe(sequences);
    },
    60_000,
  );

  it("keep the same whatever the order of arrival", () => {
    const wrong: unknown[] = [];
    everySequence(3, kinds(3, [...LISTED_OR_NOT_MATCHING, IGNORED]), (_b, all, { subject }) => {
      const reversed = [...all].reverse().reduce((s, c) => conclude(s, c).subject, NEW);
      if (JSON.stringify(sorted(reversed)) !== JSON.stringify(sorted(subject)) && wrong.length < 3) wrong.push({ all: structuredClone(all), subject, reversed });
    });
    expect(wrong).toEqual([]);
  });

  it("start nothing once a run ended with a result, but are still kept", () => {
    const wrong: unknown[] = [];
    everySequence(3, kinds(3, LISTED_OR_NOT_MATCHING), (before, all, after) => {
      const ended = conclude({ ...before, waiting: false, ended: true }, all.at(-1)!);
      const same = eventToActOn(ended.subject) === eventToActOn(after.subject);
      if (!(ended.delivery === "none" && !ended.subject.waiting && ended.subject.ended && same) && wrong.length < 3) wrong.push({ all: structuredClone(all), ended });
    });
    expect(wrong).toEqual([]);
  });

  it("start again after a dropped delivery only when there is another event to act on", () => {
    const wrong: unknown[] = [];
    everySequence(3, kinds(3, LISTED_OR_NOT_MATCHING), (before, all, _after) => {
      const next = conclude({ ...before, waiting: false }, all.at(-1)!);
      const [was, is] = [rule(all.slice(0, -1)), rule(all)];
      if (next.delivery !== (is !== undefined && is !== was ? "start" : "none") && wrong.length < 3) wrong.push({ all: structuredClone(all), next });
    });
    expect(wrong).toEqual([]);
  });
});

const sorted = ({ askedLast: a, concludedLast: c }: Subject) => [a, c].map((k) => [k?.asked, k?.concluded, k?.event]);

/** The cases of test/rule-tickets-db.test.ts about overturned triages: `first` is the alert's own, `again` was asked for. */
describe("an overturned triage", () => {
  let n = 0;
  const first = (concluded: number, over: Partial<Conclusion> = {}): Conclusion => ({ concluded, matches: true, listed: true, event: `e${++n}`, ...over });
  const again = (asked: number, concluded: number, over: Partial<Conclusion> = {}) => first(concluded, { asked, ...over });
  const real = { matches: false };
  const elsewhere = { listed: false };

  function subject(s: Subject = NEW) {
    return {
      tell: (c: Conclusion) => {
        const r = conclude(s, c);
        s = r.subject;
        return r.delivery;
      },
      /** A person's rating, a merge, or a refused proposal. */
      dropped: () => void (s = { ...s, waiting: false }),
      event: () => eventToActOn(s),
      get: () => s,
    };
  }

  it("ends the wait when an update contradicts it, and only replaces the event when one agrees", () => {
    const s = subject();
    expect(s.tell(first(1))).toBe("start");
    const update = first(2);
    expect(s.tell(update)).toBe("replace");
    expect(s.event()).toBe(update.event);
    expect(s.tell(first(3, real))).toBe("end");
    expect(s.event()).toBeUndefined();
  });

  it("is not replaced by an older conclusion that is saved late", () => {
    const s = subject();
    const newer = first(2);
    s.tell(newer);
    expect(s.tell(first(1, real))).toBe("none");
    expect(s.event()).toBe(newer.event);
    // `triage again` counts also when the first triage has concluded since.
    expect(s.tell(again(5, 1, real))).toBe("end");
  });

  it("starts nothing when the first triage is updated after a `triage again` that contradicted it", () => {
    const s = subject();
    s.tell(first(1));
    expect(s.tell(again(5, 2, real))).toBe("end");
    expect(s.tell(first(3))).toBe("none");
    expect(s.event()).toBeUndefined();
  });

  it("keeps the event of `triage again` when the first triage agrees after it", () => {
    const s = subject();
    s.tell(first(1));
    const a = again(5, 2);
    expect(s.tell(a)).toBe("replace");
    expect(s.tell(first(3))).toBe("none");
    expect(s.event()).toBe(a.event);
  });

  it("ends the wait when an update of the first triage contradicts `triage again`, until one agrees", () => {
    const s = subject();
    s.tell(first(1));
    const a = again(5, 2);
    s.tell(a);
    expect(s.tell(first(3, real))).toBe("end");
    // Unlike src/rule-tickets, which waits for another `triage again`.
    expect(s.tell(first(4))).toBe("start");
    expect(s.event()).toBe(a.event);
  });

  it("does not start again for a triage that was rated as wrong, but does for a new `triage again`", () => {
    const s = subject();
    const c = first(1);
    s.tell(c);
    s.dropped();
    expect(s.tell(c)).toBe("none");
    const a = again(5, 2);
    expect(s.tell(a)).toBe("start");
    s.dropped();
    expect(s.tell(first(3))).toBe("none");
    expect(s.tell(again(6, 4))).toBe("start");
  });

  it("ends the wait for a contradiction in an unlisted channel, and keeps only its times", () => {
    const s = subject();
    s.tell(first(1));
    expect(s.tell(again(5, 2, { ...real, ...elsewhere }))).toBe("end");
    expect(s.get()).toEqual({ askedLast: { asked: 5, concluded: 2 }, concludedLast: { asked: 5, concluded: 2 }, waiting: false, ended: false });
    expect(s.tell(first(3))).toBe("none");
  });

  it("remembers a contradiction in an unlisted channel that came before all else", () => {
    const s = subject();
    expect(s.tell(again(5, 2, { ...real, ...elsewhere }))).toBe("none");
    for (const c of [first(1), first(3), first(4, real), first(5)]) expect(s.tell(c)).toBe("none");
    expect(s.tell(again(6, 6))).toBe("start");
  });

  it("starts once when the answer reaches a listed channel after an unlisted one, or the reverse", () => {
    const s = subject();
    const c = first(1);
    expect(s.tell({ ...c, ...elsewhere })).toBe("none");
    expect(s.get()).toEqual(NEW);
    expect([c, c, { ...c, ...elsewhere }].map(s.tell)).toEqual(["start", "none", "none"]);
    // Nor after it was contradicted.
    s.tell(first(2, real));
    expect(s.tell(c)).toBe("none");
  });

  it("keeps the greatest times of several contradictions, whenever each is saved", () => {
    const s = subject();
    for (const [asked, concluded] of [
      [5, 9000],
      [7, 8000],
      [6, 1000],
    ] as const)
      s.tell(again(asked, concluded, { ...real, ...elsewhere }));
    expect(s.get()).toMatchObject({ askedLast: { asked: 7 }, concludedLast: { concluded: 9000 } });
  });

  it("stops a retry and a proposal after the run began, and a refused one leaves the subject open", () => {
    const s = subject();
    s.tell(first(1));
    expect(s.tell(again(5, 2, { ...real, ...elsewhere }))).toBe("end");
    expect(s.event()).toBeUndefined();
    expect(s.tell(again(6, 3))).toBe("start");
  });

  it("stops an `ask` approved after the run ended", () => {
    const s = subject();
    s.tell(first(1));
    const ended = subject({ ...s.get(), waiting: false, ended: true });
    expect(ended.event()).toBeDefined();
    expect(ended.tell(first(2, real))).toBe("none");
    expect(ended.event()).toBeUndefined();
  });

  it("counts one that does not match as the later of two at the same time", () => {
    for (const pair of [
      [first(1), first(1, real)],
      [again(5, 1), first(1, real)],
      [again(5, 1), again(5, 1, real)],
    ]) {
      for (const order of [pair, [...pair].reverse()]) {
        const s = subject();
        order.forEach(s.tell);
        expect(s.event()).toBeUndefined();
      }
    }
  });
});
