import type { Logger } from "pino";
import { describe, expect, it } from "vitest";
import { MemoryArtifactStore } from "../src/artifacts/index.js";
import { classifyInput } from "../src/routines/engine.js";
import { buildTriageDigest, lookupDays, parseTriageLookup, type TriageDigest } from "../src/routines/triage-context.js";
import { outcomeDir } from "../src/triage/service.js";

const log = { warn: () => {} } as unknown as Pick<Logger, "warn">;

const ALERT = "3MLoElD5WPMLRfpCndzI6rfra6D";

interface FakePhase {
  output: Record<string, unknown>;
  evidence: unknown[];
}

interface FakeRun {
  v: 1;
  alert: { identity: string; org: string; alertId: string; firingStartedAt: number; alertName: string };
  threads: { channel: string; ts: string }[];
  phases: { firstLook?: FakePhase; full?: FakePhase };
}

function runRecord(o: {
  org?: string;
  alertId?: string;
  firingStartedAt: number;
  full?: Record<string, unknown>;
  firstLook?: Record<string, unknown>;
  threads?: { channel: string; ts: string }[];
  fullEvidence?: unknown[];
}): FakeRun {
  return {
    v: 1,
    alert: {
      identity: "o2",
      org: o.org ?? "default",
      alertId: o.alertId ?? ALERT,
      firingStartedAt: o.firingStartedAt,
      alertName: "High CPU",
    },
    threads: o.threads ?? [],
    phases: {
      ...(o.firstLook && { firstLook: { output: o.firstLook, evidence: [] } }),
      ...(o.full && { full: { output: o.full, evidence: o.fullEvidence ?? [] } }),
    },
  };
}

const out = (verdict: string, extra: Record<string, unknown> = {}) => ({
  verdict,
  confidence: "high",
  urgency: "no_action",
  summary: "summary",
  problem: "problem",
  cause: "cause",
  impact: "impact",
  actions: [],
  evidence: [{ id: "E1", label: "x" }],
  ...extra,
});

const put = (store: MemoryArtifactStore, key: string, body: unknown) => {
  store.objects.set(key, { body: JSON.stringify(body), etag: '"e"' });
};

const lookup = {
  from: "2026-12-19T01:00:00Z",
  to: "2026-12-20T01:00:00Z",
  alerts: [{ org: "default", alertId: ALERT }],
};

