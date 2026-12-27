import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server } from "node:http";
import { connect, createServer as createTcpServer, type AddressInfo, type Server as TcpServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { codingHost, hostSchema } from "../runner/coding-host.js";
import { PiAdapter } from "../runner/index.js";
import { OtherUser, reapUser, serveAgent } from "../runner/isolation.js";
import { blocked, bridge, egressProxy, modelProxy } from "../runner/proxies.js";
import { Bench, harnessContract } from "./harness-contract.js";

vi.setConfig({ testTimeout: 30_000 });

const quiet = { info: () => {}, warn: () => {}, error: () => {} };

/** The agent side as a server in this process: the protocol, without a second user or anything to reap. */
const agents = new Map<string, TcpServer>();
function agentSocket(root: string): string {
  const path = join(root, "agent.sock");
  if (!agents.has(path)) agents.set(path, createTcpServer((s) => void serveAgent(s, { reap: async () => [] })).listen(path));
  return path;
}
afterAll(() => agents.forEach((s) => s.close()));

// Everything the harness contract asks, with the harness and the checks behind the agent socket.
harnessContract("pi over the agent socket", {
  dialect: "pi",
  adapter: (c) => new PiAdapter(c),
  repoCode: [".pi/extensions/a.mjs", ".agents/extensions/b.mjs"],
  executor: (root) => new OtherUser({ socket: agentSocket(root), root }),
});

const listen = async (s: Server | TcpServer) => {
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return (s.address() as AddressInfo).port;
};

describe("a lost agent side", () => {
  it("is a failure, and is reaped before anything is read", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "lost-")));
    const seen: string[] = [];
    const server = createTcpServer((s) =>
      s.once("data", (d) => {
        const { op } = JSON.parse(String(d)) as { op: string };
        seen.push(op);
        if (op === "reap") s.end(`${JSON.stringify({ exit: { survivors: [] } })}\n`);
        else s.destroy();
      }),
    ).listen(join(root, "a.sock"));
    const other = new OtherUser({ socket: join(root, "a.sock"), root });
    const exit = await other.start({ argv: ["true"], cwd: root, env: {}, timeoutMs: 5000, killGraceMs: 100, tailChars: 100 }).done;
    expect(exit).toMatchObject({ code: null, signal: "connection lost", survivors: [] });
    expect(seen).toEqual(["run", "reap"]);
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
});

describe("what the agent's side leaves", () => {
  it("is opened to the group, also a file it locked, and stays as executable as it was", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "open-")));
    mkdirSync(join(root, "d"));
    writeFileSync(join(root, "d", "locked"), "x", { mode: 0o000 });
    writeFileSync(join(root, "d", "tool"), "x", { mode: 0o500 });
    chmodSync(join(root, "d"), 0o1500);
    await new OtherUser({ socket: agentSocket(root), root }).reap();
    const mode = (p: string) => statSync(join(root, p)).mode & 0o7777;
    expect([mode("d"), mode("d/locked"), mode("d/tool")]).toEqual([0o2770, 0o660, 0o770]);
    rmSync(root, { recursive: true, force: true });
  });
});

describe("reaping", () => {
  it("refuses to run as anyone but the dedicated user on Linux", () => {
    expect(() => reapUser("moose-agent", userInfo().username)).toThrow("refusing");
  });
});

