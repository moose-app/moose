import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pino } from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Catalog, CatalogError, type CatalogFile } from "../src/catalog/catalog.js";
import { catalogCheckMain } from "../src/catalog/check.js";
import { readCatalogFiles } from "../src/catalog/files.js";
import { compareRank, globsIntersect, labelsRank, matchesGlob, matchesLabels, matchesPath, pathGlobError, pathRank, pathsIntersect } from "../src/catalog/match.js";
import { CatalogStore } from "../src/catalog/store.js";
import { loadConfig } from "../src/config/index.js";
import { createMetrics } from "../src/entries/metrics.js";
import { DEFAULT_TRIGGERS, trigger } from "../src/router/routes.js";
import { skillsFor } from "../src/skills/registry.js";
import { createServiceOwner } from "../src/skills/service-owner/index.js";
import { CatalogMetrics } from "../src/catalog/metrics.js";
import { claimsMatch } from "../src/skills/service-owner/questions.js";
import type { SkillContext } from "../src/skills/types.js";
import type { Notifier, Task } from "../src/task.js";
import { routerFor } from "./router-fakes.js";

const base = (team: string) => `team: ${team}, channels: [C0TEAM1], oncall: { name: ${team} on-call, slack: S0GROUP1 }`;
const DEFAULT = `default: { ${base("sre")} }\n`;
/** A catalog of services given as `name: extra fields` (flow YAML). */
const yaml = (services: Record<string, string>) =>
  `${DEFAULT}services:\n${Object.entries(services)
    .map(([n, extra]) => `  - { name: ${n}, ${base(`${n}-team`)}, ${extra} }\n`)
    .join("")}`;
const build = (services: Record<string, string>) => Catalog.from([{ name: "c.yaml", text: yaml(services) }]);
const alerts = (...selectors: string[]) => `alerts: [${selectors.map((s) => `{ match: ${s} }`).join(", ")}]`;
const paths = (...p: string[]) => `repos: [{ project: platform/mono, paths: [${p.map((x) => JSON.stringify(x)).join(", ")}] }]`;

function issuesOf(files: CatalogFile[] | string): string[] {
  try {
    Catalog.from(typeof files === "string" ? [{ name: "c.yaml", text: files }] : files);
  } catch (err) {
    expect(err).toBeInstanceOf(CatalogError);
    return (err as CatalogError).issues;
  }
  throw new Error("the catalog was accepted");
}

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "catalog-"));
  dirs.push(d);
  return d;
};
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

/** Every string over `alphabet` up to `max` long. */
const strings = (alphabet: string[], max: number): string[][] => {
  const all: string[][] = [[]];
  for (let from = 0, n = 0; n < max; n++) {
    const to = all.length;
    for (; from < to; from++) for (const c of alphabet) all.push([...all[from]!, c]);
  }
  return all;
};

describe("catalog patterns", () => {
  it("matches * within a value and never treats another character as special", () => {
    expect(matchesGlob("pay*", "payments")).toBe(true);
    expect(matchesGlob("*-api", "pay-api-api")).toBe(true);
    expect(matchesGlob("a*b*c", "a-b-b-c")).toBe(true);
    expect(matchesGlob("a.c", "abc")).toBe(false);
    expect(matchesGlob("pay", "payments")).toBe(false);
    expect(matchesGlob("*", "")).toBe(true);
  });

  it("matches a path segment by segment", () => {
    expect(matchesPath("api/**", ["api", "src", "a.ts"])).toBe(true);
    expect(matchesPath("api/**", ["api"])).toBe(true);
    expect(matchesPath("api/*", ["api", "src", "a.ts"])).toBe(false);
    expect(matchesPath("**/*.tf", ["a", "b", "main.tf"])).toBe(true);
    expect(matchesPath("**", [])).toBe(true);
  });

  it("refuses path patterns that would not mean what they look like", () => {
    for (const p of ["/api/**", "api/", "a//b", "../x", "./x", "a/**b", "a/{b,c}", "a?", "!a", "a b"]) expect(pathGlobError(p), p).toBeTruthy();
    for (const p of ["**", "api/**", "api/*.ts", "**/Dockerfile"]) expect(pathGlobError(p), p).toBeUndefined();
  });

  // The two properties conflict detection rests on, over every short pattern: an overlap is found exactly when some value
  // shows it, and a pattern that matches strictly less never ranks below the wider one.
  it("agrees with brute force on overlap and never ranks the narrower pattern lower", () => {
    const check = (patterns: string[], values: string[][], matches: (p: string, v: string[]) => boolean, meet: (a: string, b: string) => boolean, rank: (p: string) => readonly number[]) => {
      const hits = new Map(patterns.map((p) => [p, new Set(values.filter((v) => matches(p, v)))]));
      for (const a of patterns) {
        for (const b of patterns) {
          const [ha, hb] = [hits.get(a)!, hits.get(b)!];
          const common = [...ha].filter((v) => hb.has(v)).length;
          if (meet(a, b) !== common > 0) throw new Error(`overlap of ${a} and ${b}`);
          if (common === ha.size && ha.size < hb.size && compareRank(rank(a), rank(b)) < 0) throw new Error(`${a} is narrower than ${b} but ranks lower`);
        }
      }
    };
    const globs = strings(["a", "b", "*"], 3)
      .slice(1)
      .map((c) => c.join(""));
    check(
      globs,
      strings(["a", "b", "z"], 6),
      (p, v) => matchesGlob(p, v.join("")),
      globsIntersect,
      (p) => labelsRank({ l: p }),
    );
    const globPaths = strings(["a", "*", "**", "a*"], 3)
      .slice(1)
      .map((c) => c.join("/"));
    check(globPaths, strings(["a", "ab", "z"], 6), matchesPath, pathsIntersect, pathRank);
  });
});

