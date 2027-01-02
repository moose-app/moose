import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import type { Logger } from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdmission } from "../src/admission/handler.js";
import { AdmissionMetrics } from "../src/admission/metrics.js";
import { loadConfig } from "../src/config/index.js";
import { Database } from "../src/db/index.js";
import { createPortServer, readBody, type PortServer } from "../src/entries/http.js";
import { createInternalApi } from "../src/entries/internal.js";
import { createMetrics } from "../src/entries/metrics.js";
import { createO2Entry } from "../src/entries/o2.js";
import { RunManager } from "../src/runs/manager.js";

// The port with a database that is gone (docs/design/019 §1): admission and the O2 panel answer as usual, a route
// that needs the database answers 503.

const log = { info: () => {}, warn: () => {}, error: () => {} } as unknown as Logger;
const env = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", O2_AGENT_API_KEY: "agent", MOOSE_JOB_KEY: "job", O2_ADMISSION_KEY: "adm", DATABASE_URL: "postgres://u:p@127.0.0.1:1/none" };
const yaml = `database: { urlFromEnv: DATABASE_URL }
o2Gateway: { enabled: true, orgs: { default: o2 } }
mcp: { servers: [{ name: o2, url: "http://o2.example.com/mcp", allowTools: [SearchSQL] }] }
jobsApi: { enabled: true, callers: { job: { keyFromEnv: MOOSE_JOB_KEY } } }
admission: { enabled: true }
`;

describe("without the database", () => {
  const cfg = loadConfig({ ...env, MOOSE_CONFIG: "f" }, () => yaml);
  const database = new Database({ url: cfg.secrets.databaseUrl!, poolSize: cfg.database!.poolSize, queryTimeoutMs: cfg.database!.queryTimeoutMs, log });
  let server: PortServer;
  let url: string;

  beforeAll(async () => {
    await database.start();
    const runs = new RunManager({
      runner: { run: async () => ({ state: "done", answer: "Fine.", steps: 1, toolCalls: 0, usage: { inputTokens: 1, outputTokens: 1 } }) },
      concurrency: 2,
      perUserPerHour: 10,
      maxSteps: 30,
      maxInputTokens: 100_000,
      wallClockSec: { o2: 600, slack: 360, job: 600, triage: 600, event: 600 },
      finalReserveSec: 90,
      abortGraceMs: 200,
    });
    const metrics = new AdmissionMetrics();
    const internal = createInternalApi({
      keys: cfg.secrets.jobKeys!,
      // Stands for any internal route that needs the database once it has read the request.
      jobs: {
        runJob: () =>
          database.transaction(async () => {
            throw new Error("unreachable");
          }),
      },
      log,
      admission: { key: cfg.secrets.admissionKey!, handle: createAdmission({ cfg: cfg.admission, metrics, log }) },
    });
    server = createPortServer({
      routes: {
        "/o2_agent/": createO2Entry({ cfg: cfg.o2Gateway, key: cfg.secrets.o2AgentKey!, runs, log }).route,
        "/internal/": internal.route,
        // As a webhook would: the body first, to verify it, then the database.
        "/webhook/": async (req) => {
          await readBody(req, 1024);
          await database.transaction(async () => {});
        },
      },
      log,
      name: "test",
      metrics: createMetrics({ runs: { stats: () => ({ running: 0, queued: 0 }) }, capacity: 0, database, draining: () => false }),
    });
    await server.listen(0, "127.0.0.1");
    url = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server.stopAccepting();
    await server.close(0);
    await database.close();
  });

  const post = (path: string, headers: Record<string, string>, body: string) =>
    fetch(url + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body, signal: AbortSignal.timeout(3000) });
  const fixture = (path: string) => readFileSync(new URL(`./fixtures/${path}`, import.meta.url), "utf8");

  it("admits alerts", async () => {
    const r = await post("/internal/v1/admissions", { authorization: "Bearer adm" }, fixture("admission/single-admit.request.json"));
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ results: [{ verdict: "admit" }] });
  });

  it("answers the O2 panel", async () => {
    const request = JSON.parse(fixture("o2/request/query-request.json")) as { headers: Record<string, string>; body: unknown };
    const r = await post("/o2_agent/o2/query/stream", { ...request.headers, "x-o2-agent-key": "agent" }, JSON.stringify(request.body));
    expect(r.status).toBe(200);
    const stream = await r.text();
    expect(stream).toContain("Fine.");
    expect(stream).toContain('"type":"complete"');
  });

  it("answers 503 from the internal API too", async () => {
    const r = await post("/internal/v1/runs", { authorization: "Bearer job" }, JSON.stringify({ routine: "report", period: "2026-01-01T00:00:00Z", input: {}, outputSchema: { type: "object" } }));
    expect(r.status).toBe(503);
    expect(r.headers.get("retry-after")).toBe("5");
  });

  it("answers 503 where the database is needed, and shows it on /metrics", async () => {
    const r = await post("/webhook/x", {}, "{}");
    expect(r.status).toBe(503);
    expect(r.headers.get("retry-after")).toBe("5");
    const page = await (await fetch(`${url}/metrics`)).text();
    expect(page).toContain("moose_db_schema_ready 0");
    expect(page).toContain("moose_db_pool_max 10");
  });
});