describe("egress proxy", () => {
  let target: Server;
  let proxy: Server;
  let port: number;
  let proxyPort: number;

  beforeAll(async () => {
    target = createServer((req, res) => res.end(`got ${req.url} host=${req.headers.host}`));
    port = await listen(target);
    proxy = egressProxy({
      allow: [`ok.example.com:${port}`, `meta.example.com:${port}`, "web.example.com"],
      log: quiet,
      resolve: async (host) => (host === "meta.example.com" ? ["127.0.0.1", "169.254.169.254"] : ["127.0.0.1"]),
      // The test's target is on loopback.
      blocked: (a) => a !== "127.0.0.1" && blocked(a),
    });
    proxyPort = await listen(proxy);
  });
  afterAll(() => {
    target.close();
    proxy.close();
  });

  const get = (url: string) =>
    new Promise<[number, string]>((resolve) => {
      request({ host: "127.0.0.1", port: proxyPort, path: url }, (res) => {
        let body = "";
        res.on("data", (d) => (body += d)).on("end", () => resolve([res.statusCode!, body]));
      }).end();
    });
  const tunnel = (authority: string) =>
    new Promise<number>((resolve) => {
      request({ host: "127.0.0.1", port: proxyPort, method: "CONNECT", path: authority })
        .on("connect", (res: IncomingMessage, socket) => {
          socket.destroy();
          resolve(res.statusCode!);
        })
        .end();
    });

  it("lets through only the listed hosts and ports", async () => {
    expect(await get(`http://ok.example.com:${port}/a?b=1`)).toEqual([200, `got /a?b=1 host=ok.example.com:${port}`]);
    expect(await tunnel(`OK.example.com:${port}`)).toBe(200);
    for (const authority of [`evil.example.com:${port}`, "ok.example.com:443", "web.example.com:22", `sub.ok.example.com:${port}`, "169.254.169.254:80", "nonsense"]) {
      expect(await tunnel(authority)).toBe(403);
    }
    expect((await get("http://evil.example.com/"))[0]).toBe(403);
  });

  it("refuses a listed name with any address on this host or in link-local", async () => {
    expect(await tunnel(`meta.example.com:${port}`)).toBe(403);
    for (const a of ["127.0.0.1", "169.254.169.254", "169.254.170.2", "0.0.0.0", "::1", "::ffff:127.0.0.1", "::ffff:169.254.169.254", "fe80::1", "fd00:ec2::254"]) expect(blocked(a), a).toBe(true);
    for (const a of ["10.0.0.1", "192.168.1.1", "93.184.216.34", "2001:db8::1"]) expect(blocked(a), a).toBe(false);
  });
});

describe("model proxy", () => {
  let gateway: Server;
  let proxy: ReturnType<typeof modelProxy>;
  let url: string;
  const seen: { auth?: string; url?: string; body: string }[] = [];

  beforeAll(async () => {
    gateway = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d)).on("end", () => {
        seen.push({ auth: req.headers.authorization, url: req.url, body });
        res.writeHead(200, { "content-type": "text/event-stream" }).end("data: [DONE]\n\n");
      });
    });
    proxy = modelProxy({ baseUrl: `http://127.0.0.1:${await listen(gateway)}/v1`, apiKey: "gateway-key", log: quiet });
    url = `http://127.0.0.1:${await listen(proxy.server)}/v1/chat/completions`;
  });
  afterAll(() => {
    gateway.close();
    proxy.server.close();
  });

  const post = (token: string, body: string, to = url) => fetch(to, { method: "POST", headers: { authorization: `Bearer ${token}` }, body }).then((r) => r.status);

  it("swaps the job's token for the gateway key, for its one model, while the job runs", async () => {
    expect(await post("job-token", '{"model":"m"}')).toBe(401);
    proxy.allow({ token: "job-token", model: "m", maxRequests: 2 });
    expect(await post("other-token", '{"model":"m"}')).toBe(401);
    expect(await post("job-token", '{"model":"expensive"}')).toBe(403);
    expect(await post("job-token", '{"model":"m"}', url.replace("chat/completions", "embeddings"))).toBe(404);
    // The gateway gets the body that was checked, not the bytes: here the first `model` never reaches it.
    expect(await post("job-token", '{"model":"expensive","model":"m"}')).toBe(200);
    expect(seen).toEqual([{ auth: "Bearer gateway-key", url: "/v1/chat/completions", body: '{"model":"m"}' }]);
    expect(await post("job-token", '{"model":"m"}')).toBe(200);
    expect(await post("job-token", '{"model":"m"}')).toBe(429);
    proxy.revoke();
    expect(await post("job-token", '{"model":"m"}')).toBe(401);
  });

  it("is reached through the bridge's loopback port", async () => {
    const root = mkdtempSync(join(tmpdir(), "bridge-"));
    const unix = createServer((_req, res) => res.end("over the socket")).listen(join(root, "s"));
    const b = bridge(0, join(root, "s"));
    await new Promise((r) => b.once("listening", r));
    expect(await (await fetch(`http://127.0.0.1:${(b.address() as AddressInfo).port}/`)).text()).toBe("over the socket");
    b.close();
    unix.close();
    rmSync(root, { recursive: true, force: true });
  });
});