describe("catalog validation", () => {
  it("accepts the example, and answers from it", () => {
    const c = Catalog.from([{ name: "catalog.example.yaml", text: readFileSync("config/catalog.example.yaml", "utf8") }]);
    expect(c.byAlert({ service: "payment-api", component: "batch" })).toMatchObject({ matched: true, service: { name: "payment-batch" } });
    expect(c.byRuntime("cluster-a", "payments-eu")).toMatchObject({ service: { name: "payment-api" } });
    expect(c.byRepo("platform/deployments", "clusters/cluster-a/payments/app.yaml")).toMatchObject({ service: { name: "payment-api" } });
  });

  it("names the file, service and field of every problem", () => {
    const issues = issuesOf([
      { name: "a.yaml", text: yaml({ api: "alert: []" }) },
      { name: "b.yaml", text: `services:\n  - { name: web, ${base("w")}, repos: [{ project: solo, paths: ["x/"] }], runtime: [{ cluster: c, namespaces: [] }] }\n` },
      { name: "c.yaml", text: "services: [\n" },
    ]);
    expect(issues[0]).toMatch(/^a\.yaml: services\[api\]: .*alert/);
    expect(issues).toContainEqual(expect.stringMatching(/^b\.yaml: services\[web\]\.repos\[0\]\.project: a project path/));
    expect(issues).toContainEqual(expect.stringMatching(/^b\.yaml: services\[web\]\.repos\[0\]\.paths\[0\]: path "x\/": .*x\/\*\*/));
    expect(issues).toContainEqual(expect.stringMatching(/^b\.yaml: services\[web\]\.runtime\[0\]\.namespaces: needs at least one entry/));
    expect(issues).toContainEqual(expect.stringMatching(/^c\.yaml: not valid YAML/));
  });

  it("refuses a file that is not a mapping, a selector without labels and an on-call nobody can reach", () => {
    expect(issuesOf("- a\n")[0]).toMatch(/^c\.yaml: /);
    expect(issuesOf(yaml({ api: alerts("{}") }))[0]).toMatch(/alerts\[0\]\.match: needs at least one label/);
    expect(issuesOf(DEFAULT.replace(", slack: S0GROUP1", ""))[0]).toMatch(/default\.oncall: needs slack .* or url/);
    expect(issuesOf(DEFAULT.replace("slack: S0GROUP1", "url: 'javascript:x'"))[0]).toMatch(/default\.oncall\.url: an http/);
  });

  it("needs exactly one default and unique service names, across files", () => {
    expect(issuesOf("services: []\n")).toEqual([expect.stringMatching(/no file sets default/)]);
    const issues = issuesOf([
      { name: "a.yaml", text: yaml({ api: "" }) },
      { name: "b.yaml", text: yaml({ api: "" }) },
    ]);
    expect(issues).toEqual([expect.stringMatching(/default is set in more than one file: a\.yaml, b\.yaml/), 'service "api" is defined twice: a.yaml and b.yaml']);
  });

  it.each([
    ["alert selectors", { a: alerts("{ team: x }"), b: alerts("{ team: x }") }],
    ["overlapping alert patterns", { a: alerts('{ alertname: "Pay*" }'), b: alerts('{ alertname: "*Api" }') }],
    ["namespaces", { a: "runtime: [{ cluster: c, namespaces: [n] }]", b: "runtime: [{ cluster: c, namespaces: [m, n] }]" }],
    ["paths", { a: paths("api/**"), b: paths("api/**") }],
    ["whole repositories, whatever the case", { a: "repos: [{ project: g/p }]", b: "repos: [{ project: G/P }]" }],
  ])("reports equally specific %s of two services as a conflict", (_what, services) => {
    expect(issuesOf(yaml(services))).toEqual([expect.stringMatching(/^services "a" \(c\.yaml\) and "b" \(c\.yaml\): .*equally specific/)]);
  });

  it("takes rules that differ in specificity, cannot meet, or belong to one service", () => {
    expect(build({ a: alerts("{ team: x }", '{ team: "x*" }', "{ team: x }"), b: alerts("{ team: y }", "{ team: x, tier: db }") }).warnings).toEqual([]);
    build({ a: paths("**"), b: paths("api/**"), c: paths("api/x.ts") });
  });
});