describe("triage digest", () => {
  it("reads records in the window for the alert and org only, counts shown phases, keeps newest 3 capped", async () => {
    const store = new MemoryArtifactStore();
    const day = "2026-12-19";
    put(store, `triage/${day}/other-aaaaaaaaaaaaaaaa/run.json`, runRecord({ alertId: "other", firingStartedAt: Date.parse("2026-12-19T05:00:00Z") * 1000, full: out("real") }));
    put(store, `triage/${day}/${ALERT}-bbbbbbbbbbbbbbbb/run.json`, runRecord({ org: "other", firingStartedAt: Date.parse("2026-12-19T05:00:00Z") * 1000, full: out("real") }));
    put(store, `triage/2026-12-18/${ALERT}-cccccccccccccccc/run.json`, runRecord({ firingStartedAt: Date.parse("2026-12-18T12:00:00Z") * 1000, full: out("real") }));
    put(store, `triage/${day}/${ALERT}-dddddddddddddddd/run.json`, runRecord({ firingStartedAt: Date.parse("2026-12-20T01:00:00Z") * 1000, full: out("real") }));
    put(store, `triage/${day}/${ALERT}-1111111111111111/run.json`, runRecord({ firingStartedAt: Date.parse("2026-12-19T02:00:00Z") * 1000, firstLook: out("unconfirmed", { summary: "first look only" }) }));
    put(store, `triage/${day}/${ALERT}-2222222222222222/run.json`, runRecord({ firingStartedAt: Date.parse("2026-12-19T03:00:00Z") * 1000, full: out("false_positive"), firstLook: out("real") }));
    put(
      store,
      `triage/${day}/${ALERT}-3333333333333333/run.json`,
      runRecord({
        firingStartedAt: Date.parse("2026-12-19T04:00:00Z") * 1000,
        full: out("false_positive", {
          summary: "s".repeat(1000),
          actions: Array.from({ length: 8 }, (_, i) => ({ action: `a${i}`, who: "oncall" })),
        }),
        threads: [{ channel: "C0TEST", ts: "1797684840.123456" }],
      }),
    );
    put(store, `triage/${day}/${ALERT}-4444444444444444/run.json`, runRecord({ firingStartedAt: Date.parse("2026-12-19T06:00:00Z") * 1000, full: out("false_positive") }));

    const d = (await buildTriageDigest({ store, lookup, log }))!;
    expect(d.from).toBe(lookup.from);
    expect(d.to).toBe(lookup.to);
    const a = d.alerts[0]!;
    expect(a.records).toBe(4);
    expect(a.verdicts).toEqual({ false_positive: 3, unconfirmed: 1 });
    expect(a.latest.map((e) => e.record)).toEqual([
      `triage/${day}/${ALERT}-4444444444444444`,
      `triage/${day}/${ALERT}-3333333333333333`,
      `triage/${day}/${ALERT}-2222222222222222`,
    ]);
    const e = a.latest[1]!;
    expect(e.firingStartedAt).toBe("2026-12-19T04:00:00.000Z");
    expect(e.phase).toBe("full");
    expect(e.verdict).toBe("false_positive");
    expect(e.actions).toHaveLength(5);
    expect(e.summary.length).toBeLessThanOrEqual(500);
    expect(e.threads).toEqual([{ channel: "C0TEST", ts: "1797684840.123456" }]);
    expect(a.latest[0]!.threads).toEqual([]);
    expect(d.notes).toEqual([]);
  });

  it("gives the last reason label, and reads nothing for a recovery without a record", async () => {
    const store = new MemoryArtifactStore();
    const rec = `triage/2026-12-19/${ALERT}-aaaaaaaaaaaaaaaa`;
    put(store, `${rec}/run.json`, runRecord({ firingStartedAt: Date.parse("2026-12-19T05:00:00Z") * 1000, full: out("real") }));
    put(store, `${rec}/feedback/1000-U1.json`, { v: 1, label: "wrong", user: "U1" });
    put(store, `${rec}/feedback/2000-U2.json`, { v: 1, label: "normal", user: "U2" });
    put(store, outcomeDir(`triage/2026-12-19/${ALERT}-ffffffffffffffff`) + "/alert_resolved.json", { kind: "alert_resolved" });
    // Three reads: the record and its two labels.
    const d = (await buildTriageDigest({ store, lookup, log, maxGets: 3 }))!;
    expect(d.alerts[0]!.latest[0]).toMatchObject({ label: "normal", ratings: { up: 0, down: 0 } });
    expect(d.notes).toEqual([]);
  });

  it("reports an alert with no records as empty", async () => {
    const store = new MemoryArtifactStore();
    const d = (await buildTriageDigest({ store, lookup, log }))!;
    expect(d.alerts).toEqual([{ org: "default", alertId: ALERT, records: 0, verdicts: {}, latest: [] }]);
  });

  it("reads ratings, last click per user counts, capped at 20", async () => {
    const store = new MemoryArtifactStore();
    const rec = `triage/2026-12-19/${ALERT}-aaaaaaaaaaaaaaaa`;
    put(store, `${rec}/run.json`, runRecord({ firingStartedAt: Date.parse("2026-12-19T05:00:00Z") * 1000, full: out("real") }));
    const fb = (ms: number, user: string, rating: "up" | "down") => put(store, `${rec}/feedback/${ms}-${user}.json`, { v: 1, rating, user, at: new Date(ms).toISOString(), channel: "C0TEST" });
    fb(1000, "U1", "up");
    fb(2000, "U2", "up");
    fb(3000, "U1", "down");
    for (let i = 0; i < 25; i++) fb(10_000 + i, `U${i + 10}`, "up");
    const d = (await buildTriageDigest({ store, lookup, log }))!;
    expect(d.alerts[0]!.latest[0]!.ratings).toEqual({ up: 20, down: 0 });
    expect(d.notes.join()).toMatch(/ratings, the latest 20 read/);

    const below = new MemoryArtifactStore();
    put(below, `${rec}/run.json`, runRecord({ firingStartedAt: Date.parse("2026-12-19T05:00:00Z") * 1000, full: out("real") }));
    const fb2 = (ms: number, user: string, rating: "up" | "down") => put(below, `${rec}/feedback/${ms}-${user}.json`, { v: 1, rating, user, at: new Date(ms).toISOString(), channel: "C0TEST" });
    fb2(1000, "U1", "up");
    fb2(2000, "U1", "down");
    fb2(3000, "U2", "up");
    const d2 = (await buildTriageDigest({ store: below, lookup, log }))!;
    expect(d2.alerts[0]!.latest[0]!.ratings).toEqual({ up: 1, down: 1 });
  });

  it("is null without a store", async () => {
    expect(await buildTriageDigest({ lookup, log })).toBeNull();
  });

  it("turns a get failure into a note and never fails", async () => {
    const store = new MemoryArtifactStore();
    put(store, `triage/2026-12-19/${ALERT}-aaaaaaaaaaaaaaaa/run.json`, runRecord({ firingStartedAt: Date.parse("2026-12-19T05:00:00Z") * 1000, full: out("real") }));
    store.failNext("get", /run\.json$/, () => new Error("s3 down"));
    const d = (await buildTriageDigest({ store, lookup, log }))!;
    expect(d.notes.join()).toMatch(/could not read .*s3 down/);
    expect(d.alerts[0]!.records).toBe(0);
  });

  it("extracts ruleAtTriage from the phase's GetAlert evidence, omitting it when absent or too big", async () => {
    const store = new MemoryArtifactStore();
    const qc = { op: "and", conditions: [{ key: "cpu" }] };
    const tc = { threshold: 0.9 };
    const getAlert = (id: string, body: unknown) => ({
      id: "E2",
      tool: "GetAlert",
      args: { alert_id: id },
      output: `Evidence E2: cite this result as [E2].\n${JSON.stringify(body)}`,
    });

    const rec = `triage/2026-12-19/${ALERT}-aaaaaaaaaaaaaaaa`;
    put(
      store,
      `${rec}/run.json`,
      runRecord({
        firingStartedAt: Date.parse("2026-12-19T05:00:00Z") * 1000,
        full: out("real"),
        fullEvidence: [
          { id: "E1", tool: "SearchSQL", args: {}, output: "{}" },
          getAlert(ALERT, { alert_id: ALERT, query_condition: qc, trigger_condition: tc, extra: "x" }),
        ],
      }),
    );
    const other = `triage/2026-12-19/${ALERT}-bbbbbbbbbbbbbbbb`;
    put(
      store,
      `${other}/run.json`,
      runRecord({
        firingStartedAt: Date.parse("2026-12-19T06:00:00Z") * 1000,
        full: out("real"),
        fullEvidence: [getAlert("other", { query_condition: qc, trigger_condition: tc })],
      }),
    );
    const big = `triage/2026-12-19/${ALERT}-cccccccccccccccc`;
    put(
      store,
      `${big}/run.json`,
      runRecord({
        firingStartedAt: Date.parse("2026-12-19T07:00:00Z") * 1000,
        full: out("real"),
        fullEvidence: [getAlert(ALERT, { query_condition: { x: "y".repeat(5000) }, trigger_condition: tc })],
      }),
    );

    const d = (await buildTriageDigest({ store, lookup, log }))!;
    const [newest, middle, oldest] = d.alerts[0]!.latest;
    expect(oldest!.record).toBe(rec);
    expect(oldest!.ruleAtTriage).toEqual({ query_condition: qc, trigger_condition: tc });
    expect(middle!.record).toBe(other);
    expect("ruleAtTriage" in middle!).toBe(false);
    expect(newest!.record).toBe(big);
    expect("ruleAtTriage" in newest!).toBe(false);

    const truncated = `triage/2026-12-19/${ALERT}-dddddddddddddddd`;
    put(
      store,
      `${truncated}/run.json`,
      runRecord({
        firingStartedAt: Date.parse("2026-12-19T08:00:00Z") * 1000,
        full: out("real"),
        fullEvidence: [getAlert(ALERT, { query_condition: { x: "y".repeat(5000) }, trigger_condition: tc })].map((e) => ({ ...e, output: `${e.output.slice(0, 4000)}…` })),
      }),
    );
    const unparseable = `triage/2026-12-19/${ALERT}-eeeeeeeeeeeeeeee`;
    put(
      store,
      `${unparseable}/run.json`,
      runRecord({
        firingStartedAt: Date.parse("2026-12-19T08:30:00Z") * 1000,
        full: out("real"),
        fullEvidence: [getAlert(ALERT, { query_condition: qc, trigger_condition: tc })].map((e) => ({ ...e, output: `${e.output.slice(0, e.output.indexOf("\n") + 1)}{not json` })),
      }),
    );
    const d2 = (await buildTriageDigest({ store, lookup, log }))!;
    expect(d2.notes).toContain(`ruleAtTriage unavailable for ${truncated}: GetAlert output truncated`);
    expect(d2.notes).toContain(`ruleAtTriage unavailable for ${unparseable}: GetAlert output is not parseable JSON`);
    expect(d2.alerts[0]!.latest.find((e) => e.record === truncated)!.ruleAtTriage).toBeUndefined();
    expect(d2.alerts[0]!.latest.find((e) => e.record === unparseable)!.ruleAtTriage).toBeUndefined();
  });

  it("under a small get cap, reads newest days first and notes the skipped records", async () => {
    const store = new MemoryArtifactStore();
    put(store, `triage/2026-12-19/${ALERT}-1111111111111111/run.json`, runRecord({ firingStartedAt: Date.parse("2026-12-19T02:00:00Z") * 1000, full: out("real") }));
    put(store, `triage/2026-12-20/${ALERT}-2222222222222222/run.json`, runRecord({ firingStartedAt: Date.parse("2026-12-19T23:00:00Z") * 1000, full: out("false_positive") }));
    const d = (await buildTriageDigest({ store, lookup, log, maxGets: 1 }))!;
    expect(d.alerts[0]!.records).toBe(1);
    expect(d.alerts[0]!.latest[0]!.verdict).toBe("false_positive");
    expect(d.notes.join()).toMatch(/get limit reached \(1 objects\): 1 objects were not read/);
  });

  it("lists day prefixes from from's day through to's day", () => {
    expect(lookupDays(Date.parse("2026-12-19T01:00:00Z"), Date.parse("2026-12-20T01:00:00Z"))).toEqual(["2026-12-19", "2026-12-20"]);
  });

  it("validates triageLookup", () => {
    expect(parseTriageLookup(lookup)).toEqual(lookup);
    expect(parseTriageLookup({ ...lookup, from: lookup.to })).toMatch(/from must be before to/);
    expect(parseTriageLookup({ ...lookup, to: "2026-12-28T01:00:01Z" })).toMatch(/over 8 days/);
    expect(parseTriageLookup({ ...lookup, alerts: Array.from({ length: 51 }, () => ({ org: "o", alertId: "a" })) })).toMatch(/more than 50/);
    expect(parseTriageLookup({ ...lookup, alerts: [{ org: "o" }] })).toMatch(/alertId/);
    expect(parseTriageLookup({ ...lookup, alerts: [{}] })).toMatch(/org/);
  });
});

