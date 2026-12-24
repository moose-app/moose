import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Logger } from "pino";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { afterEach, describe, expect, it } from "vitest";
import { createAdmission } from "../src/admission/handler.js";
import { AdmissionMetrics } from "../src/admission/metrics.js";
import { AdmissionRequest, AdmissionResponse } from "../src/admission/schema.js";
import { loadConfig } from "../src/config/index.js";
import { createPortServer, type PortServer } from "../src/entries/http.js";
import { createInternalApi } from "../src/entries/internal.js";
import { createMetrics } from "../src/entries/metrics.js";
import { startTelemetry } from "../src/telemetry/index.js";

// The global tracer provider can be set once per process; vitest runs each test file in its own.
const exporter = new InMemorySpanExporter();
const telemetry = startTelemetry({ exporter })!;

const ADM_KEY = "test-admission-key";
const JOB_KEY = "test-job-key";
const base = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_JOB_KEY: JOB_KEY, O2_ADMISSION_KEY: ADM_KEY };
const yaml = (admission: string) => `jobsApi: { enabled: true, callers: { job: { keyFromEnv: MOOSE_JOB_KEY } } }
admission: ${admission}
`;
const cfgFor = (admission = "{ enabled: true }", env: Record<string, string> = {}) => loadConfig({ ...base, ...env, NEOTAGS_CONFIG: "f" }, () => yaml(admission));

const log = { info: () => {}, warn: () => {}, error: () => {} } as unknown as Pick<Logger, "info" | "warn" | "error">;
const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(`./fixtures/admission/${name}`, import.meta.url), "utf8"));
const single = () => fixture("single-admit.request.json") as Record<string, any>;

let servers: PortServer[] = [];
afterEach(async () => {
  for (const s of servers) s.stopAccepting();
  await Promise.all(servers.map((s) => s.close(0)));
  servers = [];
});