describe("catalog lookups", () => {
  const services = {
    api: `${alerts("{ service: api }", '{ alertname: "Api*" }')}, ${paths("**")}, runtime: [{ cluster: "*", namespaces: ["api*"] }]`,
    db: `${alerts("{ service: api, tier: db }")}, ${paths("db/**", "docs/db.md")}, runtime: [{ cluster: cluster-a, namespaces: [api-db] }]`,
    ops: `${alerts("{ job: ops }")}, ${paths("docs/**")}`,
  };
  const c = build(services);
  const name = (r: ReturnType<Catalog["byService"]>) => (r.matched ? r.service.name : r.reason);

  it("finds a service by name, whatever the case", () => {
    expect(c.byService(" API ")).toMatchObject({ matched: true, owner: { team: "api-team" } });
  });

  it("lets the most specific rule win", () => {
    expect(name(c.byAlert({ service: "api", other: "x" }))).toBe("api");
    expect(name(c.byAlert({ service: "api", tier: "db" }))).toBe("db");
    expect(name(c.byRuntime("cluster-b", "api-db"))).toBe("api");
    expect(name(c.byRuntime("cluster-a", "api-db"))).toBe("db");
    expect(name(c.byRepo("Platform/Mono", "src/a.ts"))).toBe("api");
    expect(name(c.byRepo("platform/mono", "/db/schema.sql"))).toBe("db");
    expect(name(c.byRepo("platform/mono", "docs/db.md"))).toBe("db");
    expect(name(c.byRepo("platform/mono", "docs/a.md"))).toBe("ops");
    expect(name(c.byRepo("platform/mono"))).toBe("api");
  });

  it("never lets a rule of only wildcards beat an exact selector", () => {
    const two = build({ a: alerts("{ service: x }"), b: alerts('{ alertname: "*", cluster: "*" }'), c: alerts("{ service: x, tier: db }") });
    const to = (labels: Record<string, string>) => two.byAlert({ service: "x", alertname: "Down", cluster: "c1", ...labels });
    expect(to({})).toMatchObject({ service: { name: "a" } });
    expect(to({ tier: "db" })).toMatchObject({ service: { name: "c" } });
    // Equal exact labels: more labels win.
    expect(compareRank(labelsRank({ service: "x", cluster: "*" }), labelsRank({ service: "x" }))).toBeGreaterThan(0);
  });

  // Over every selector of two labels: a selector whose label sets are a strict subset never ranks higher.
  it("never ranks a narrower selector below a wider one", () => {
    const options = [undefined, "a", "a*", "*a", "*"];
    const selectors = options.flatMap((x) => options.map((y) => ({ ...(x && { x }), ...(y && { y }) }))).filter((m) => Object.keys(m).length);
    const values = [undefined, "", "a", "aa", "ab", "ba", "bab", "b"];
    const sets = values.flatMap((x) => values.map((y) => ({ ...(x !== undefined && { x }), ...(y !== undefined && { y }) }) as Record<string, string>));
    const hits = selectors.map((m) => sets.filter((l) => matchesLabels(m, l)));
    selectors.forEach((a, i) =>
      selectors.forEach((b, j) => {
        if (hits[i]!.length < hits[j]!.length && hits[i]!.every((l) => hits[j]!.includes(l))) {
          expect(compareRank(labelsRank(a), labelsRank(b)), `${JSON.stringify(a)} under ${JSON.stringify(b)}`).toBeGreaterThanOrEqual(0);
        }
      }),
    );
  });

  it("says that a third rule does not settle a tie, only changing the patterns does", () => {
    const issues = issuesOf(
      yaml({
        a: 'runtime: [{ cluster: c1, namespaces: ["*"] }]',
        b: 'runtime: [{ cluster: "*", namespaces: [kube-system] }]',
        c: "runtime: [{ cluster: c1, namespaces: [kube-system] }]",
      }),
    );
    expect(issues).toEqual([expect.stringMatching(/"a".*"b".*change one of the two patterns; a more specific third rule does not settle it/)]);
  });

  it("answers a namespace without a cluster only when every cluster's best rule names one service", () => {
    expect(name(c.byRuntime(undefined, "api-web"))).toBe("api");
    // db in cluster-a, api in every other cluster.
    expect(c.byRuntime(undefined, "api-db")).toMatchObject({ reason: "conflict", candidates: ["api", "db"] });
    expect(name(c.byRuntime(undefined, "kube-system"))).toBe("not_found");
    const two = build({ a: 'runtime: [{ cluster: c1, namespaces: ["pay*"] }]', b: "runtime: [{ cluster: c2, namespaces: [payments] }]" });
    expect(two.byRuntime(undefined, "payments")).toMatchObject({ reason: "conflict", candidates: ["a", "b"] });
    const one = build({ a: 'runtime: [{ cluster: c1, namespaces: ["pay*"] }]', b: "runtime: [{ cluster: c1, namespaces: [payments] }]" });
    expect(name(one.byRuntime(undefined, "payments"))).toBe("b");
  });

  it("answers a miss with the default owner", () => {
    const miss = { matched: false, reason: "not_found", owner: { team: "sre" } };
    expect(c.byService("nope")).toMatchObject(miss);
    expect(c.byService("constructor")).toMatchObject(miss);
    expect(c.byAlert({ service: "other" })).toMatchObject(miss);
    expect(c.byAlert({})).toMatchObject(miss);
    expect(c.byRepo("other/repo", "a")).toMatchObject(miss);
    expect(c.byRepo("platform/mono", "src/../../x")).toMatchObject(miss);
    expect(c.byRuntime("cluster-a", "kube-system")).toMatchObject(miss);
  });

  it("warns about selectors that only some alerts tie, and answers such an alert with the default owner and why", () => {
    expect(c.warnings).toContainEqual(expect.stringMatching(/"api".*"ops".*\{service="api"\} and \{job="ops"\}/));
    expect(c.byAlert({ service: "api", job: "ops" })).toMatchObject({ matched: false, reason: "conflict", candidates: ["api", "ops"], owner: { team: "sre" } });
  });

  it("gives the same answers on every call and whatever the order of the entries", () => {
    const other = build(Object.fromEntries(Object.entries(services).reverse()));
    const asked: Record<string, string>[] = [{ service: "api" }, { service: "api", tier: "db" }, { service: "api", job: "ops" }, { alertname: "ApiDown" }, {}];
    for (const labels of asked) {
      expect(c.byAlert(labels)).toEqual(c.byAlert(labels));
      expect(other.byAlert(labels)).toEqual(c.byAlert(labels));
    }
  });
});

