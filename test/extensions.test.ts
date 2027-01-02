import { generateKeyPairSync } from "node:crypto";
import { pino } from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { Extension, ExtensionContext } from "../src/app/extension.js";
import { checkExtensions, Extensions, type ExtensionsOptions } from "../src/app/extensions.js";
import { loadAwsSecretsEnv } from "../src/config/aws-secrets.js";
import { loadConfig } from "../src/config/index.js";
import { createPortServer } from "../src/entries/http.js";
import { createMetrics } from "../src/entries/metrics.js";

/** A log and what it wrote. */
function logs() {
  const lines: Record<string, any>[] = [];
  return { lines, log: pino({ level: "info" }, { write: (l: string) => void lines.push(JSON.parse(l)) }) };
}

const ext = (name: string, more: Partial<Extension> = {}): Extension => ({ name, setup: () => ({}), ...more });

async function host(extensions: Extension[], o: Partial<ExtensionsOptions> = {}) {
  return new Extensions(await checkExtensions(extensions, {}), { log: pino({ level: "silent" }), bot, secrets: { slackBotToken: "x", gatewayKeys: {} }, stopTimeoutMs: 50, ...o });
}
const bot = { name: "Moose", pod: "pod-1", pullWaitSec: 20, captureContent: false };

describe("extension names and configuration", () => {
  it("refuses a malformed, duplicate or unknown name", async () => {
    for (const name of ["", "Up", "1a", "a_b", "a/b", "a.b", "a".repeat(33), "../x", undefined as never]) await expect(checkExtensions([ext(name)], {}), String(name)).rejects.toThrow("is not valid");
    await expect(checkExtensions([ext("a"), ext("a")], {})).rejects.toThrow('"a" is registered twice');
    await expect(checkExtensions([ext("a")], { b: {} })).rejects.toThrow("extensions.b: this build has no extension of that name");
    await expect(checkExtensions([], { b: null })).rejects.toThrow("extensions.b");
    await expect(checkExtensions([ext("a".repeat(32))], {})).resolves.toHaveLength(1);
  });

  it("gives an extension its section as its schema returns it, and undefined without one", async () => {
    const configSchema = z.object({ every: z.number().default(5) }).optional();
    expect(await checkExtensions([ext("a", { configSchema })], { a: {} })).toMatchObject([{ config: { every: 5 } }]);
    expect(await checkExtensions([ext("a", { configSchema })], {})).toMatchObject([{ config: undefined }]);
    await expect(checkExtensions([ext("a", { configSchema: z.object({ url: z.string() }) })], {})).rejects.toThrow("extensions.a: invalid_type (expected object)");
    await expect(checkExtensions([ext("a")], { a: {} })).rejects.toThrow("extensions.a: this extension takes no configuration");
    // Not a name inherited from Object.
    expect(await checkExtensions([ext("constructor", { configSchema: z.undefined() })], {})).toMatchObject([{ config: undefined }]);
  });

  it("says what is wrong with a section without its values", async () => {
    const secret = "hunter2-hunter2";
    const refused = async (configSchema: z.ZodType, a: unknown) => {
      const err = (await checkExtensions([ext("a", { configSchema })], { a }).then(
        () => undefined,
        (e: unknown) => e,
      )) as Error;
      expect(err).toBeInstanceOf(Error);
      expect(`${err.stack} ${String(err.cause)}`).not.toContain(secret);
      return err.message;
    };
    expect(await refused(z.object({ n: z.object({ port: z.number() }) }), { n: { port: secret } })).toContain("extensions.a.n.port: invalid_type (expected number)");
    expect(await refused(z.object({ url: z.url() }), { url: secret })).toContain("extensions.a.url: invalid_format (expected url)");
    expect(await refused(z.strictObject({}), { typo: secret })).toContain("extensions.a: unrecognized_keys (typo)");
    // Messages of the schema's own, and one that throws.
    expect(
      await refused(
        z.string().refine(() => false, { error: (i) => `bad: ${String(i.input)}` }),
        secret,
      ),
    ).toContain("extensions.a: custom");
    expect(
      await refused(
        z.string().transform((v) => {
          throw new Error(v);
        }),
        secret,
      ),
    ).toContain("extensions.a: its schema failed");
  });

  it("reads the sections from the config file, none by default", () => {
    const env = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "s", MOOSE_CONFIG: "c" };
    expect(loadConfig(env, () => "").extensions).toEqual({});
    expect(loadConfig(env, () => "extensions: { my-ext: { every: 5 } }").extensions).toEqual({ "my-ext": { every: 5 } });
  });
});

