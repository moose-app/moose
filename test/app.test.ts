import { WebClient } from "@slack/web-api";
import { spawn } from "node:child_process";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { pino } from "pino";
import { z } from "zod";
import { createApp, type App, type Extension, type ExtensionContext } from "../src/app/index.js";
import { loadConfig } from "../src/config/index.js";
import { DatabaseUnavailable } from "../src/db/tx.js";
import { header, keyMatches, sendJson } from "../src/entries/http.js";
import { HandoverCommands } from "../src/handover/commands.js";
import { startServer, type Shutdown } from "../src/server.js";

// The bot in this process, with an example extension (docs/design/026-extensions.md). No database, no model and no Slack.

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });

/** Greets callers that have its key. */
function greeter(seen: string[], more: { name?: string; start?: () => void; setup?: () => void } = {}): Extension<{ greeting: string }> {
  const name = more.name ?? "greeter";
  return {
    name,
    configSchema: z.strictObject({ greeting: z.string().min(1) }),
    setup({ config, env, log }) {
      seen.push(`setup ${name}`);
      more.setup?.();
      const key = env("API_KEY");
      if (!key) throw new Error("EXT_GREETER_API_KEY is not set");
      let greeted = 0;
      return {
        routes: {
          [`/ext/${name}/hello`]: async (req, res) => {
            if (!keyMatches(header(req, "x-key"), key)) return sendJson(res, { detail: "unauthorized" }, 401);
            greeted++;
            log.info("greeted");
            sendJson(res, { text: config.greeting });
          },
        },
        metrics: () => [`${name}_greeted_total ${greeted}`],
        start: () => {
          seen.push(`start ${name}`);
          more.start?.();
        },
        stop: () => void seen.push(`stop ${name}`),
      };
    },
  };
}