describe("catalog files", () => {
  it("reads a file, or a directory's YAML files by name", () => {
    const d = tmp();
    writeFileSync(join(d, "b.yml"), "b");
    writeFileSync(join(d, "a.yaml"), "a");
    writeFileSync(join(d, ".hidden.yaml"), "x");
    writeFileSync(join(d, "README.md"), "x");
    expect(readCatalogFiles(d)).toEqual([
      { name: "a.yaml", text: "a" },
      { name: "b.yml", text: "b" },
    ]);
    expect(readCatalogFiles(join(d, "b.yml"))).toEqual([{ name: "b.yml", text: "b" }]);
    expect(() => readCatalogFiles(tmp())).toThrow(/no \*\.yaml or \*\.yml file/);
    expect(() => readCatalogFiles(join(d, "none"))).toThrow(/ENOENT/);
  });
});

describe("catalog store", () => {
  const store = (text: string) => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const files = { text, gone: false };
    const read = () => {
      if (files.gone) throw new Error("ENOENT");
      return [{ name: "c.yaml", text: files.text }];
    };
    return { log, files, store: () => new CatalogStore({ path: "/x", log, read }) };
  };

  it("does not start on an invalid or unreadable catalog", () => {
    expect(() => store("services: 1").store()).toThrow(CatalogError);
    expect(() => new CatalogStore({ path: "/does/not/exist", log: pino({ level: "silent" }) })).toThrow(/ENOENT/);
  });

  it("takes a valid change, and keeps the last good version on a bad one, reported once", () => {
    const f = store(yaml({ api: "" }));
    const s = f.store();
    const page = () => s.metrics.render().join("\n");
    s.reload();
    expect(page()).toMatch(/reloads_total\{result="ok"\} 0/);

    f.files.text = yaml({ api: "", web: "" });
    s.reload();
    expect(s.byService("web").matched).toBe(true);
    expect(page()).toMatch(/reloads_total\{result="ok"\} 1/);
    expect(page()).toMatch(/catalog_services 2/);

    const good = f.files.text;
    f.files.text = "services: [";
    s.reload();
    s.reload();
    expect(s.byService("web").matched).toBe(true);
    expect(f.log.error).toHaveBeenCalledTimes(1);
    expect(page()).toMatch(/reloads_total\{result="failed"\} 1/);
    expect(page()).toMatch(/catalog_stale 1/);

    f.files.gone = true;
    s.reload();
    s.reload();
    expect(f.log.error).toHaveBeenCalledTimes(2);
    expect(s.byService("web").matched).toBe(true);

    Object.assign(f.files, { text: good, gone: false });
    s.reload();
    expect(page()).toMatch(/catalog_stale 0/);
  });

  it("picks up a ConfigMap mount's swapped version on its timer", async () => {
    const d = tmp();
    const version = (v: string, text: string) => {
      mkdirSync(join(d, v));
      writeFileSync(join(d, v, "c.yaml"), text);
      symlinkSync(v, join(d, "..tmp"));
      renameSync(join(d, "..tmp"), join(d, "..data"));
    };
    version("..v1", yaml({ api: "" }));
    symlinkSync("..data/c.yaml", join(d, "c.yaml"));
    const s = new CatalogStore({ path: d, log: pino({ level: "silent" }) }).watch(0.01);
    try {
      expect(s.has("web")).toBe(false);
      version("..v2", yaml({ web: "" }));
      await vi.waitFor(() => expect(s.has("web")).toBe(true));
    } finally {
      s.stop();
    }
  });

  it("counts every lookup under fixed labels and logs a gap without the alert's other labels", () => {
    const f = store(yaml({ api: alerts("{ service: api }") }));
    const s = f.store();
    s.byAlert({ service: "api" });
    expect(f.log.warn).not.toHaveBeenCalled();
    s.byAlert({ alertname: "Down", service: "x".repeat(500), description: "private" });
    expect(f.log.warn).toHaveBeenCalledTimes(1);
    expect(f.log.warn.mock.calls[0]![0]).toEqual({ by: "alert", reason: "not_found", asked: { alertname: "Down", service: "x".repeat(200) } });
    const page = createMetrics({ runs: { stats: () => ({ running: 0, queued: 0 }) } as never, capacity: 1, draining: () => false, catalog: s.metrics })();
    expect(page).toContain('moose_catalog_lookups_total{by="alert",outcome="matched"} 1');
    expect(page).toContain('moose_catalog_lookups_total{by="alert",outcome="not_found"} 1');
    expect(page.match(/^moose_catalog_lookups_total\{/gm)).toHaveLength(15);
    expect(page).not.toContain("Down");
  });

  it("redacts a logged value before cutting it", () => {
    const f = store(yaml({ api: "" }));
    // Built here, so the secret scan does not take the fake key for a real one.
    f.store().byService(`${"x ".repeat(95)}${"AKIA" + "ABCDEFGHIJKLMNOP"}`);
    expect(JSON.stringify(f.log.warn.mock.calls)).not.toContain("AKIA");
  });

  it("logs a namespace gap asked without a cluster", () => {
    const f = store(yaml({ api: "" }));
    f.store().byRuntime(undefined, "nowhere");
    expect(f.log.warn.mock.calls[0]![0]).toEqual({ by: "runtime", reason: "not_found", asked: { namespace: "nowhere" } });
  });
});