describe("what an extension gets", () => {
  const contextOf = async (names: string[], o: Partial<ExtensionsOptions>) => {
    const got: Record<string, ExtensionContext> = {};
    await (
      await host(
        names.map((name) => ext(name, { setup: (ctx) => ((got[name] = ctx), {}) })),
        o,
      )
    ).setup();
    return got;
  };

  it("reads only its own environment variables", async () => {
    const env = { EXT_MY_EXT_API_TOKEN: "t", EXT_MY_EXT_EMPTY: "", EXT_MY_KEY: "k", EXT_OTHER_KEY: "o", SLACK_BOT_TOKEN: "x" };
    const { "my-ext": mine, my } = await contextOf(["my-ext", "my"], { env });
    expect(mine!.env("API_TOKEN")).toBe("t");
    expect(mine!.env("EMPTY")).toBeUndefined();
    expect(mine!.env("KEY")).toBeUndefined();
    expect(my!.env("KEY")).toBe("k");
    // EXT_MY_EXT_API_TOKEN would also be EXT_API_TOKEN of `my`.
    expect(() => my!.env("EXT_API_TOKEN")).toThrow('belongs to extension "my-ext"');
    for (const suffix of ["", "api_token", "A-B", "../X"]) expect(() => mine!.env(suffix), suffix).toThrow("is not a suffix");
  });

  it("finds its variables from AWS Secrets Manager too", async () => {
    const client = { send: async () => ({ SecretString: JSON.stringify({ EXT_MY_EXT_API_TOKEN: "from-aws" }) }) };
    const env = await loadAwsSecretsEnv({ AWS_SECRETS_MANAGER_SECRET_IDS: "s" }, { client });
    expect((await contextOf(["my-ext"], { env }))["my-ext"]!.env("API_TOKEN")).toBe("from-aws");
    // The first load of the AWS SDK is slow.
  }, 30_000);

  it("has a database only when the bot has one, and nothing of it but transactions", async () => {
    expect(Object.keys((await contextOf(["a"], {})).a!).sort()).toEqual(["bot", "config", "env", "keyInUse", "log"]);
    const db = { url: "postgres://u:password@h/d", transaction: async (fn: (tx: never) => Promise<unknown>) => fn("tx" as never) };
    const { a } = await contextOf(["a"], { db: db as never });
    expect(Object.keys(a!).sort()).toEqual(["audit", "bot", "config", "db", "env", "keyInUse", "log"]);
    expect(Object.keys(a!.db!)).toEqual(["transaction"]);
    expect(await a!.db!.transaction(async (tx) => tx)).toBe("tx");
  });
});

describe("extension routes", () => {
  const servers: ReturnType<typeof createPortServer>[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => s.close(0)));
  });
  const withRoute = (prefix: string) => ext("a", { setup: () => ({ routes: { [prefix]: async () => {} } }) });

  it("allows plain paths below its own prefix only", async () => {
    for (const p of ["/ext/a/", "/ext/a/hook", "/ext/a/v1/items/", "/ext/a/x.json"]) {
      const h = await host([withRoute(p)]);
      await h.setup();
      expect(Object.keys(h.routes)).toEqual([p]);
    }
    for (const p of [
      "/",
      "/ext/",
      "/ext/a",
      "/ext/b/",
      "/ext/ab/",
      "/internal/",
      "/api/v1/",
      "/metrics",
      "/healthz",
      "ext/a/",
      "/ext/a/../b",
      "/ext/a/./x",
      "/ext/a//x",
      "/ext/a/%2e%2e/x",
      "/ext/a/x?y",
      "/EXT/a/x",
    ]) {
      await expect((await host([withRoute(p)])).setup(), p).rejects.toMatchObject({ cause: { message: expect.stringContaining("is refused") } });
    }
    const from = performance.now();
    await expect((await host([withRoute(`/ext/a/${"a".repeat(50_000)}!`)])).setup()).rejects.toThrow();
    expect(performance.now() - from).toBeLessThan(500);
  });

  it("answers 500 when a handler throws before it returns a promise", async () => {
    const h = await host([
      ext("a", {
        setup: () => ({
          routes: {
            "/ext/a/": () => {
              throw new Error("bug");
            },
          },
        }),
      }),
    ]);
    await h.setup();
    const server = createPortServer({ routes: h.routes, log: { error: () => {} }, name: "t" });
    servers.push(server);
    await server.listen(0, "127.0.0.1");
    const { port } = server.server.address() as { port: number };
    expect((await fetch(`http://127.0.0.1:${port}/ext/a/x`)).status).toBe(500);
  });
});