describe("classifyInput cut order", () => {
  const entry = (record: string, firingStartedAt: string, summary: string): TriageDigest["alerts"][number]["latest"][number] => ({
    record,
    firingStartedAt,
    phase: "full",
    verdict: "real",
    confidence: "high",
    urgency: "no_action",
    summary,
    cause: "cause",
    actions: [],
    threads: [],
    ratings: { up: 0, down: 0 },
  });
  const digest = (latest = [entry("r-new", "2026-12-19T06:00:00Z", "new"), entry("r-old", "2026-12-19T02:00:00Z", "old")]): TriageDigest => ({
    from: "2026-12-19T01:00:00Z",
    to: "2026-12-20T01:00:00Z",
    alerts: [{ org: "default", alertId: ALERT, records: latest.length, verdicts: { real: latest.length }, latest }],
    notes: [],
  });

  it("drops previous, then triage latest oldest first, then triage, then cuts summary", () => {
    const small = classifyInput("s", { problems: [1] }, "vnet", digest());
    expect(small).toEqual({ summary: "s", previous: { problems: [1] }, team: "vnet", triage: digest() });
    // Without triage context the input has no triage key at all.
    expect(classifyInput("s", null, null)).toEqual({ summary: "s", previous: null, team: null });

    // previous dropped, triage intact
    const bigPrev = classifyInput("s", { problems: ["p".repeat(200_000)] }, "vnet", digest());
    expect(bigPrev.previous).toBeNull();
    expect(bigPrev.previousOmitted).toBeDefined();
    const kept = bigPrev.triage as TriageDigest;
    expect(kept.alerts[0]!.latest).toHaveLength(2);

    // triage's oldest entry dropped first
    const bigTriage = classifyInput("s", null, "vnet", digest([entry("r-new", "2026-12-19T06:00:00Z", "z".repeat(120_000)), entry("r-old", "2026-12-19T02:00:00Z", "z".repeat(120_000))]));
    expect((bigTriage.triage as TriageDigest).alerts[0]!.latest.map((e) => e.record)).toEqual(["r-new"]);

    // whole triage dropped when the digest is still over after its latest entries go
    const hugeTriage = classifyInput("s", null, "vnet", { ...digest(), notes: ["n".repeat(250_000)] });
    expect(hugeTriage.triage).toBeNull();
    expect(hugeTriage.triageOmitted).toMatch(/triage digest was left out/);
    expect(hugeTriage.summary).toBe("s");

    // all gone, summary cut
    const hugeSummary = classifyInput("b\n".repeat(150_000), null, "vnet", digest());
    expect(hugeSummary.triage).toBeNull();
    expect(hugeSummary.triageOmitted).toBeDefined();
    expect(JSON.stringify(hugeSummary).length).toBeLessThanOrEqual(200_000);
    expect(String(hugeSummary.summary)).toMatch(/\[cut: the summary was over the input limit\]$/);
  });
});