describe("catalog-check", () => {
  const run = (...args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    return { code: catalogCheckMain(args, { out: (l) => out.push(l), err: (l) => err.push(l) }), out, err };
  };
  const file = (text: string) => {
    const p = join(tmp(), "c.yaml");
    writeFileSync(p, text);
    return p;
  };

  it("exits 0 on a valid catalog, and prints possible conflicts as warnings", () => {
    expect(run("config/catalog.example.yaml")).toMatchObject({ code: 0, out: ["service catalog ok: 2 service(s) in 1 file(s)"] });
    const r = run(file(yaml({ a: alerts("{ x: a }"), b: alerts("{ y: b }") })));
    expect(r.code).toBe(0);
    expect(r.err).toEqual([expect.stringMatching(/^warning: services "a"/)]);
  });

  it("exits 1 on a conflict, a missing path and bad usage", () => {
    const r = run(file(yaml({ a: alerts("{ x: a }"), b: alerts("{ x: a }") })));
    expect(r.code).toBe(1);
    expect(r.err.join("\n")).toMatch(/services "a" \(c\.yaml\) and "b" \(c\.yaml\)/);
    expect(run("/does/not/exist").code).toBe(1);
    expect(run().code).toBe(1);
    expect(run("a", "b").code).toBe(1);
  });
});