describe("extension metrics", () => {
  it("are added to the page, without those that fail", async () => {
    const { log, lines } = logs();
    let broken = true;
    const h = await host(
      [
        ext("a", {
          setup: () => ({
            metrics: () => {
              if (broken) throw new Error("no");
              return ["a_up 1"];
            },
          }),
        }),
        ext("b", { setup: () => ({ metrics: () => ["b_up 1"] }) }),
        ext("c", { setup: () => ({ metrics: (async () => ["c_up 1"]) as never }) }),
        ext("d"),
        ext("e", {
          setup: () => ({
            metrics: (async () => {
              throw new Error("no");
            }) as never,
          }),
        }),
        ext("f", { setup: () => ({ metrics: (() => [Promise.reject(new Error("no"))]) as never }) }),
      ],
      { log },
    );
    await h.setup();
    const page = createMetrics({ draining: () => false, extensions: h });
    expect(page()).toMatch(/moose_draining 0[^]*\nb_up 1\n$/);
    page();
    expect(lines.filter((l) => l.msg === "extension metrics failed").map((l) => l.extension)).toEqual(["a", "c", "e", "f"]);
    broken = false;
    expect(page()).toContain("\na_up 1\nb_up 1\n");
  });
});

describe("extension start and stop", () => {
  const recorder = () => {
    const seen: string[] = [];
    const make = (name: string, more: { setup?: () => void; start?: () => unknown; stop?: () => unknown } = {}) =>
      ext(name, {
        setup: () => {
          seen.push(`setup ${name}`);
          more.setup?.();
          return { start: async () => (seen.push(`start ${name}`), void (await more.start?.())), stop: async () => (seen.push(`stop ${name}`), void (await more.stop?.())) };
        },
      });
    return { seen, make };
  };
  const fail = () => {
    throw new Error("no");
  };

  it("starts in order and stops in reverse, past one that fails and one that hangs", async () => {
    const { seen, make } = recorder();
    const { log, lines } = logs();
    const h = await host([make("a"), make("b", { stop: fail }), make("c", { stop: () => new Promise(() => {}) }), make("d")], { log });
    await h.setup();
    await h.start();
    expect(await h.stop()).toBe(false);
    expect(seen).toEqual(["setup a", "setup b", "setup c", "setup d", "start a", "start b", "start c", "start d", "stop d", "stop c", "stop b", "stop a"]);
    expect(lines.map((l) => [l.extension, l.msg])).toEqual([
      [undefined, "extensions started"],
      ["c", "extension did not stop in time"],
      ["b", "extension failed to stop"],
    ]);
  });

  it("stops all within twice one's limit, however many hang", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const { seen, make } = recorder();
      const hang = () => new Promise(() => {});
      const h = await host([make("a", { stop: () => new Promise((r) => setTimeout(r, 40)) }), make("b", { stop: hang }), make("c", { stop: hang }), make("d", { stop: hang })], { stopTimeoutMs: 100 });
      await h.setup();
      let ok: boolean | undefined;
      void h.stop().then((r) => (ok = r));
      await vi.advanceTimersByTimeAsync(200);
      expect(ok).toBe(false);
      expect(seen.slice(4)).toEqual(["stop d", "stop c", "stop b", "stop a"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says which extension failed in setup, and stops only those set up", async () => {
    const { seen, make } = recorder();
    const h = await host([make("a"), make("b", { setup: fail }), make("c")]);
    await expect(h.setup()).rejects.toMatchObject({ message: 'extension "b" failed in setup', cause: { message: "no" } });
    expect(await h.stop()).toBe(true);
    expect(seen).toEqual(["setup a", "setup b", "stop a"]);
  });

  it("also stops one whose routes are refused", async () => {
    let stopped = false;
    const h = await host([ext("a", { setup: () => ({ routes: { "/internal/": async () => {} }, stop: () => void (stopped = true) }) })]);
    await expect(h.setup()).rejects.toThrow();
    await h.stop();
    expect(stopped).toBe(true);
  });

  it("stops the ones not started too when a start fails", async () => {
    const { seen, make } = recorder();
    const h = await host([make("a"), make("b", { start: fail }), make("c")]);
    await h.setup();
    await expect(h.start()).rejects.toThrow('extension "b" failed in start');
    await h.stop();
    expect(seen.slice(3)).toEqual(["start a", "start b", "stop c", "stop b", "stop a"]);
  });

  it("stopped while one is set up: its failure is not the setup's, and those before it are stopped", async () => {
    let reject!: (err: Error) => void;
    const { seen, make } = recorder();
    const { log, lines } = logs();
    const h = await host([make("a"), ext("b", { setup: () => new Promise((_, r) => (reject = r)) }), make("c")], { log, stopTimeoutMs: 1000 });
    const setUp = h.setup();
    await new Promise((r) => setTimeout(r, 20));
    const stopped = h.stop();
    reject(new Error("late"));
    await setUp;
    expect(await stopped).toBe(true);
    expect(seen).toEqual(["setup a", "stop a"]);
    expect(lines.map((l) => [l.extension, l.msg])).toEqual([["b", "extension failed in setup while the bot stops"]]);
  });

  it("stopped while one starts: waits for that one, starts no other, and its failure is not the start's", async () => {
    for (const end of ["resolve", "reject"] as const) {
      const { seen, make } = recorder();
      let settle!: () => void;
      const h = await host([make("a", { start: () => new Promise<void>((res, rej) => (settle = () => (end === "resolve" ? res() : rej(new Error("late"))))) }), make("b")], { stopTimeoutMs: 1000 });
      await h.setup();
      const started = h.start();
      const stopped = h.stop();
      await new Promise((r) => setTimeout(r, 20));
      expect(seen).not.toContain("stop a");
      settle();
      await started;
      expect(await stopped).toBe(true);
      expect(seen).toEqual(["setup a", "setup b", "start a", "stop b", "stop a"]);
    }
  });
});

describe("what an extension plugs in besides the API port", () => {
  const route = async () => {};
  const consult = { forRun: async () => undefined };

  it("takes routes on the relay port that are a word and a version, and none of the bot's or another's", async () => {
    const on = async (...prefixes: string[]) => {
      const h = await host(prefixes.map((p, i) => ext(`e${i}`, { setup: () => ({ relayRoutes: { [p]: route } }) })));
      await h.setup();
      return Object.keys(h.relayRoutes);
    };
    expect(await on("/demo/v1/", "/demo/v2/", "/runner-pool/v1/")).toEqual(["/demo/v1/", "/demo/v2/", "/runner-pool/v1/"]);
    for (const bad of [
      "/runners/v1/",
      "/runners/v9/",
      "/clusters/v1/",
      "/executors/v1/",
      "/connectors/v2/",
      "/ext/v1/",
      "/demo/",
      "/demo/v1",
      "/demo/v1/x/",
      "demo/v1/",
      "/",
      "/healthz",
      "/Demo/v1/",
      "/../v1/",
    ]) {
      await expect(on(bad), bad).rejects.toMatchObject({ cause: { message: expect.stringContaining("is refused") } });
    }
    await expect(on("/demo/v1/", "/demo/v1/")).rejects.toMatchObject({ cause: { message: expect.stringContaining("is there already") } });
  });

  it("collects agent sources and wakes, and refuses wakes that could not be kept", async () => {
    const peerRoute = { name: "net", displayName: "Net", description: "d", allowedChannels: [], allowedDmUsers: [], note: "n" };
    const waking = ext("a", { setup: () => ({ peers: { consult, routes: [peerRoute] }, onWake: async (w) => `woken ${w.key}` }) });
    await expect((await host([waking])).setup()).rejects.toMatchObject({ cause: { message: expect.stringContaining("needs database") } });
    const h = await host([waking], { db: { transaction: async () => Promise.reject(new Error("unused")) } });
    await h.setup();
    expect([h.consults, h.peerRoutes]).toEqual([[consult], [peerRoute]]);
    expect(h.wakes.map((w) => w.name)).toEqual(["a"]);
    expect(await h.wakes[0]!.onWake({ key: "k", thread: { channel: "C1", threadTs: "1" }, data: null, signal: new AbortController().signal })).toBe("woken k");
  });

  it("does not let an extension take the name of a built-in part", async () => {
    await expect(checkExtensions([ext("a2a")], {})).rejects.toThrow("taken by a part of the bot");
  });

  it("tells an extension which keys name another caller already", async () => {
    const pem = () => generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const [signing, own] = [pem(), pem()];
    const got: Record<string, ExtensionContext> = {};
    const h = await host(
      ["a", "b"].map((name) => ext(name, { setup: (ctx) => ((got[name] = ctx), {}) })),
      {
        secrets: {
          slackBotToken: "x",
          gatewayKeys: {},
          o2AgentKey: "o2",
          jobKeys: { job: "job" },
          clusterKeys: { c: ["c1", "c2"] },
          executorKeys: { c: ["executor"] },
          connectorKeys: { n: ["connector"] },
          investigateKeys: { workspace: ["workspace"] },
          runners: { r: { keys: ["r1"] } } as never,
          requesterSigning: { key: signing },
          gitlab: { webhookSecret: "hook" },
          a2aTokens: { net: "theirs" },
          writeControlKeys: ["sre"],
          sessionLogKey: "log",
        },
      },
    );
    await h.setup();
    for (const key of ["o2", "job", "c2", "executor", "connector", "workspace", "r1", "hook", "theirs", "sre", "log", signing, signing.replace(/\n/g, "\r\n")])
      expect(got.a!.keyInUse(key), key.slice(0, 5)).toBe(true);
    for (const key of ["free", own]) {
      expect(got.a!.keyInUse(key)).toBe(false);
      // Asked again after a restart of the extension's own.
      expect(got.a!.keyInUse(key)).toBe(false);
      expect(got.b!.keyInUse(key)).toBe(true);
    }
  });
});
