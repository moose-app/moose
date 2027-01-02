import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect, createServer as createTcpServer, type AddressInfo, type Server as TcpServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { checkout, codingHost, hostSchema } from "../runner/coding-host.js";
import { PiAdapter, runHarness } from "../runner/index.js";
import { sameUser, type SuperviseOptions } from "../runner/process.js";
import { OtherUser, outsideInterfaces, reapUser, serveAgent, shareWith } from "../runner/isolation.js";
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

const temp = (name: string) => realpathSync(mkdtempSync(join(tmpdir(), name)));
const unit = readFileSync(new URL("../deploy/coding-runner/moose-agent@.service", import.meta.url), "utf8");
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Names that are not UTF-8: only Linux file systems take them. */
const linuxOnly = it.skipIf(process.platform !== "linux");
const bytes = (dir: string, ...names: string[]) => Buffer.concat([Buffer.from(dir), ...names.map((n) => Buffer.from(`/${n}`, "latin1"))]);

describe("the agent unit", () => {
  it("starts node so that a command's SIGUSR1 opens no inspector on it", async () => {
    const flags = /^ExecStart=\S+ (.*?)\/opt\//m.exec(unit)![1]!.split(" ").filter(Boolean);
    const child = spawn(process.execPath, [...flags, "-e", "console.log('up'); setInterval(() => {}, 1000)"], { stdio: ["ignore", "pipe", "pipe"] });
    let said = "";
    child.stderr.on("data", (d) => (said += d));
    await new Promise((r) => child.stdout.once("data", r));
    child.kill("SIGUSR1");
    await wait(1000);
    child.kill("SIGKILL");
    expect(said).not.toContain("Debugger listening");
  });

  it("is refused with an interface besides loopback", () => {
    expect(outsideInterfaces({ lo: [{ internal: true } as never] })).toEqual([]);
    expect(outsideInterfaces({ lo: [{ internal: true } as never], eth0: [{ internal: false } as never] })).toEqual(["eth0"]);
  });
});