describe("createApp", () => {
  const apiCall = WebClient.prototype.apiCall;
  const signals = () => ["SIGTERM", "SIGINT"].map((s) => process.listenerCount(s));
  let slackPort: number;
  let apiPort: number;
  beforeAll(async () => {
    WebClient.prototype.apiCall = async () => ({ ok: true, user_id: "UBOT", bot_id: "BBOT" });
    process.env.EXT_GREETER_API_KEY = process.env.EXT_SECOND_API_KEY = "key";
    [slackPort, apiPort] = [await freePort(), await freePort()];
  });
  afterAll(() => {
    WebClient.prototype.apiCall = apiCall;
    delete process.env.EXT_GREETER_API_KEY;
    delete process.env.EXT_SECOND_API_KEY;
  });

  const config = (yaml = "", o2 = false, env: Record<string, string> = {}) =>
    loadConfig(
      { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "s", O2_AGENT_API_KEY: "o", DATABASE_URL: "postgres://u:p@127.0.0.1:1/none", MOOSE_CONFIG: "c", ...env },
      () => `
slack: { port: ${slackPort} }
o2Gateway: { port: ${apiPort}, enabled: ${o2} }
logLevel: silent
${yaml}`,
    );
  const greeting = "extensions: { greeter: { greeting: hi } }";
  const database = "database: { urlFromEnv: DATABASE_URL, queryTimeoutMs: 300 }";
  /** What agent runs need to start; nothing calls it. */
  const llm = { LLM_BASE_URL: "http://127.0.0.1:1/v1", LLM_API_KEY: "k", LLM_MODEL: "m" };
  const get = (path: string, headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${apiPort}${path}`, { headers: { connection: "close", ...headers } });
  const listening = async (port: number) =>
    fetch(`http://127.0.0.1:${port}/healthz`, { headers: { connection: "close" } }).then(
      (r) => r.ok,
      () => false,
    );
  /** What keeps this process alive, without the sockets of the requests above. */
  const handles = () =>
    process
      .getActiveResourcesInfo()
      .filter((r) => r === "TCPServerWrap" || r === "Timeout")
      .sort();
  /** Waits for closed servers to be gone and at most `timers` timers left; what stays longer, if so. */
  const leaked = async (timers = Infinity) => {
    const busy = () => handles().includes("TCPServerWrap") || handles().length > timers;
    for (let i = 0; i < 100 && busy(); i++) await new Promise((r) => setTimeout(r, 20));
    return busy() ? handles() : [];
  };
  const timers = async () => {
    await leaked();
    return handles().length;
  };

  it("runs two apps in sequence with an extension's route, config, variable and metrics, leaving nothing open", async () => {
    const before = await timers();
    const listeners = signals();
    for (let run = 0; run < 2; run++) {
      const seen: string[] = [];
      const app = await createApp({ config: config(greeting), extensions: [greeter(seen)] });
      expect(seen).toEqual(["setup greeter", "start greeter"]);
      expect(signals()).toEqual(listeners);
      expect(await listening(slackPort)).toBe(true);
      expect((await get("/ext/greeter/hello")).status).toBe(401);
      expect(await (await get("/ext/greeter/hello", { "x-key": "key" })).json()).toEqual({ text: "hi" });
      expect((await get("/ext/other/hello")).status).toBe(404);
      expect(await (await get("/metrics")).text()).toMatch(/moose_draining 0[^]*\ngreeter_greeted_total 1\n/);
      const stopping = app.stop();
      await Promise.all([stopping, app.stop()]);
      expect(seen).toEqual(["setup greeter", "start greeter", "stop greeter"]);
      expect([await listening(slackPort), await listening(apiPort)]).toEqual([false, false]);
      expect(await leaked(before)).toEqual([]);
    }
  }, 30_000);

  it("does not start with an agent that follows one that neither the configuration nor an extension has", async () => {
    const follows = `${database}\ninbox: { triage: true }\nskillPacks: { packs: [p] }\nagents: { a: { description: d, packs: [p], on: [{ event: run.completed, where: { agent: nobody } }] } }\n${greeting}`;
    await expect(createApp({ config: config(follows, false, llm), extensions: [greeter([])] })).rejects.toThrow(
      'invalid agents: agents.a.on.0.where.agent: no agent "nobody" that answers in channels',
    );
  }, 30_000);

  it("opens no API port without extensions", async () => {
    const app = await createApp({ config: config() });
    expect([await listening(slackPort), await listening(apiPort)]).toEqual([true, false]);
    await app.stop();
  }, 30_000);

  it("listens on nothing while an extension starts, and nothing when that fails", async () => {
    let fail!: (err: Error) => void;
    const slow: Extension = { name: "slow", setup: () => ({ start: () => new Promise<void>((_, reject) => (fail = reject)) }) };
    const creating = expect(createApp({ config: config("", true, llm), extensions: [slow] })).rejects.toThrow('extension "slow" failed in start');
    await new Promise((r) => setTimeout(r, 300));
    expect([await listening(slackPort), await listening(apiPort)]).toEqual([false, false]);
    fail(new Error("no"));
    await creating;
  }, 30_000);

  it("opens nothing more after a signal that came while an extension started", async () => {
    let done!: () => void;
    let shutdown!: Shutdown;
    const slow: Extension = { name: "slow", setup: () => ({ start: () => new Promise<void>((r) => (done = r)) }) };
    const starting = startServer({ cfg: config("", true, llm), log: pino({ level: "silent" }), extensions: [slow], onStoppable: (s) => (shutdown = s), onStopped: () => {} });
    while (!done) await new Promise((r) => setTimeout(r, 10));
    const stopped = shutdown("SIGTERM");
    done();
    await Promise.all([starting, stopped]);
    expect([await listening(slackPort), await listening(apiPort)]).toEqual([false, false]);
  }, 30_000);

  // The connectors' queue has a Redis connection of its own. MOOSE_TEST_REDIS_URL: see test/shared-state.test.ts.
  it.skipIf(!process.env.MOOSE_TEST_REDIS_URL)(
    "closes a connector's queue and the GitLab and GitHub ports",
    async () => {
      const ports = [await freePort(), await freePort(), await freePort()] as const;
      const [relay, gitlab, github] = ports;
      const yaml = `database: { urlFromEnv: DATABASE_URL, queryTimeoutMs: 300 }
redis: { urlFromEnv: REDIS_URL }
peerRelay: { port: ${relay} }
connectors: { site1: { keyFromEnv: CONNECTOR_KEY } }
gitlab: { baseUrl: "https://gitlab.example.com", projects: [group/app], via: site1, port: ${gitlab} }
github: { appId: 1, installationId: 2, repos: [owner/repo], apiUrl: "https://github.invalid/api/v3", webUrl: "https://github.invalid", port: ${github} }`;
      const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
      const env = {
        REDIS_URL: process.env.MOOSE_TEST_REDIS_URL!,
        CONNECTOR_KEY: "k".repeat(40),
        GITLAB_WEBHOOK_SECRET: "w".repeat(40),
        GITHUB_WEBHOOK_SECRET: "w".repeat(40),
        GITHUB_APP_PRIVATE_KEY: key,
      };
      const sockets = () => process.getActiveResourcesInfo().filter((r) => r === "TCPSocketWrap").length;
      const before = sockets();
      const app = await createApp({ config: config(yaml, false, env) });
      expect(await Promise.all(ports.map(listening))).toEqual([true, true, true]);
      await app.stop();
      expect(await Promise.all(ports.map(listening))).toEqual([false, false, false]);
      for (let i = 0; i < 100 && sockets() > before; i++) await new Promise((r) => setTimeout(r, 20));
      expect(sockets()).toBeLessThanOrEqual(before);
    },
    30_000,
  );

  it("resolves stop() only once the background pass under way has ended", async () => {
    let end!: () => void;
    const running = new Promise<void>((r) => (end = r));
    const reminders = vi.spyOn(HandoverCommands.prototype, "startReminders").mockReturnValue({ stop: () => running });
    try {
      const app = await createApp({ config: config(`${database}\nhandover: { enabled: true }`) });
      let stopped = false;
      const stopping = app.stop().then(() => (stopped = true));
      await new Promise((r) => setTimeout(r, 500));
      expect(stopped).toBe(false);
      end();
      await stopping;
    } finally {
      reminders.mockRestore();
    }
  }, 30_000);

  // With agent runs the port is the agent API's, with routes and metrics of its own.
  it("serves an extension's route and metrics beside agent runs, and hands it the database", async () => {
    let context: ExtensionContext | undefined;
    const seen: string[] = [];
    const greeting = greeter(seen);
    const extension: Extension = { ...greeting, setup: (ctx) => ((context = ctx), greeting.setup(ctx as never)) };
    const app = await createApp({ config: config(`${database}\nextensions: { greeter: { greeting: hi } }`, true, llm), extensions: [extension] });
    try {
      expect(await (await get("/ext/greeter/hello", { "x-key": "key" })).json()).toEqual({ text: "hi" });
      expect(await (await get("/metrics")).text()).toMatch(/moose_runs\{pool="agent"[^]*\ngreeter_greeted_total 1\n/);
      expect(context!.audit).toBeDefined();
      await expect(context!.db!.transaction(async () => {})).rejects.toBeInstanceOf(DatabaseUnavailable);
    } finally {
      await app.stop();
    }
  }, 30_000);

  it("asks o2Gateway.chain whether it sees a pasted image, and sends the image to its model", async () => {
    const bodies: string[] = [];
    const gateway = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => (bodies.push(body), res.writeHead(400).end()));
    }).listen(0);
    const yaml = `agent: { images: { enabled: true } }
llm:
  baseUrl: http://127.0.0.1:${(gateway.address() as AddressInfo).port}/v1
  models: { text: { id: text-model }, seer: { id: seer-model, vision: true } }
  chains:
    agent: [{ model: text }]
    job: [{ model: text }]
    gate: [{ model: text }]
    summary: [{ model: text }]
    premium: [{ model: seer }]`;
    const app = await createApp({
      config: loadConfig(
        { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "s", O2_AGENT_API_KEY: "o", LLM_API_KEY: "k", MOOSE_CONFIG: "c" },
        () => `
slack: { port: ${slackPort} }
o2Gateway: { port: ${apiPort}, enabled: true, chain: premium }
logLevel: silent
${yaml}`,
      ),
    });
    try {
      const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]).toString("base64");
      const res = await fetch(`http://127.0.0.1:${apiPort}/o2_agent/o2/query/stream`, {
        method: "POST",
        headers: {
          connection: "close",
          "content-type": "application/json",
          "x-o2-agent-key": "o",
          "x-o2-assistant-session-id": "0b9a4c1e-2f7d-4a11-9c55-6d2e8f3a1b20",
          "x-o2-user-id": "u@example.com",
        },
        body: JSON.stringify({ query: "what is this?", images: [{ data: png, filename: "a.png" }] }),
      });
      await res.text();
      expect(bodies[0]).toContain("seer-model");
      expect(bodies[0]).toContain(`data:image/png;base64,${png}`);
    } finally {
      await app.stop();
      gateway.close();
    }
  }, 30_000);

  /** A gateway that refuses every call, and what it was sent. */
  function gatewayFor(seen: string[]) {
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => (seen.push(body), res.writeHead(400).end()));
    }).listen(0);
    return { server, env: { ...llm, LLM_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` } };
  }

  it("serves an extension's relay route until it has stopped, and offers its agent to runs and the router", async () => {
    const relayPort = await freePort();
    const order: string[] = [];
    const seen: string[] = [];
    const gateway = gatewayFor(seen);
    const reach: Extension = {
      name: "reach",
      setup: ({ bot }) => ({
        relayRoutes: { "/reach/v1/": async (_req, res) => sendJson(res, { bot: bot.name, wait: bot.pullWaitSec }) },
        peers: {
          consult: {
            forRun: async ({ place }) => ({
              notes: [`note for ${place.source} ${place.user}`],
              peers: ["storage"],
              images: () => [],
              tools: () => [
                { name: "ask_storage", label: "Ask", description: "Asks storage", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [], details: undefined }) },
              ],
            }),
          },
          routes: [{ name: "storage", displayName: "Storage agent", description: "storage questions", allowedChannels: [], allowedDmUsers: [], note: "ask it" }],
        },
        stop: async () => {
          // The bot is stopping, and results of work under way still arrive.
          order.push(`relay ${(await fetch(`http://127.0.0.1:${relayPort}/reach/v1/x`, { headers: { connection: "close" } })).status}`);
        },
      }),
    };
    const app = await createApp({
      config: config(
        `peerRelay: { port: ${relayPort} }\na2a: { agents: { ledger: { displayName: Ledger agent, description: ledger questions, url: "https://ledger.example.com/a2a" } } }`,
        true,
        gateway.env,
      ),
      extensions: [reach],
    });
    try {
      expect(await (await fetch(`http://127.0.0.1:${relayPort}/reach/v1/x`, { headers: { connection: "close" } })).json()).toEqual({ bot: "moose", wait: 20 });
      // Not on the in-cluster port, nor the other way round.
      expect((await get("/reach/v1/x")).status).toBe(404);
      const res = await fetch(`http://127.0.0.1:${apiPort}/o2_agent/o2/query/stream`, {
        method: "POST",
        headers: {
          connection: "close",
          "content-type": "application/json",
          "x-o2-agent-key": "o",
          "x-o2-assistant-session-id": "0b9a4c1e-2f7d-4a11-9c55-6d2e8f3a1b20",
          "x-o2-user-email": "u@example.com",
        },
        body: JSON.stringify({ query: "why?" }),
      });
      await res.text();
      expect(seen[0]).toContain("ask_storage");
      // Beside the bot's own way to reach agents.
      expect(seen[0]).toContain("ledger questions");
      expect(seen[0]).toContain("note for o2 u@example.com");
    } finally {
      await app.stop();
      gateway.server.close();
    }
    expect(order).toEqual(["relay 200"]);
    expect(await listening(relayPort)).toBe(false);
  }, 30_000);

  it("offers another team's agent that is a route, alone, to the router", async () => {
    const seen: string[] = [];
    const gateway = gatewayFor(seen);
    const app = await createApp({
      config: config('a2a: { agents: { net: { displayName: Networking agent, description: reachability, url: "https://net.example.com/a2a", mode: [delegate] } } }', false, gateway.env),
    });
    try {
      // The only agent route there is starts agent runs, and with them their port.
      expect(await (await get("/metrics")).text()).toContain('moose_a2a_tasks_total{agent="net",outcome="completed"} 0');
      const event = JSON.stringify({ type: "event_callback", team_id: "T1", event_id: "Ev1", event: { type: "app_mention", user: "U1", channel: "C1", ts: "1.1", text: "<@UBOT> can A reach B?" } });
      const at = String(Math.floor(Date.now() / 1000));
      const signature = `v0=${createHmac("sha256", "s").update(`v0:${at}:${event}`).digest("hex")}`;
      await fetch(`http://127.0.0.1:${slackPort}/slack/events`, {
        method: "POST",
        body: event,
        headers: { connection: "close", "content-type": "application/json", "x-slack-request-timestamp": at, "x-slack-signature": signature },
      });
      await vi.waitFor(() => expect(seen.join()).toContain("- net: Networking agent: reachability"));
    } finally {
      await app.stop();
      gateway.server.close();
    }
  }, 30_000);

  it("stops with a database that cannot be reached", async () => {
    const before = await timers();
    const app = await createApp({ config: config(database) });
    await app.stop();
    expect(await leaked(before)).toEqual([]);
  }, 30_000);

  describe("closes what it opened when it cannot start", () => {
    const refused = async (extensions: Extension[], yaml: string, message: string, o2 = false) => {
      const before = await timers();
      let app: App | undefined;
      await expect(createApp({ config: config(yaml, o2), extensions }).then((a) => (app = a))).rejects.toThrow(message);
      await app?.stop();
      expect([await listening(slackPort), await listening(apiPort)]).toEqual([false, false]);
      expect(await leaked(before)).toEqual([]);
    };
    const two = "extensions: { greeter: { greeting: hi }, second: { greeting: hi } }";
    const fail = () => {
      throw new Error("no");
    };

    it("for configuration that is refused, before any setup", async () => {
      const seen: string[] = [];
      await refused([greeter(seen)], "extensions: { greeter: { greeting: 5 } }", "extensions.greeter.greeting: invalid_type (expected string)");
      await refused([], greeting, "extensions.greeter: this build has no extension of that name");
      expect(seen).toEqual([]);
    }, 30_000);

    it("for a setup that fails", async () => {
      const seen: string[] = [];
      await refused([greeter(seen), greeter(seen, { name: "second", setup: fail })], two, 'extension "second" failed in setup');
      expect(seen).toEqual(["setup greeter", "setup second", "stop greeter"]);
    }, 30_000);

    it("for a relay route on a port, or an agent of a name, that is taken", async () => {
      const relay: Extension = { name: "reach", setup: () => ({ relayRoutes: { "/reach/v1/": async () => {} } }) };
      await refused([relay], `peerRelay: { port: ${apiPort} }`, "must differ from o2Gateway.port");
      const route = (name: string): Extension => ({
        name: "reach",
        setup: () => ({ peers: { consult: { forRun: async () => undefined }, routes: [{ name, displayName: "X", description: "d", allowedChannels: [], allowedDmUsers: [], note: "n" }] } }),
      });
      await refused([route("triage")], "", 'the agent "triage" has another route\'s name');
      const agents = "inbox: { triage: true }\nskillPacks: { packs: [p] }\nagents: { noter: { description: d, on: [{ event: alert.posted }], packs: [p] } }";
      await refused([], `${database}\n${agents}`, "agents needs an LLM");
      await refused([route("noter")], `${database}\nllm: { baseUrl: "${llm.LLM_BASE_URL}", model: m }\n${agents}`, 'the agent "noter" has another route\'s name');
    }, 30_000);

    it("for a start that fails", async () => {
      const seen: string[] = [];
      await refused([greeter(seen, { start: fail }), greeter(seen, { name: "second" })], two, 'extension "greeter" failed in start');
      expect(seen).toEqual(["setup greeter", "setup second", "start greeter", "stop second", "stop greeter"]);
    }, 30_000);

    it("for a part of the bot that fails, early and late", async () => {
      // Before the shutdown exists: a key of the write controls is missing.
      await refused(
        [],
        "database: { urlFromEnv: DATABASE_URL, queryTimeoutMs: 300 }\nwriteControls: { sre: [UAAA, UBBB], notifyChannel: C1, apiKeys: { UAAA: { keyFromEnv: NO_SUCH_KEY } } }",
        "NO_SUCH_KEY",
        true,
      );
      const seen: string[] = [];
      const taken: Server = createServer().listen(slackPort);
      await new Promise((r) => taken.once("listening", r));
      try {
        await expect(createApp({ config: config(greeting), extensions: [greeter(seen)] })).rejects.toThrow("EADDRINUSE");
        expect(await listening(apiPort)).toBe(false);
        expect(seen).toEqual(["setup greeter", "start greeter", "stop greeter"]);
      } finally {
        await new Promise((r) => taken.close(r));
      }
    }, 30_000);
  });
});

