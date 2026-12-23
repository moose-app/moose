import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AdmissionRequest, AdmissionResponse } from "../src/admission/schema.js";

const dir = new URL("./fixtures/admission/", import.meta.url);
const load = (name: string): unknown => JSON.parse(readFileSync(new URL(name, dir), "utf8"));
const cases = [...new Set(readdirSync(dir).map((f) => f.split(".")[0]!))].sort();

const single = () => load("single-admit.request.json") as Record<string, any>;

describe("admission contract fixtures", () => {
  it("has the six shared cases", () => {
    expect(cases).toEqual(
      ["annotate", "missing-group", "multi-38-groups", "single-admit", "suppress-p1", "unknown-verdict"],
    );
  });

  it.each(cases)("%s request parses", (c) => {
    expect(AdmissionRequest.safeParse(load(`${c}.request.json`)).success).toBe(true);
  });

  // The schema is not the whole contract: O2 treats an unknown verdict as admit.
  it.each(cases.filter((c) => c !== "unknown-verdict"))("%s response parses", (c) => {
    expect(AdmissionResponse.safeParse(load(`${c}.response.json`)).success).toBe(true);
  });

  it("rejects an unknown verdict", () => {
    expect(AdmissionResponse.safeParse(load("unknown-verdict.response.json")).success).toBe(false);
  });

  it("missing-group parses but does not cover every requested group", () => {
    const req = AdmissionRequest.parse(load("missing-group.request.json"));
    const res = AdmissionResponse.parse(load("missing-group.response.json"));
    const answered = new Set(res.results.map((r) => r.group_key));
    expect(req.groups.some((g) => !answered.has(g.group_key))).toBe(true);
  });

  it("38 groups carry only cluster and job labels", () => {
    const req = AdmissionRequest.parse(load("multi-38-groups.request.json"));
    expect(req.groups).toHaveLength(38);
    for (const g of req.groups) expect(Object.keys(g.labels).sort()).toEqual(["cluster", "job"]);
  });
});

describe("admission request limits", () => {
  it("reads a group's own threshold", () => {
    const req = AdmissionRequest.parse(load("multi-38-groups.request.json"));
    expect(req.groups[0]!.threshold).toEqual({ operator: ">", value: 0.5 });
    expect(req.groups[1]!.threshold).toBeUndefined();
  });

  it("accepts 100 labels and rejects 101", () => {
    const labels = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, "v"]));
    const withLabels = (n: number) => {
      const r = single();
      r.groups[0].labels = labels(n);
      return r;
    };
    expect(AdmissionRequest.safeParse(withLabels(100)).success).toBe(true);
    expect(AdmissionRequest.safeParse(withLabels(101)).success).toBe(false);
  });

  it("alert.description is optional and capped at 2000 UTF-16 code units", () => {
    const withDescription = (d: unknown) => {
      const r = single();
      r.alert.description = d;
      return r;
    };
    expect(AdmissionRequest.safeParse(single()).success).toBe(true);
    expect(AdmissionRequest.safeParse(withDescription("x".repeat(2000))).success).toBe(true);
    expect(AdmissionRequest.safeParse(withDescription("x".repeat(2001))).success).toBe(false);
    expect(AdmissionRequest.safeParse(withDescription(1)).success).toBe(false);
    expect(AdmissionRequest.parse(load("annotate.request.json")).alert.description).toBe("A scrape target has been down for 5 minutes.");
  });

  it("accepts alert.promql up to 4000 code units, and rejects more or a non-string", () => {
    const withPromql = (p: unknown) => {
      const r = load("single-admit.request.json") as { alert: Record<string, unknown> };
      r.alert.promql = p;
      return r;
    };
    expect(AdmissionRequest.safeParse(load("single-admit.request.json")).data?.alert.promql).toBeUndefined();
    expect(AdmissionRequest.safeParse(withPromql("x".repeat(4000))).success).toBe(true);
    expect(AdmissionRequest.safeParse(withPromql("x".repeat(4001))).success).toBe(false);
    expect(AdmissionRequest.safeParse(withPromql(1)).success).toBe(false);
    expect(AdmissionRequest.parse(load("annotate.request.json")).alert.promql).toBe('up{job="node"} == 0');
  });

  it("accepts 500 groups and rejects 501", () => {
    const withGroups = (n: number) => {
      const r = single();
      r.groups = Array.from({ length: n }, (_, i) => ({ ...r.groups[0], group_key: `g${i}` }));
      return r;
    };
    expect(AdmissionRequest.safeParse(withGroups(500)).success).toBe(true);
    expect(AdmissionRequest.safeParse(withGroups(501)).success).toBe(false);
  });

  it("rejects v 2", () => {
    expect(AdmissionRequest.safeParse({ ...single(), v: 2 }).success).toBe(false);
  });

  it("rejects duplicate group_key", () => {
    const r = single();
    r.groups.push({ ...r.groups[0] });
    expect(AdmissionRequest.safeParse(r).success).toBe(false);
  });

  it("accepts an empty group_key once and rejects it twice", () => {
    const r = single();
    r.groups = [{ ...r.groups[0], group_key: "" }];
    expect(AdmissionRequest.safeParse(r).success).toBe(true);
    r.groups.push({ ...r.groups[0] });
    expect(AdmissionRequest.safeParse(r).success).toBe(false);
  });

  it("ignores unknown fields", () => {
    expect(AdmissionRequest.safeParse({ ...single(), extra: 1 }).success).toBe(true);
  });
});

describe("admission boundaries", () => {
  const withLabel = (k: string, v: string) => {
    const r = single();
    r.groups[0].labels = { [k]: v };
    return AdmissionRequest.safeParse(r).success;
  };
  const response = () => load("single-admit.response.json") as Record<string, any>;
  const ok = (r: unknown) => AdmissionResponse.safeParse(r).success;

  it("label key and value: 512 code units pass, 513 fail", () => {
    expect(withLabel("k".repeat(512), "v")).toBe(true);
    expect(withLabel("k".repeat(513), "v")).toBe(false);
    expect(withLabel("k", "v".repeat(512))).toBe(true);
    expect(withLabel("k", "v".repeat(513))).toBe(false);
  });

  it("note: 300 pass, 301 fail", () => {
    const withNote = (n: number) => {
      const r = response();
      r.results[0].note = "n".repeat(n);
      return r;
    };
    expect(ok(withNote(300))).toBe(true);
    expect(ok(withNote(301))).toBe(false);
  });

  it("rejects an invalid id", () => {
    for (const id of ["adm_123", "x_" + "0".repeat(32), "adm_" + "G".repeat(32)]) {
      const r = response();
      r.results[0].id = id;
      expect(ok(r)).toBe(false);
    }
  });

  it("rejects an invalid org", () => {
    for (const org of ["", "a b", "x".repeat(65)]) {
      expect(AdmissionRequest.safeParse({ ...single(), org }).success).toBe(false);
    }
  });

  it("rejects duplicate group_key in results", () => {
    const r = response();
    r.results.push({ ...r.results[0] });
    expect(ok(r)).toBe(false);
  });

  it("accepts 500 results and rejects 501", () => {
    const withResults = (n: number) => {
      const r = response();
      r.results = Array.from({ length: n }, (_, i) => ({ ...r.results[0], group_key: `g${i}` }));
      return r;
    };
    expect(ok(withResults(500))).toBe(true);
    expect(ok(withResults(501))).toBe(false);
  });
});

