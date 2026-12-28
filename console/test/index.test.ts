import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, expect, it, vi } from "vitest";

// The entrypoint itself must bind through listen(): without sign-in, any other address is an open door.
const server: Server = createServer();
vi.mock("../server/app.js", async (original) => ({ ...(await original<typeof import("../server/app.js")>()), createApp: () => server }));

afterAll(() => {
  server.close();
  vi.unstubAllEnvs();
});

it("starts on loopback without sign-in", async () => {
  const probe = createServer().listen(0, "127.0.0.1");
  await new Promise((r) => probe.once("listening", r));
  const { port } = probe.address() as AddressInfo;
  await new Promise((r) => probe.close(r));
  for (const [name, value] of Object.entries({ CONSOLE_AUTH: "port-forward", CONSOLE_PORT: String(port), MOOSE_API_URL: "http://127.0.0.1:9", MOOSE_API_KEY: "k" })) vi.stubEnv(name, value);
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const listening = new Promise((r) => server.once("listening", r));
  await import("../server/index.js");
  await listening;
  expect((server.address() as AddressInfo).address).toBe("127.0.0.1");
});