describe("coding host", () => {
  let bench: Bench;
  let source: ReturnType<Bench["checkout"]>;
  let workDir: string;
  let stateDir: string;
  let n = 0;

  beforeAll(() => {
    bench = new Bench("pi");
    source = bench.checkout();
    workDir = join(bench.root, "work");
    stateDir = join(bench.root, "runner");
    mkdirSync(workDir);
    mkdirSync(stateDir);
  });
  afterAll(() => bench.close());

  function host() {
    const config = hostSchema.parse({
      moose: { url: "https://relay.example.com" },
      gateway: { baseUrl: "https://llm.example.com/v1" },
      model: { id: "model-a" },
      repos: { app: { url: source.workspace, checks: [{ name: "unit", argv: ["sh", "-c", "test -f logo.bin && git log --oneline | wc -l"] }] } },
      workDir,
      stateDir,
    });
    const models = modelProxy({ baseUrl: config.gateway.baseUrl, apiKey: "gateway-key", log: quiet });
    const agent = new OtherUser({ socket: agentSocket(bench.root), root: workDir });
    return codingHost({ config, agent, models, log: quiet, adapter: new PiAdapter(bench.command) });
  }
  const job = (spec: Record<string, unknown>) => ({ id: `00000000-0000-4000-8000-00000000000${++n}`, kind: "code" as const, attempt: 1, spec: spec as never });
  const signal = () => new AbortController().signal;
  const prompt = (scenario: string, script?: string) => JSON.stringify({ scenario, out: source.out, script });

  it("checks out the commit from its mirror, reports the patch and the checks, and leaves nothing", async () => {
    const h = host();
    await h.clean();
    const out = await h.execute(job({ repo: "app", baseCommit: source.base, prompt: prompt("ok") }), signal());
    const result = out.result as Record<string, never>;
    expect(result).toMatchObject({ repo: "app", status: "finished", checksPassed: true, toolCalls: 1 });
    expect(out.state).toBe("succeeded");
    const patch = result.patch as unknown as { base: string; diff: string };
    expect(patch.base).toBe(source.base);
    expect(Buffer.from(patch.diff, "base64").toString()).toContain("+changed");
    expect(result.events).toBeUndefined();
    expect(readdirSync(workDir)).toEqual([]);
    expect(readdirSync(join(stateDir, "mirrors"))).toEqual(["app.git"]);
  });

  it("gives the next job a checkout of its own, at a commit added since", async () => {
    writeFileSync(join(source.workspace, "README.md"), "second\n");
    const git = (...args: string[]) => execFileSync("git", ["-C", source.workspace, ...args], { encoding: "utf8" }).trim();
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qam", "second");
    const h = host();
    // What a job that never got to clean up would leave.
    mkdirSync(join(workDir, "job-left"));
    writeFileSync(join(workDir, "job-left", "secret"), "from before");
    await h.clean();
    expect(readdirSync(workDir)).toEqual([]);
    const script = `cat README.md > "$OUT"/seen; env > "$OUT"/env; git status > /dev/null; echo mine > mine.txt`;
    const out = await h.execute(job({ repo: "app", baseCommit: git("rev-parse", "HEAD"), prompt: prompt("sh", script) }), signal());
    expect(out.state).toBe("succeeded");
    expect(readFileSync(join(source.out, "seen"), "utf8")).toBe("second\n");
    const env = readFileSync(join(source.out, "env"), "utf8");
    expect(env).toContain("HTTPS_PROXY=http://127.0.0.1:3128\n");
    expect(env).not.toContain("gateway-key");
    expect(env).not.toContain("MOOSE_");
    expect(existsSync(join(source.workspace, "mine.txt"))).toBe(false);
  });

  it("fails a job for an unknown repository or commit, or with a spec of another shape", async () => {
    const h = host();
    await h.clean();
    await expect(h.execute(job({ repo: "toString", baseCommit: source.base, prompt: "x" }), signal())).rejects.toThrow("not configured");
    await expect(h.execute(job({ repo: "app", baseCommit: "0".repeat(40), prompt: "x" }), signal())).rejects.toThrow("is not in app");
    await expect(h.execute(job({ repo: "app", baseCommit: source.base, prompt: "x", url: "https://example.com/x.git" }), signal())).rejects.toThrow();
    expect(readdirSync(workDir)).toEqual([]);
  });
});