describe("runApp", () => {
  /** Runs `script` until it has started, then sends it SIGTERM; its output and exit code. */
  async function run(script: string, env: Record<string, string> = {}, yaml = "") {
    const config = join(mkdtempSync(join(tmpdir(), "app-")), "config.yaml");
    writeFileSync(config, `slack: { port: ${await freePort()} }\n${yaml}`);
    const bot = spawn(process.execPath, ["--import", "tsx", "--import", "./test/fixtures/slack-stub.mjs", script], {
      env: { PATH: process.env.PATH, MOOSE_CONFIG: config, SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "s", ...env },
    });
    let out = "";
    const read = (d: Buffer) => {
      out += d;
      if (out.includes("moose started") && !bot.killed) bot.kill("SIGTERM");
    };
    bot.stdout.on("data", read);
    bot.stderr.on("data", read);
    const code = await new Promise((r) => bot.once("close", r));
    const at = (...what: string[]) => what.map((w) => out.indexOf(w));
    return { out, code, at };
  }
  const inOrder = (at: number[]) => at.every((n, i) => n >= 0 && (i === 0 || n > at[i - 1]!));

  it("is the default command: SIGTERM stops it with exit code 0", async () => {
    const r = await run("src/index.ts");
    expect(r.code, r.out).toBe(0);
    expect(inOrder(r.at("moose started", '"sig":"SIGTERM"')), r.out).toBe(true);
    // No line about extensions where there are none.
    expect(r.out).not.toMatch(/extension/i);
  }, 60_000);

  it("starts its extensions and stops them on SIGTERM", async () => {
    const r = await run("test/fixtures/extension-app.ts");
    expect(r.code, r.out).toBe(0);
    expect(inOrder(r.at("EXT setup", "EXT start", "moose started", "EXT stop")), r.out).toBe(true);
    // Not ordered against "EXT stop": a process that exits can write its last log lines out of order.
    expect(r.out).toContain('"sig":"SIGTERM"');
    expect((await run("test/fixtures/extension-app.ts", { FAIL: "stop" })).code).toBe(1);
  }, 60_000);

  it("ends with exit code 1 and the reason when it cannot start", async () => {
    for (const step of ["setup", "start"]) {
      const r = await run("test/fixtures/extension-app.ts", { FAIL: step });
      expect(r.code, r.out).toBe(1);
      expect(r.out).toContain(`extension "example" failed in ${step}`);
      expect(r.out).toContain(`no ${step}`);
      expect(r.out).not.toContain("moose started");
      expect(r.out.includes("EXT stop")).toBe(step === "start");
    }
    // The published bot has no extensions.
    const r = await run("src/index.ts", {}, "extensions: { example: { token: hunter2 } }");
    expect(r.code).toBe(1);
    expect(r.out).toContain("extensions.example: this build has no extension of that name");
    expect(r.out).not.toContain("hunter2");
  }, 60_000);
});
