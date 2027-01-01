import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import bolt from "@slack/bolt";
import { WebClient } from "@slack/web-api";
import { pino } from "pino";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config/index.js";
import { startServer, type Shutdown } from "../src/server.js";

// What the server does with the action service: no release registers a type yet, so the service is a double.

const service = vi.hoisted(() => ({ takesReactions: false, start: () => {}, stop: async () => {} }));
vi.mock("../src/actions/index.js", async (original) => ({ ...(await original<object>()), createActions: () => ({ service }) }));

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });

describe("the server and its action service", () => {
  const apiCall = WebClient.prototype.apiCall;
  beforeAll(() => {
    WebClient.prototype.apiCall = async () => ({ ok: true, user_id: "UBOT", bot_id: "BBOT" });
  });
  afterAll(() => {
    WebClient.prototype.apiCall = apiCall;
  });

  const start = async (onStopped: () => void) => {
    const port = await freePort();
    const cfg = loadConfig({ SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "s", MOOSE_CONFIG: "c" }, () => `slack: { port: ${port} }\n`);
    let shutdown!: Shutdown;
    await startServer({ cfg, log: pino({ level: "silent" }), onStoppable: (s) => (shutdown = s), onStopped });
    return shutdown;
  };

  it("listens for reactions only when a type takes them", async () => {
    const listen = vi.spyOn(bolt.App.prototype, "event");
    for (const takes of [false, true]) {
      service.takesReactions = takes;
      listen.mockClear();
      await (await start(() => {}))("SIGTERM");
      expect(listen.mock.calls.some(([name]) => (name as unknown) === "reaction_added")).toBe(takes);
    }
    listen.mockRestore();
  }, 30_000);

  it("ends the process only after the action under way", async () => {
    let end!: () => void;
    const running = new Promise<void>((r) => (end = r));
    service.stop = () => running;
    const exited = vi.fn();
    const stopped = (await start(exited))("SIGTERM");
    await new Promise((r) => setTimeout(r, 500));
    expect(exited).not.toHaveBeenCalled();
    end();
    await stopped;
    expect(exited).toHaveBeenCalledOnce();
    service.stop = async () => {};
  }, 30_000);
});