describe("service-owner", () => {
  const log = pino({ level: "silent" });
  const text = yaml({
    "payment-api":
      'owners: [{ name: "Ann <!channel>", slack: U0ANN }], repos: [{ project: pay/api }, { project: g/mono, paths: ["pay/**"] }], runtime: [{ cluster: cluster-a, namespaces: [payments] }]',
    billing: "",
  });
  const catalog = new CatalogStore({ path: "/x", log, read: () => [{ name: "c.yaml", text }] });

  async function ask(question: string, o: { route?: string; without?: boolean; catalog?: CatalogStore } = {}) {
    const sent: string[] = [];
    const notifier: Notifier = { reply: vi.fn(async (_t, t) => void sent.push(t)), react: vi.fn() };
    const chat = vi.fn(async () => ({ text: JSON.stringify({ route: o.route ?? "none" }), usage: { promptTokens: 1, completionTokens: 1 } }));
    const router = routerFor({
      botName: "moose",
      notifier,
      log,
      llm: { chat },
      skills: [createServiceOwner()],
      context: () => ({ notifier, log, ...(!o.without && { catalog: o.catalog ?? catalog }) }) as unknown as SkillContext,
    });
    const task: Task = { id: "e", source: "slack", actor: { id: "U1" }, text: question, reply: { kind: "slack", channel: "C1" } };
    await router.handle(task);
    return { answer: sent.join("\n"), llmCalls: chat.mock.calls.length };
  }

  it("answers who owns a service from the catalog, without the LLM and without a mention", async () => {
    const { answer, llmCalls } = await ask("who owns payment-api?");
    expect(llmCalls).toBe(0);
    expect(answer).toBe(
      [
        "*payment-api*",
        "• Team: payment-api-team",
        "• On-call: payment-api-team on-call",
        "• Channels: <#C0TEAM1>",
        "• Owners: Ann &lt;!channel&gt;",
        "• Repositories: `pay/api`, `g/mono` (`pay/**`)",
        "• Runs in: `cluster-a` / `payments`",
      ].join("\n"),
    );
    expect(answer).not.toMatch(/<@|<!/);
  });

  it("answers in Chinese when asked in Chinese", async () => {
    expect((await ask("payment-api 归谁？")).answer).toContain("• 团队: payment-api-team");
  });

  it("names the default owner for an unknown service", async () => {
    expect((await ask("who owns ledger?", { route: "service-owner" })).answer).toMatch(/^`ledger` is not in the service catalog/);
    expect((await ask("who is on call for today?", { route: "service-owner" })).answer).toMatch(/I don't see a service/);
    const { answer } = await ask("who owns `ledger-api`?");
    expect(answer).toMatch(/^`ledger-api` is not in the service catalog/);
    expect(answer).toContain("On-call: sre on-call");
  });

  it("finds the services in a question the router's LLM sent here, or asks for one", async () => {
    const both = (await ask("I need a contact for payment-api and billing", { route: "service-owner" })).answer;
    expect(both).toContain("*payment-api*");
    expect(both).toContain("*billing*");
    expect((await ask("whom do I ask about the ledger thing", { route: "service-owner" })).answer).toMatch(/I don't see a service.*\n• Team: sre/);
    expect((await ask("who owns billing", { without: true })).answer).toMatch(/not configured/);
  });

  it("records a gap for a question that names no listed service", async () => {
    const gaps = () => Number(/by="service",outcome="not_found"\} (\d+)/.exec(catalog.metrics.render().join("\n"))![1]);
    const before = gaps();
    await ask("whom do I ask about the ledger thing", { route: "service-owner" });
    expect(gaps()).toBe(before + 1);
  });

  it("says which names it matched in a question the fixed ones don't cover, without counting a gap", async () => {
    const gaps = () => Number(/by="service",outcome="not_found"\} (\d+)/.exec(catalog.metrics.render().join("\n"))![1]);
    const before = gaps();
    const { answer } = await ask("who should I ping about the ledger api and billing", { route: "service-owner" });
    expect(answer).toMatch(/^I matched `billing` in your question; any other name in it is not in the service catalog/);
    expect(gaps()).toBe(before);
    expect((await ask("who owns billing")).answer).toMatch(/^\*billing\*/);
  });

  it("keeps one oversized service's reply short, cutting whole lines", async () => {
    const long = "n".repeat(190);
    const owners = Array.from({ length: 10 }, (_, i) => `{ name: "${long}${i}", slack: U0ANN }`).join(", ");
    const repos = Array.from({ length: 10 }, (_, i) => `{ project: g/${long}${i} }`).join(", ");
    const big = new CatalogStore({ path: "/x", log, read: () => [{ name: "c.yaml", text: yaml({ s1: `owners: [${owners}], repos: [${repos}]` }) }] });
    const { answer } = await ask("who owns s1", { catalog: big });
    expect(answer.length).toBeLessThanOrEqual(3500);
    expect(answer).toMatch(/^\*s1\*\n/);
    expect(answer).toMatch(/\(shortened: ask about one service by name\)$/);
    for (const line of answer.split("\n").filter((l) => l.startsWith("• Owners") || l.startsWith("• Repositories"))) expect(line.endsWith(`9`) || line.endsWith("9`")).toBe(true);
  });

  it("claims a fixed question only when it is certain of it", () => {
    const claims = (t: string) => DEFAULT_TRIGGERS["service-owner"]!.map((x) => trigger(x).exec(t)).some((m) => m && claimsMatch(m, (n) => n === "payment-api"));
    for (const t of [
      "who owns payment-api",
      "Who owns the payment-api service?",
      "who's on call for `billing`?",
      "payment-api归谁",
      "payment-api 服务归谁管",
      "payment-api 的负责人是谁",
      "谁负责payment-api服务？",
      "who owns `ledger-api`.",
    ]) {
      expect(claims(t), t).toBe(true);
    }
    for (const t of ["who owns this", "who owns the follow-up?", "post-mortem 归谁", "who owns ledger-api", "who is on call for today?", "这个归谁", "who owns the `ticket`?", "谁负责 `SRE-194`"])
      expect(claims(t), t).toBe(false);
    // A configured trigger is not judged, even one that captures a word or matches a built-in question.
    for (const configured of ["who is on call for (?:today|tonight)", "who is on call for (today|tonight)", "who is on call for (?<service>today|tonight)"]) {
      expect(
        claimsMatch(trigger(configured).exec("who is on call for tonight")!, () => false),
        configured,
      ).toBe(true);
    }
  });

  it("leaves an uncertain fixed question to the router", async () => {
    for (const t of ["who is responsible for the outage?", "who owns the follow-up?", "who owns ledger-api", "bug 归谁"]) {
      expect((await ask(t)).llmCalls, t).toBe(1);
    }
    expect((await ask("who owns billing")).llmCalls).toBe(0);
  });

  it("takes a listed name that looks like a ticket id", async () => {
    const c = new CatalogStore({ path: "/x", log, read: () => [{ name: "c.yaml", text: yaml({ "redis-2": "" }) }] });
    expect(await ask("who owns redis-2", { catalog: c })).toMatchObject({ llmCalls: 0, answer: expect.stringMatching(/^\*redis-2\*/) });
  });

  it("says which services it left out past five", async () => {
    const names = ["s1", "s2", "s3", "s4", "s5", "s6", "s7"];
    const c = new CatalogStore({ path: "/x", log, read: () => [{ name: "c.yaml", text: yaml(Object.fromEntries(names.map((n) => [n, ""]))) }] });
    const { answer } = await ask(`contacts for ${names.join(" ")}`, { route: "service-owner", catalog: c });
    expect(answer).toMatch(/^I answered for `s1`, `s2`, `s3`, `s4`, `s5`\. Your question also names `s6`, `s7`/);
  });

  it("never shows one service's lines under another when shortening", async () => {
    const names = ["a", "b", "c", "d", "e"].map((x) => `${x}${"n".repeat(90)}`);
    const owners = Array.from({ length: 10 }, (_, i) => `{ name: "${"o".repeat(150)}${i}", slack: U0ANN }`).join(", ");
    const c = new CatalogStore({ path: "/x", log, read: () => [{ name: "c.yaml", text: yaml(Object.fromEntries(names.map((n) => [n, `owners: [${owners}]`]))) }] });
    const { answer } = await ask(`contacts for ${names.join(" ")}`, { route: "service-owner", catalog: c });
    const [intro, ...blocks] = answer.split("\n\n");
    // The intro names exactly the services the reply holds, and the others as left out.
    const answered = blocks.map((b) => /^\*(\S+)\*\n/.exec(b)![1]!);
    expect(answered.length).toBeLessThan(names.length);
    expect(intro).toContain(`I answered for ${answered.map((n) => `\`${n}\``).join(", ")}.`);
    expect(intro).toContain(
      `also names ${names
        .slice(answered.length)
        .map((n) => `\`${n}\``)
        .join(", ")}`,
    );
  });

  it("caps a long left-out list", async () => {
    const names = Array.from({ length: 200 }, (_, i) => `service-number-${i}`);
    const c = new CatalogStore({ path: "/x", log, read: () => [{ name: "c.yaml", text: yaml(Object.fromEntries(names.map((n) => [n, ""]))) }] });
    const { answer } = await ask(`contacts for ${names.join(" ")}`, { route: "service-owner", catalog: c });
    expect(answer).toContain("(and 185 more)");
    expect(answer).toContain("*service-number-4*");
  });

  it("shortens long path lists instead of dropping the line", async () => {
    const globs = Array.from({ length: 150 }, (_, i) => `"dir${i}/**"`).join(", ");
    const c = new CatalogStore({ path: "/x", log, read: () => [{ name: "c.yaml", text: yaml({ mono: `repos: [{ project: g/mono, paths: [${globs}] }]` }) }] });
    expect((await ask("who owns mono", { catalog: c })).answer).toMatch(/• Repositories: `g\/mono` \(.*and 140 more\)/);
  });

  it("is registered only with catalog.path", () => {
    const names = (y: string) => skillsFor(loadConfig({ SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_CONFIG: "f" }, () => y)).map((s) => s.name);
    expect(names("")).not.toContain("service-owner");
    expect(names("catalog: { path: /c }\n")).toContain("service-owner");
    expect(names("catalog: { path: /c }\nskills: { disabled: [service-owner] }\n")).not.toContain("service-owner");
    expect(() => names("catalog: { file: /c }\n")).toThrow(/file/);
  });
});

describe("catalog-check entrypoint", () => {
  it("runs without configuration and fetches no secrets", () => {
    const env = { PATH: process.env.PATH, AWS_SECRETS_MANAGER_SECRET_IDS: "no-such-secret" };
    const r = spawnSync(process.execPath, ["--import", "tsx", "src/index.ts", "catalog-check", "config/catalog.example.yaml"], { env, encoding: "utf8", timeout: 20_000 });
    expect(r.status, r.stderr).toBe(0);
  }, 30_000);
});

describe("server wiring", () => {
  // server.ts has no boot test; without the catalog in the skill context, service-owner answers "not configured".
  it("runs without a catalog only with admission, offering no service-owner and saying so in the metrics", () => {
    const server = readFileSync("src/server.ts", "utf8");
    expect(server).toContain("createCatalog(cfg.catalog, log, cfg.admission.enabled)");
    expect(server).toContain("skillsFor(cfg, !!catalog)");
    expect(server).toContain("route: createRouter({ catalog, log })");
    expect(server).toContain("catalog?.metrics ?? new CatalogMetrics(true)");
    expect(new CatalogMetrics(true).render()).toContain("moose_catalog_load_failed 1");
    expect(new CatalogMetrics().render()).toContain("moose_catalog_load_failed 0");
  });

  it("passes the catalog to the skills", () => {
    expect(readFileSync("src/server.ts", "utf8")).toMatch(/context: \(\) =>\s*llm && \{[^}]*?\n\s*catalog,\n/);
  });
});