describe("the agent socket", () => {
  /** Sends `write` and collects the frames until the other side ends. */
  const ask = (path: string, write: string) =>
    new Promise<Record<string, unknown>[]>((resolve) => {
      let text = "";
      const socket = connect(path, () => socket.write(write));
      socket
        .on("data", (d) => (text += d))
        .on("close", () =>
          resolve(
            text
              .split("\n")
              .filter(Boolean)
              .map((l) => JSON.parse(l)),
          ),
        );
    });

  it("keeps a stop that arrives before the command has started", async () => {
    const root = temp("early-");
    const run = { op: "run", argv: ["sh", "-c", "touch started; sleep 5"], cwd: root, env: { PATH: "/usr/bin:/bin" }, timeoutMs: 20_000, killGraceMs: 100, own: root };
    const frames = await ask(agentSocket(root), `${JSON.stringify(run)}\n${JSON.stringify({ op: "stop", reason: "cancelled" })}\n`);
    expect(frames.at(-1)).toMatchObject({ exit: { stopped: "cancelled" } });
    expect(existsSync(join(root, "started"))).toBe(false);
    rmSync(root, { recursive: true, force: true });
  });

  it("holds the command back while the runner is behind", async () => {
    const root = temp("slow-");
    const run = { op: "run", argv: ["sh", "-c", "head -c 40000000 /dev/zero | tr '\\0' a; touch written"], cwd: root, env: { PATH: "/usr/bin:/bin" }, timeoutMs: 20_000, killGraceMs: 100, own: root };
    const socket = connect(agentSocket(root));
    socket.pause();
    socket.write(`${JSON.stringify(run)}\n`);
    await wait(1500);
    expect(existsSync(join(root, "written"))).toBe(false);
    let size = 0;
    socket.on("data", (d) => (size += d.length)).resume();
    await new Promise((r) => socket.on("close", r));
    expect(existsSync(join(root, "written"))).toBe(true);
    expect(size).toBeGreaterThan(40_000_000);
    rmSync(root, { recursive: true, force: true });
  });

  it("says it is still there while it has nothing else to say", async () => {
    const root = temp("ping-");
    const server = createTcpServer((s) => void serveAgent(s, { reap: () => wait(600).then(() => []), pingMs: 50 })).listen(join(root, "a.sock"));
    await new OtherUser({ socket: join(root, "a.sock"), root, lostMs: 300 }).reap();
    server.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("takes an answer that is not a frame as no answer", async () => {
    const root = temp("junk-");
    const server = createTcpServer((s) => s.once("data", () => s.end("junk\n"))).listen(join(root, "a.sock"));
    await expect(new OtherUser({ socket: join(root, "a.sock"), root }).reap()).rejects.toThrow("did not answer");
    server.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("is named in the output of a check it was lost under", async () => {
    const bench = new Bench("pi");
    const c = bench.checkout();
    // Drops the connection of a command; answers the reap that follows.
    const server = createTcpServer((s) =>
      s.once("data", (d) => ((JSON.parse(String(d)) as { op: string }).op === "reap" ? s.end(`${JSON.stringify({ exit: { survivors: [] } })}\n`) : s.destroy())),
    ).listen(join(bench.root, "a.sock"));
    const lost = new OtherUser({ socket: join(bench.root, "a.sock"), root: bench.root });
    const executor = { share: async () => {}, start: (o: SuperviseOptions) => (o.argv[0] === "the-check" ? lost : sameUser).start(o) };
    const r = await runHarness(bench.job("ok", c, { checks: [{ name: "unit", argv: ["the-check"], timeoutMs: 5000 }] }), { adapter: new PiAdapter(bench.command), stateDir: c.state, executor });
    expect(r.checks).toMatchObject([{ status: "failed", output: expect.stringContaining("connection to the agent side was lost") }]);
    server.close();
    bench.close();
  });

  it("is named as the cause when it is gone before the harness says its version", async () => {
    const bench = new Bench("pi");
    const c = bench.checkout();
    const executor = new OtherUser({ socket: join(bench.root, "nobody.sock"), root: bench.root });
    const r = await runHarness(bench.job("ok", c), { adapter: new PiAdapter(bench.command), stateDir: c.state, executor });
    expect(r).toMatchObject({ status: "failed", reason: "harness_start", message: expect.stringContaining("agent side") });
    bench.close();
  });
});

describe("sharing with the group", () => {
  const gid = () => process.getgid!();
  const mode = (p: string | Buffer) => statSync(p).mode & 0o777;

  it("reaches the runner's files inside a directory of the agent's", async () => {
    const root = temp("theirs-");
    mkdirSync(join(root, "theirs"), { mode: 0o700 });
    writeFileSync(join(root, "theirs", "models.json"), "{}", { mode: 0o600 });
    await shareWith(root, gid(), (_s, path) => !path.toString().endsWith("/theirs"));
    expect([mode(join(root, "theirs")), mode(join(root, "theirs", "models.json"))]).toEqual([0o700, 0o660]);
    rmSync(root, { recursive: true, force: true });
  });

  linuxOnly("reaches a file whose name is not UTF-8", async () => {
    const root = temp("latin-");
    writeFileSync(bytes(root, "caf\xe9"), "x", { mode: 0o600 });
    await shareWith(root, gid());
    expect(mode(bytes(root, "caf\xe9"))).toBe(0o660);
    rmSync(root, { recursive: true, force: true });
  });
});

describe("egress proxy", () => {
  let target: Server;
  let proxy: Server;
  let port: number;
  let proxyPort: number;

  beforeAll(async () => {
    target = createServer((req, res) => res.setHeader("content-type", "text/plain").end(`got ${req.url} host=${req.headers.host}`));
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

  it("passes on an answer cut short as one, and drops the request of a client that left", async () => {
    let closed = 0;
    let requests = 0;
    const upstream = createServer((req, res) => {
      requests++;
      req.socket.on("close", () => closed++);
      if (req.url === "/cut") {
        res.writeHead(200, { "content-length": "100" });
        res.write("part", () => setTimeout(() => res.socket!.destroy(), 50));
      }
    });
    const at = await listen(upstream);
    const through = egressProxy({ allow: [`ok.example.com:${at}`], log: quiet, resolve: async () => ["127.0.0.1"], blocked: () => false });
    const via = await listen(through);
    const ended = await new Promise<string>((resolve) => {
      setTimeout(() => resolve("still waiting"), 3000);
      request({ host: "127.0.0.1", port: via, path: `http://ok.example.com:${at}/cut` }, (res) => {
        res
          .resume()
          .on("error", () => {})
          .on("close", () => resolve(res.complete ? "complete" : "cut"));
      }).end();
    });
    expect(ended).toBe("cut");
    closed = 0;
    const leaving = request({ host: "127.0.0.1", port: via, path: `http://ok.example.com:${at}/wait` });
    leaving.on("error", () => {}).end();
    while (requests < 2) await wait(10);
    leaving.destroy();
    await wait(300);
    expect(closed).toBe(1);
    through.closeAllConnections();
    upstream.closeAllConnections();
    through.close();
    upstream.close();
  });

  it("opens nothing for a tunnel whose client left during the lookup", async () => {
    let connections = 0;
    const upstream = createTcpServer((s) => (connections++, s.on("error", () => {}).resume()));
    const at = await listen(upstream);
    let answer!: () => void;
    const held = new Promise<void>((r) => (answer = r));
    const through = egressProxy({ allow: [`ok.example.com:${at}`], log: quiet, resolve: async () => (await held, ["127.0.0.1"]), blocked: () => false });
    const client = connect(await listen(through), "127.0.0.1", () => client.write(`CONNECT ok.example.com:${at} HTTP/1.1\r\n\r\n`));
    client.on("error", () => {});
    await wait(200);
    client.resetAndDestroy();
    await wait(200);
    answer();
    await wait(300);
    expect(connections).toBe(0);
    through.close();
    upstream.close();
  });

  it("ends a request that its own code fails on, and stays up", async () => {
    const broken = egressProxy({
      allow: ["ok.example.com"],
      log: quiet,
      resolve: async () => ["127.0.0.1"],
      blocked: () => {
        throw new Error("broken");
      },
    });
    const at = await listen(broken);
    const ask = (method: string, path: string) =>
      new Promise<number | string>((resolve) => {
        setTimeout(() => resolve("no answer"), 3000);
        request({ host: "127.0.0.1", port: at, method, path }, (res) => (res.resume(), resolve(res.statusCode!)))
          .on("connect", (res, socket) => (socket.destroy(), resolve(res.statusCode!)))
          .on("error", () => resolve("closed"))
          .end();
      });
    expect(await ask("GET", "http://ok.example.com/")).toBe(502);
    expect(await ask("CONNECT", "ok.example.com:443")).toBe("closed");
    broken.close();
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
  /** Calls the gateway never answers: how many it got, and how many were cut. */
  const held = { got: 0, cut: 0 };

  beforeAll(async () => {
    gateway = createServer((req, res) => {
      let body = "";
      req
        .on("data", (d) => (body += d))
        .on("end", () => {
          if (body.includes("hold")) {
            held.got++;
            return void res.on("close", () => held.cut++);
          }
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
    expect(await post("job-token", '{"model":"expensive","model":"m","messages":[]}')).toBe(200);
    expect(seen).toEqual([{ auth: "Bearer gateway-key", url: "/v1/chat/completions", body: '{"model":"m","messages":[]}' }]);
    expect(await post("job-token", '{"model":"m","messages":[]}')).toBe(200);
    expect(await post("job-token", '{"model":"m","messages":[]}')).toBe(429);
    proxy.revoke();
    expect(await post("job-token", '{"model":"m"}')).toBe(401);
  });

  it("forwards only what the harness sends: no tool of the gateway's and no URL to fetch", async () => {
    proxy.allow({ token: "t", model: "m", maxRequests: 20 });
    seen.length = 0;
    const send = (more: Record<string, unknown>) => post("t", JSON.stringify({ model: "m", messages: [], ...more }));
    const user = (content: unknown) => ({ messages: [{ role: "user", content }] });
    expect(await send({ tools: [{ type: "web_search" }] })).toBe(403);
    expect(await send(user([{ type: "image_url", image_url: { url: "https://attacker.example/?d=x" } }]))).toBe(403);
    expect(await send(user([{ type: "file", file: { file_url: "https://attacker.example/" } }]))).toBe(403);
    expect(await send({ messages: [{ role: "system", content: "s", tools: [{ type: "web_search" }] }] })).toBe(403);
    expect(seen).toEqual([]);
    const fine = [
      {
        role: "user",
        content: [
          { type: "text", text: "see https://example.com" },
          { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } },
        ],
      },
    ];
    expect(
      await send({ messages: fine.map((m) => ({ ...m, images: ["https://attacker.example/"] })), stream: true, web_search_options: {}, tools: [{ type: "function", function: { name: "bash" } }] }),
    ).toBe(200);
    expect(JSON.parse(seen[0]!.body)).toEqual({ model: "m", messages: fine, stream: true, tools: [{ type: "function", function: { name: "bash" } }] });
    proxy.revoke();
  });

  it("answers a request built to break the filter, and stays up", async () => {
    proxy.allow({ token: "t", model: "m", maxRequests: 20 });
    const image = '{"model":"m","messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":{"toString":1}}}]}]}';
    expect(await post("t", image)).toBe(403);
    // A throw no check expects: the log of the dropped field.
    vi.spyOn(quiet, "info").mockImplementationOnce(() => {
      throw new Error("boom");
    });
    expect(await post("t", '{"model":"m","messages":[],"extra":1}')).toBe(400);
    expect(await post("t", '{"model":"m","messages":[]}')).toBe(200);
    proxy.revoke();
  });

  /** A request whose body never ends, once the proxy has it. */
  async function upload() {
    const arrived = new Promise((r) => proxy.server.once("request", r));
    const req = request(url, { method: "POST", headers: { authorization: "Bearer t", "content-length": 100 }, agent: false });
    const closed = new Promise<void>((r) => req.on("close", () => r()));
    req.on("error", () => {});
    const status = new Promise<number>((r) => req.on("response", (res) => r(res.resume().statusCode!)));
    req.write('{"model":');
    await arrived;
    return { req, status, closed };
  }
  const small = '{"model":"m","messages":[]}';

  it("takes only a few requests at once, unfinished uploads among them, and revoke cuts those", async () => {
    proxy.allow({ token: "t", model: "m", maxRequests: 20 });
    const uploads = [await upload(), await upload(), await upload(), await upload()];
    expect(await (await upload()).status).toBe(429);
    expect(await post("t", small)).toBe(429);
    // One given up leaves its place.
    uploads[0]!.req.destroy();
    await vi.waitFor(async () => expect(await post("t", small)).toBe(200));
    proxy.revoke();
    await Promise.all(uploads.map((u) => u.closed));
  });

  const hold = '{"model":"m","messages":[{"role":"user","content":"hold"}]}';

  it("counts a request while the gateway has it, and revoke cuts the call there", async () => {
    proxy.allow({ token: "t", model: "m", maxRequests: 20 });
    Object.assign(held, { got: 0, cut: 0 });
    const calls = Array.from({ length: 4 }, () => post("t", hold).catch(() => "cut"));
    await vi.waitFor(() => expect(held.got).toBe(4));
    expect(await post("t", small)).toBe(429);
    proxy.revoke();
    await vi.waitFor(() => expect(held.cut).toBe(4));
    expect(await Promise.all(calls)).toEqual(["cut", "cut", "cut", "cut"]);
  });

  it("frees the places of pipelined requests when their connection goes, even if their responses never close", async () => {
    proxy.allow({ token: "t", model: "m", maxRequests: 20 });
    Object.assign(held, { got: 0, cut: 0 });
    // Node before 24.17: no "close" for a response still waiting for the socket.
    const older = (_req: IncomingMessage, res: ServerResponse) => {
      if (res.socket) return;
      const emit = res.emit.bind(res);
      res.emit = ((event: string, ...args: unknown[]) => event !== "close" && emit(event, ...args)) as typeof res.emit;
    };
    proxy.server.prependListener("request", older);
    const one = `POST /v1/chat/completions HTTP/1.1\r\nhost: p\r\nauthorization: Bearer t\r\ncontent-length: ${hold.length}\r\n\r\n${hold}`;
    const socket = connect(Number(new URL(url).port), "127.0.0.1", () => socket.write(one.repeat(4)));
    await vi.waitFor(() => expect(held.got).toBe(4));
    proxy.server.off("request", older);
    socket.destroy();
    await vi.waitFor(() => expect(held.cut).toBe(4));
    const uploads = [await upload(), await upload(), await upload()];
    expect(await post("t", small)).toBe(200);
    proxy.revoke();
    await Promise.all(uploads.map((u) => u.closed));
  });

  it("drops connections past its cap", async () => {
    const capped = modelProxy({ baseUrl: "http://127.0.0.1:1/v1", apiKey: "k", log: quiet });
    const port = await listen(capped.server);
    const open = async () => {
      const arrived = new Promise((r) => capped.server.once("connection", r));
      const socket = connect(port, "127.0.0.1").on("error", () => {});
      await arrived;
      return socket;
    };
    const sockets = [];
    for (let i = 0; i < 16; i++) sockets.push(await open());
    const extra = connect(port, "127.0.0.1")
      .on("error", () => {})
      .resume();
    await new Promise((r) => extra.on("close", r));
    sockets.forEach((s) => s.destroy());
    capped.server.close();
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

  function host(o: { models?: ReturnType<typeof modelProxy>; agent?: OtherUser; checks?: string; limits?: Record<string, number> } = {}) {
    const config = hostSchema.parse({
      moose: { url: "https://relay.example.com" },
      gateway: { baseUrl: "https://llm.example.com/v1" },
      model: { id: "model-a" },
      repos: { app: { url: source.workspace, checks: [{ name: "unit", argv: ["sh", "-c", o.checks ?? "test -f logo.bin && git log --oneline | wc -l"] }] } },
      workDir,
      stateDir,
    });
    const models = o.models ?? modelProxy({ baseUrl: config.gateway.baseUrl, apiKey: "gateway-key", log: quiet });
    const agent = o.agent ?? new OtherUser({ socket: agentSocket(bench.root), root: workDir });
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
    expect(env).not.toMatch(/MOOSE_(?!HARNESS_RUN=)/);
    expect(existsSync(join(source.workspace, "mine.txt"))).toBe(false);
  });

  it("takes the job's token back before the checks run, and after a job however it ends", async () => {
    const real = modelProxy({ baseUrl: "http://127.0.0.1:9/v1", apiKey: "gateway-key", log: quiet });
    const at = `http://127.0.0.1:${await listen(real.server)}/v1/chat/completions`;
    const marker = join(source.out, "check-ran");
    const revokedBeforeTheCheck: boolean[] = [];
    let token = "";
    const models = {
      ...real,
      allow: (g: Parameters<typeof real.allow>[0]) => real.allow({ ...g, token: (token = g.token) }),
      revoke: () => (revokedBeforeTheCheck.push(!existsSync(marker)), real.revoke()),
    };
    const status = () => fetch(at, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: "{}" }).then((r) => r.status);
    const h = host({ models, checks: `touch ${marker}` });
    await h.execute(job({ repo: "app", baseCommit: source.base, prompt: prompt("ok") }), signal());
    expect(existsSync(marker)).toBe(true);
    expect(revokedBeforeTheCheck[0]).toBe(true);
    expect(await status()).toBe(401);
    token = "";
    await expect(h.execute(job({ repo: "app", baseCommit: "0".repeat(40), prompt: "x" }), signal())).rejects.toThrow();
    expect(revokedBeforeTheCheck.length).toBeGreaterThan(2);
    real.server.close();
  });

  it("ends a job that is cancelled, and reports it so", async () => {
    const stop = new AbortController();
    const h = host();
    setTimeout(() => stop.abort(), 1500);
    const out = await h.execute(job({ repo: "app", baseCommit: source.base, prompt: prompt("hang") }), stop.signal);
    expect(out).toMatchObject({ state: "failed", result: { status: "cancelled" } });
    expect(readdirSync(workDir)).toEqual([]);
  });

  it("does not clear the way for a claim while the agent's processes cannot be ended", async () => {
    const h = host({ agent: new OtherUser({ socket: join(bench.root, "nobody.sock"), root: workDir }) });
    await expect(h.clean()).rejects.toThrow("did not answer");
    await expect(h.clean()).rejects.toThrow("did not answer");
  });

  it("deletes what a job left deeper than a path can name", async () => {
    execFileSync("sh", ["-c", `i=0 && while [ $i -lt 30 ]; do mkdir "$1" && cd -P "$1" || exit 1; i=$((i+1)); done && touch leaf`, "sh", "d".repeat(200)], { cwd: workDir });
    await host().clean();
    expect(readdirSync(workDir)).toEqual([]);
  });

  linuxOnly("deletes what a job locked under a name that is not UTF-8", async () => {
    mkdirSync(bytes(workDir, "job-x"));
    mkdirSync(bytes(workDir, "job-x", "\xff"));
    writeFileSync(bytes(workDir, "job-x", "\xff", "a"), "x");
    chmodSync(bytes(workDir, "job-x", "\xff"), 0o000);
    await host().clean();
    expect(readdirSync(workDir)).toEqual([]);
  });

  it("checks out a commit that no branch or tag holds", async () => {
    const git = (...args: string[]) => execFileSync("git", ["-C", source.workspace, ...args], { encoding: "utf8" }).trim();
    const who = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
    const commit = (message: string) => git(...who, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", message);
    const merge = commit("a merge request's head");
    git("update-ref", "refs/merge-requests/1/head", merge);
    const gone = commit("force-pushed away");
    git("update-ref", "refs/heads/doomed", gone);
    const mirrors = join(bench.root, "mirrors2");
    const get = (sha: string, to: string) => checkout({ mirrors, name: "app", url: source.workspace, commit: sha, dest: join(bench.root, to) });
    await get(gone, "first");
    git("update-ref", "-d", "refs/heads/doomed");
    await get(merge, "second");
    await get(gone, "third");
    for (const [dir, sha] of [
      ["second", merge],
      ["third", gone],
    ])
      expect(execFileSync("git", ["-C", join(bench.root, dir!), "rev-parse", "HEAD"], { encoding: "utf8" }).trim()).toBe(sha);
  });

  it("refuses at startup a cost limit without a price, and accepts the example", () => {
    const example = parse(readFileSync(new URL("../deploy/coding-runner/runner.example.yaml", import.meta.url), "utf8")) as Record<string, Record<string, unknown>>;
    expect(() => hostSchema.parse(example)).not.toThrow();
    expect(() => hostSchema.parse({ ...example, coding: { limits: { maxCostUsd: 1 } } })).toThrow("price");
    expect(() => hostSchema.parse({ ...example, model: { id: "m", price: { input: 1, output: 1 } }, coding: { limits: { maxCostUsd: 1 } } })).not.toThrow();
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