async function serve(admission = "{ enabled: true }", extra: Partial<Parameters<typeof createAdmission>[0]> = {}) {
  const cfg = cfgFor(admission);
  const metrics = new AdmissionMetrics();
  const on = cfg.admission.enabled;
  const jobs = { runJob: () => Promise.reject(new Error("no runs here")) };
  const route = createInternalApi({
    keys: cfg.secrets.jobKeys!,
    jobs,
    log,
    ...(on && { admission: { key: cfg.secrets.admissionKey!, handle: createAdmission({ cfg: cfg.admission, metrics, log, ...extra }) } }),
  }).route;
  const page = createMetrics({ runs: { stats: () => ({ running: 0, queued: 0 }) }, capacity: 0, admission: metrics, draining: () => false });
  const server = createPortServer({ routes: { "/internal/": route }, log, name: "test", metrics: page });
  servers.push(server);
  await server.listen(0, "127.0.0.1");
  const port = (server.server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}`, port, metrics, page };
}

const post = (url: string, payload: unknown, headers: Record<string, string> = { authorization: `Bearer ${ADM_KEY}` }, path = "/internal/v1/admissions") =>
  fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof payload === "string" ? payload : JSON.stringify(payload) });

describe("admission endpoint", () => {
  it("admits the single group of a request", async () => {
    const { url } = await serve();
    const r = await post(url, single());
    expect(r.status).toBe(200);
    const res = AdmissionResponse.parse(await r.json());
    expect(res.results).toEqual([{ group_key: expect.any(String), id: expect.stringMatching(/^adm_[0-9a-f]{32}$/), verdict: "admit", reason: "none", source: "default" }]);
  });

  it("echoes an empty group_key (single alert without group-by)", async () => {
    const { url } = await serve();
    const req = single();
    req.groups = [{ ...req.groups[0], group_key: "", labels: {} }];
    const r = await post(url, req);
    expect(r.status).toBe(200);
    const res = AdmissionResponse.parse(await r.json());
    expect(res.results).toHaveLength(1);
    expect(res.results[0]!.group_key).toBe("");
  });

  it("answers every one of the 38 groups", async () => {
    const { url } = await serve();
    const req = AdmissionRequest.parse(fixture("multi-38-groups.request.json"));
    const res = AdmissionResponse.parse(await (await post(url, req)).json());
    expect(res.results.map((r) => r.group_key).sort()).toEqual(req.groups.map((g) => g.group_key).sort());
    expect(new Set(res.results.map((r) => r.id)).size).toBe(38);
  });

  it("answers out_of_scope outside admission.scope", async () => {
    const { url } = await serve("{ enabled: true, scope: { orgs: [other] } }");
    const res = AdmissionResponse.parse(await (await post(url, single())).json());
    expect(res.results.map((r) => [r.verdict, r.reason])).toEqual([["admit", "out_of_scope"]]);
  });

  it("does not limit by org when scope.orgs is empty", async () => {
    const { url } = await serve("{ enabled: true, scope: { orgs: [] } }");
    const res = AdmissionResponse.parse(await (await post(url, single())).json());
    expect(res.results.map((r) => r.reason)).toEqual(["none"]);
  });

  it("refuses a missing, wrong or job key with 401, in the error shape", async () => {
    const { url } = await serve();
    expect((await post(url, single(), {})).status).toBe(401);
    expect((await post(url, single(), { authorization: "Bearer wrong" })).status).toBe(401);
    const r = await post(url, single(), { authorization: `Bearer ${JOB_KEY}` });
    expect(r.status).toBe(401);
    expect(await r.json()).toEqual({ error: { code: "unauthorized", message: expect.any(String) } });
  });

  it("refuses the admission key on the runs and routines routes", async () => {
    const { url } = await serve();
    expect((await post(url, {}, undefined, "/internal/v1/runs")).status).toBe(401);
    expect((await post(url, {}, undefined, "/internal/v1/routines/x/fire")).status).toBe(401);
  });

  it("answers 400 for v 2 and for a body that is not the schema", async () => {
    const { url } = await serve();
    expect((await post(url, { ...single(), v: 2 })).status).toBe(400);
    expect((await post(url, "not json")).status).toBe(400);
  });

  it("answers 413 over 1 MiB", async () => {
    const { url } = await serve();
    const r = await post(url, "x".repeat(1024 * 1024 + 1));
    expect(r.status).toBe(413);
    expect(await r.json()).toEqual({ error: { code: "too_large", message: expect.any(String) } });
  });

  it("answers 404 in the error shape when admission.enabled is false, whatever the key", async () => {
    const { url } = await serve("{ enabled: false }");
    const all: Record<string, string>[] = [{ authorization: `Bearer ${ADM_KEY}` }, { authorization: `Bearer ${JOB_KEY}` }, {}];
    for (const headers of all) {
      const r = await post(url, single(), headers);
      expect(r.status).toBe(404);
      expect(await r.json()).toEqual({ error: { code: "not_found", message: expect.any(String) } });
    }
  });

  it("answers admit with reason busy while the pool is full, and shed requests take no slot", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const decide = async () => {
      calls++;
      await gate;
      return { verdict: "admit" as const, reason: "none" as const, source: "default" as const };
    };
    const { url, metrics } = await serve("{ enabled: true, concurrency: 1 }", { decide });
    const first = post(url, single());
    for (let i = 0; i < 200 && calls < 1; i++) await new Promise((r) => setTimeout(r, 5));
    expect(calls).toBe(1);
    // Different alerts, so none of them waits on the first one's flight.
    for (let n = 0; n < 3; n++) {
      const other = { ...single(), alert: { ...single().alert, id: `other${n}` } };
      const res = AdmissionResponse.parse(await (await post(url, other)).json());
      expect(res.results.map((r) => [r.verdict, r.reason])).toEqual([["admit", "busy"]]);
    }
    expect(calls).toBe(1);
    expect(metrics.inflight).toBe(1);
    release();
    expect((await first).status).toBe(200);
    expect(metrics.inflight).toBe(0);
    // The three shed requests did not leave a slot taken.
    const again = AdmissionResponse.parse(await (await post(url, { ...single(), alert: { ...single().alert, id: "fresh" } })).json());
    expect(again.results.map((r) => r.reason)).toEqual(["none"]);
  });

  it("answers admit busy and counts shed deadline when the budget is 0 or less", async () => {
    const { url, page } = await serve();
    const res = AdmissionResponse.parse(await (await post(url, { ...single(), deadline_ms: 300 })).json());
    expect(res.results.map((r) => [r.verdict, r.reason])).toEqual([["admit", "busy"]]);
    expect(page()).toContain('neotags_admission_shed_total{reason="deadline"} 1');
    await telemetry.flush();
    const root = exporter.getFinishedSpans().filter((s) => s.name === "invoke_agent admission").at(-1)!;
    expect(root.attributes["neotags.admission.budget_ms"]).toBe(0);
    expect(root.attributes["neotags.admission.shed"]).toBe("deadline");
  });

  it("answers admit degraded when decide throws, and still ends the span", async () => {
    const decide = async () => {
      throw new Error("boom");
    };
    const { url, page } = await serve("{ enabled: true }", { decide });
    const r = await post(url, { ...single(), alert: { ...single().alert, id: "throws" } });
    expect(r.status).toBe(200);
    const res = AdmissionResponse.parse(await r.json());
    expect(res.results.map((x) => [x.verdict, x.reason])).toEqual([["admit", "degraded"]]);
    expect(page()).toContain('neotags_admission_shed_total{reason="degraded"} 1');
    await telemetry.flush();
    const root = exporter.getFinishedSpans().filter((s) => s.name === "invoke_agent admission").at(-1)!;
    expect(root.attributes["neotags.admission.verdicts"]).toBe("admit:1");
  });

  it("shows the decisions on /metrics", async () => {
    const { url, page } = await serve();
    await post(url, single());
    const text = page();
    expect(text).toContain('neotags_admission_decisions_total{verdict="admit",reason="none",source="default",mode="shadow"} 1');
    expect(text).toContain('neotags_admission_duration_seconds_count{source="default"} 1');
    expect(text).toContain("neotags_admission_inflight 0");
  });
});

describe("admission trace", () => {
  const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
  const SPAN = "00f067aa0ba902b7";

  it("parents the root span on the caller's traceparent and records one event per group", async () => {
    const { url } = await serve();
    const req = AdmissionRequest.parse(fixture("multi-38-groups.request.json"));
    await post(url, req, { authorization: `Bearer ${ADM_KEY}`, traceparent: `00-${TRACE}-${SPAN}-01` });
    await telemetry.flush();
    const root = exporter.getFinishedSpans().find((s) => s.name === "invoke_agent admission" && s.spanContext().traceId === TRACE)!;
    expect(root.spanContext().traceId).toBe(TRACE);
    expect(root.parentSpanContext?.spanId).toBe(SPAN);
    expect(root.attributes).toMatchObject({ "gen_ai.agent.name": "admission", "neotags.admission.groups": 38, "neotags.admission.verdicts": "admit:38", "neotags.admission.source": "default" });
    const events = root.events.filter((e) => e.name === "admission.result");
    expect(events).toHaveLength(38);
    expect(events[0]!.attributes).toMatchObject({ verdict: "admit", reason: "none", source: "default" });
  });
});

describe("admission config", () => {
  it("refuses a key equal to a job caller's", () => {
    expect(() => cfgFor("{ enabled: true }", { O2_ADMISSION_KEY: JOB_KEY })).toThrow(/give each its own/);
  });

  it("refuses a key equal to O2's", () => {
    const o2 = (admission: string) => loadConfig({ ...base, O2_AGENT_API_KEY: ADM_KEY, NEOTAGS_CONFIG: "f" }, () => `o2Gateway: { enabled: true }\n${yaml(admission)}`);
    expect(() => o2("{ enabled: true }")).toThrow(/give each its own/);
  });

  it("needs the key's env var and jobsApi", () => {
    expect(() => loadConfig({ SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_JOB_KEY: JOB_KEY, NEOTAGS_CONFIG: "f" }, () => yaml("{ enabled: true }"))).toThrow(/O2_ADMISSION_KEY/);
    expect(() => loadConfig({ ...base, NEOTAGS_CONFIG: "f" }, () => "admission: { enabled: true }")).toThrow(/jobsApi/);
  });

  it("refuses marginMs that leaves no deadline", () => {
    expect(() => cfgFor("{ enabled: true, marginMs: 3000 }")).toThrow(/marginMs/);
  });

  it("reads no key while disabled", () => {
    expect(loadConfig({ SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", NEOTAGS_CONFIG: "f" }, () => "").secrets.admissionKey).toBeUndefined();
  });
});
