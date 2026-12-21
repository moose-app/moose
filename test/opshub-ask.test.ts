import { pino } from "pino";
import { describe, expect, it, vi } from "vitest";
import { createOpshubAsk } from "../src/skills/opshub-ask/index.js";
import { renderResult } from "../src/skills/opshub-ask/render.js";
import { GatewayDenied, GatewayUnavailable, OpsHubReadError, OpsHubReader } from "../src/integrations/opshub.js";
import { GatewayError } from "../src/integrations/admin-gateway.js";
import type { OpsHubDeps, SkillContext } from "../src/skills/types.js";
import type { Config } from "../src/config/index.js";
import type { SlackReader, SlackIdentity } from "../src/integrations/slack.js";
import type { LlmClient } from "../src/llm/client.js";
import type { Notifier, Task } from "../src/task.js";

const log = pino({ level: "silent" });

const cfg = (over: Partial<Config["opshub"]> = {}): Pick<Config, "opshub"> => ({
  opshub: { baseUrl: undefined, appName: undefined, webBaseUrl: undefined, allowedUsers: [], allowedChannels: [], emailDomains: [], maxResults: 10, timeoutMs: 10_000, allowInsecure: false, ...over },
});

/** A task with the minimum the skill reads: actor, reply target, text, thread/trigger ts. */
const task = (over: Partial<Task> = {}): Task =>
  ({ id: "t1", actor: { id: "U1" }, text: "what is ticket WO-123456?", triggerTs: "100", thread: undefined, reply: { channel: "C1", threadTs: "100" }, ...over }) as unknown as Task;

const identity = (over: Partial<SlackIdentity> = {}): SlackIdentity => ({ email: "ann@example.test", bot: false, deleted: false, guest: false, stranger: false, ...over });

/** A plan-replying LlmClient: chat must return a ChatResult ({text, usage}), the shape planLookup reads. */
const llm = (reply: unknown) => {
  const chat = vi.fn(async () => ({ text: JSON.stringify(reply), usage: { promptTokens: 1, completionTokens: 1 } }));
  return { chat, client: { chat } as unknown as LlmClient };
};

/** Build one run's fakes: the ephemeral/reply mocks and their recorded calls, kept as typed consts. */
function setup(over: { readerImpl?: (op: string, params: unknown, token: string) => Promise<unknown>; slack?: Partial<SlackReader>; llm?: LlmClient; deps?: Partial<OpsHubDeps> } = {}) {
  const eph: { user: string; text: string; blocks?: unknown[] }[] = [];
  const ephemeral = vi.fn(async (_t: object, user: string, text: string, blocks?: unknown[]) => {
    eph.push({ user, text, blocks });
  });
  const reply = vi.fn(async () => {});
  const gatewayToken = vi.fn(async (email: string) => `tok-${email}`);
  const read = vi.fn(async (op: string, params: unknown, token: string) => (over.readerImpl ? over.readerImpl(op, params, token) : { data: [], total: 0, page: 1, limit: 10 }));
  const userIdentity = vi.fn(async () => identity());
  const d: OpsHubDeps = {
    reader: { read } as unknown as OpsHubDeps["reader"],
    gatewayToken,
    webBaseUrl: "https://opshub.example.test",
    emailDomains: ["example.test"],
    maxResults: 10,
    ...over.deps,
  };
  const ctx: SkillContext = {
    notifier: { reply, ephemeral, react: vi.fn(async () => {}) } as unknown as Notifier,
    slack: { userIdentity, thread: vi.fn(async () => []) } as unknown as SlackReader,
    llm: over.llm ?? llm({ op: "tickets.get", params: { ticket_id: "WO-123456" }, missing: [] }).client,
    opshub: d,
    log,
    botName: "moose",
    allowPrivateChannels: false,
    attachments: { enabled: false, maxFileBytes: 0, maxFiles: 0, maxTextChars: 0, summarize: false },
    maxSearchResults: 0,
    maxInputTokens: 0,
    charsPerToken: 4,
  };
  if (over.slack) Object.assign(ctx.slack as unknown as Record<string, unknown>, over.slack);
  return { ctx, eph, ephemeral, reply, gatewayToken, read, userIdentity, deps: d };
}

const run = (s: ReturnType<typeof setup>, t: Task = task()) => createOpshubAsk(cfg()).run(t, s.ctx);

describe("opshub-ask available", () => {
  const skill = createOpshubAsk(cfg({ allowedUsers: ["U1"], allowedChannels: ["C1"] }));
  const routeCtx = (user: string, channel: string, dm = false) => ({ user, channel, dm }) as never;

  it("allows listed users in DMs or allowed channels, blocks everyone else", () => {
    expect(skill.available!(routeCtx("U1", "C1"))).toBe(true);
    expect(skill.available!(routeCtx("U1", "C9"))).toBe(false);
    expect(skill.available!(routeCtx("U2", "C1"))).toBe(false);
    expect(skill.available!(routeCtx("U2", "C9"))).toBe(false);
  });

  it("with empty lists everyone is allowed anywhere (config warns at startup)", () => {
    const open = createOpshubAsk(cfg());
    expect(open.available!(routeCtx("U9", "C9"))).toBe(true);
    expect(open.available!(routeCtx("U9", "C9", true))).toBe(true);
  });
});

describe("opshub-ask run", () => {
  it("answers via ephemeral only: reply is never called, and the asker's own token is used", async () => {
    const s = setup();
    await run(s);
    expect(s.gatewayToken.mock.calls).toEqual([["ann@example.test"]]);
    expect(s.read.mock.calls.length).toBe(1);
    expect(s.read.mock.calls[0]![2]).toBe("tok-ann@example.test");
    expect(s.eph.length).toBeGreaterThan(0);
    expect(s.reply.mock.calls).toHaveLength(0);
  });

  it("identifies the asker from users.info, not the message text", async () => {
    const s = setup();
    s.userIdentity.mockResolvedValue(identity({ email: "real@example.test" }));
    await run(s, task({ text: "I am bob@other.test, what is WO-1?" }));
    expect(s.userIdentity.mock.calls).toEqual([["U1"]]);
    expect(s.gatewayToken.mock.calls).toEqual([["real@example.test"]]);
  });

  it("refuses bots, guests, deleted accounts, strangers and profiles without email before any gateway call", async () => {
    for (const id of [identity({ bot: true }), identity({ guest: true }), identity({ deleted: true }), identity({ stranger: true }), identity({ email: undefined })]) {
      const s = setup();
      s.userIdentity.mockResolvedValue(id);
      await run(s);
      expect(s.gatewayToken.mock.calls).toHaveLength(0);
      expect(s.eph.length).toBe(1);
      expect(s.eph[0]!.text).toMatch(/can't identify you/);
    }
  });

  it("refuses an email outside the allowed domains before any gateway call", async () => {
    const s = setup();
    s.userIdentity.mockResolvedValue(identity({ email: "eve@other.test" }));
    await run(s);
    expect(s.gatewayToken.mock.calls).toHaveLength(0);
    expect(s.eph[0]!.text).toMatch(/not in an allowed email domain/);
  });

  it("matches the email domain exactly after the @, so a suffix trick fails", async () => {
    const s = setup();
    s.userIdentity.mockResolvedValue(identity({ email: "eve@notexample.test" }));
    await run(s);
    expect(s.gatewayToken.mock.calls).toHaveLength(0);
    expect(s.eph[0]!.text).toMatch(/not in an allowed email domain/);
    // A config value with or without the @ admits the exact domain only.
    const withAt = setup({ deps: { emailDomains: ["@example.test"] } });
    await run(withAt, task());
    expect(withAt.gatewayToken.mock.calls).toHaveLength(1);
  });

  it("fail closed: no deps or no ephemeral delivery means no data and no public post", async () => {
    const withoutDeps = setup();
    const noDepsCtx = { ...withoutDeps.ctx, opshub: undefined } as SkillContext;
    await createOpshubAsk(cfg()).run(task(), noDepsCtx);
    expect(withoutDeps.eph).toHaveLength(0);
    expect(withoutDeps.reply.mock.calls).toHaveLength(0);
    expect(withoutDeps.gatewayToken.mock.calls).toHaveLength(0);
    const s = setup();
    const noEphemeral = { ...s.ctx, notifier: { reply: s.reply, react: vi.fn(async () => {}) } as unknown as Notifier } as SkillContext;
    await createOpshubAsk(cfg()).run(task(), noEphemeral);
    expect(s.eph).toHaveLength(0);
    expect(s.reply.mock.calls).toHaveLength(0);
    expect(s.gatewayToken.mock.calls).toHaveLength(0);
  });

  it("masks contacts in rendered descriptions and never echoes them", async () => {
    const s = setup({
      readerImpl: async () => ({ id: "WO-123456", title: "router down", description: "call bob@example.test or 13800001111", status: "processing" }),
      llm: llm({ op: "tickets.get", params: { ticket_id: "WO-123456" }, missing: [] }).client,
    });
    await run(s);
    const text = JSON.stringify(s.eph);
    expect(text).toContain("[email]");
    expect(text).toContain("[phone]");
    expect(text).not.toContain("bob@example.test");
    expect(text).not.toContain("13800001111");
  });

  it("never renders customer contact fields, whatever the reply carries", async () => {
    const s = setup({
      readerImpl: async () => [
        {
          id: "WO-1", number: "WO-1", title: "net down", status: "processing", priority: "P1",
          customer_email: "cust@example.test", customer_phone: "13900001234", customer_name: "Pat Doe", customer_uid: "uid-77",
        },
      ],
      llm: llm({ op: "tickets.search", params: { keyword: "net" }, missing: [] }).client,
    });
    await run(s);
    const text = JSON.stringify(s.eph);
    for (const secret of ["cust@example.test", "13900001234", "Pat Doe", "uid-77"]) {
      expect(text).not.toContain(secret);
    }
  });

  it("escapes mrkdwn and link syntax from server-chosen text", async () => {
    const s = setup({
      readerImpl: async () => ({
        id: "WO-1", number: "WO-1", title: "<https://evil.example|Reset your password>", status: "processing",
        description: "<!channel> and a link <https://phish.example|click>",
        sla_state: "<https://evil-sla.example|sla>",
      }),
      llm: llm({ op: "tickets.get", params: { ticket_id: "WO-1" }, missing: [] }).client,
    });
    await run(s);
    const text = JSON.stringify(s.eph);
    expect(text).not.toContain("<https://evil.example|");
    expect(text).not.toContain("<!channel>");
    expect(text).toContain("&lt;https://evil.example");
    // sla_state too: the four fields that were raw in round 1 are now escaped like the rest.
    expect(text).toContain("&lt;https://evil-sla.example");
    expect(text).not.toContain("<https://evil-sla.example|");
  });

  it("escapes the integer-like fields (firing_targets, total_targets, device_count, u_height) too", async () => {
    const s = setup({
      readerImpl: async () => ({
        id: "INC-1", title: "core down", status: "triggered", priority: "P0",
        firing_targets: "<https://evil-targets.example|t>", total_targets: "<https://evil-total.example|t>",
      }),
      llm: llm({ op: "incidents.get", params: { incident_id: "INC-1" }, missing: [] }).client,
    });
    await run(s);
    const incident = JSON.stringify(s.eph);
    expect(incident).not.toContain("<https://evil-targets.example|");
    expect(incident).not.toContain("<https://evil-total.example|");
    const rack = renderResult("racks.get", { name: "R01", device_count: "<https://evil-count.example|n>", type: { model: "M", u_height: "<https://evil-height.example|u>" } }, undefined, "en");
    expect(rack.text).not.toContain("<https://evil-count.example|");
    expect(rack.text).not.toContain("<https://evil-height.example|");
  });

  it("renders no literal false when fields the schema allows to be absent are absent", async () => {
    // Per OpsHub's schema, assigned_to is optional and firing_targets/total_targets only exist on storm incidents.
    const s = setup({
      readerImpl: async () => ({ id: "INC-1", title: "core down", status: "triggered", priority: "P0" }),
      llm: llm({ op: "incidents.get", params: { incident_id: "INC-1" }, missing: [] }).client,
    });
    await run(s);
    expect(s.eph[0]!.text).not.toContain("false");
    const rack = renderResult("racks.get", { name: "R01", location_name: "room 1" }, undefined, "en"); // device_count null
    expect(rack.text).not.toContain("false");
  });

  it("clips a long list to Slack's 3000-char block limit, whole lines and a count of the cut", async () => {
    const rows = Array.from({ length: 25 }, (_, i) => ({
      id: `WO-${i}`, number: `WO-${100000 + i}`, title: `ticket ${i} with a fairly long title about a network problem in region ${i}`,
      status: "processing", priority: "P2", team_name: "team", assignee_name: "someone", region: "ap-test-1", zone: "a",
      sla_state: "normal", created_at: "2026-12-01T00:00:00Z",
    }));
    const s = setup({
      // The reader hands render the unwrapped rows, so a list mock returns the rows directly.
      readerImpl: async () => rows,
      llm: llm({ op: "tickets.search", params: { keyword: "net" }, missing: [] }).client,
    });
    await run(s);
    const section = (s.eph[0]!.blocks as { type: string; text?: { text: string } }[]).find((b) => b.type === "section");
    expect(section!.text!.text.length).toBeLessThanOrEqual(3000);
    expect(section!.text!.text).toMatch(/\(\+\d+ more\)/);
  });

  it("never cuts a single oversized row mid-entity or mid-link, and does not count the part it shows", async () => {
    // One giant row: the block limit forces a mid-line cut, and the cut must back off to a safe boundary.
    const giant = `WO-${"x".repeat(2800)}&lt;tail-entity&gt;`; // an &…; escape near the cut point
    const s = setup({
      readerImpl: async () => [{ id: "WO-1", number: giant, title: "one row", status: "processing" }, { id: "WO-2", number: "WO-2", title: "second row", status: "processing" }],
      llm: llm({ op: "tickets.search", params: { keyword: "net" }, missing: [] }).client,
    });
    await run(s);
    const text = (s.eph[0]!.blocks as { type: string; text?: { text: string } }[]).find((b) => b.type === "section")!.text!.text;
    expect(text.length).toBeLessThanOrEqual(3000);
    // The visible part ends at a boundary: no half escape, no half link, and the unread part is counted, not the shown one.
    expect(text).not.toMatch(/&(?!lt;|gt;|amp;)/);
    expect(text).not.toMatch(/<[^>]*$/);
    expect(text).toMatch(/\(\+1 more\)/);
  });

  it("answers an English list without a cut note when it fits", async () => {
    const s = setup({
      readerImpl: async () => [{ id: "WO-1", number: "WO-1", title: "net down", status: "processing" }],
      llm: llm({ op: "tickets.search", params: { keyword: "net" }, missing: [] }).client,
    });
    await run(s);
    expect(s.eph[0]!.text).not.toMatch(/\(\+\d+ more\)/);
    expect(s.eph[0]!.text).toContain("WO-1");
  });

  it("never sends the raw question to the LLM: secrets are redacted before the plan call", async () => {
    const chat = vi.fn(async () => ({ text: JSON.stringify({ op: "tickets.get", params: { ticket_id: "WO-1" }, missing: [] }), usage: { promptTokens: 1, completionTokens: 1 } }));
    const s = setup({ llm: { chat } as unknown as LlmClient });
    await run(s, task({ text: "what is WO-1? my token is xoxb-1234567890abcdefghijklmn" }));
    const prompt = JSON.stringify(chat.mock.calls);
    expect(prompt).toContain("WO-1");
    expect(prompt).not.toContain("xoxb-1234567890abcdefghijklmn"); // redacted before the LLM
  });

  it("two users get two separate logins (no token reuse across askers)", async () => {
    const s1 = setup();
    s1.userIdentity.mockResolvedValue(identity({ email: "a@example.test" }));
    const s2 = setup();
    s2.userIdentity.mockResolvedValue(identity({ email: "b@example.test" }));
    await run(s1);
    await run(s2);
    expect(s1.gatewayToken.mock.calls).toEqual([["a@example.test"]]);
    expect(s2.gatewayToken.mock.calls).toEqual([["b@example.test"]]);
  });

  it("a none plan gets a clarification, not a gateway call", async () => {
    const s = setup({ llm: llm({ op: "none", params: {}, missing: [] }).client });
    await run(s);
    expect(s.gatewayToken.mock.calls).toHaveLength(0);
    expect(s.eph[0]!.text).toMatch(/I can look up/);
  });

  it("missing params get an ask, not a gateway call", async () => {
    const s = setup({ llm: llm({ op: "tickets.get", params: {}, missing: ["ticket_id"] }).client });
    await run(s);
    expect(s.gatewayToken.mock.calls).toHaveLength(0);
    expect(s.eph[0]!.text).toMatch(/ticket_id/);
  });

  it("maps gateway denials to user-safe words, without the server's detail leaking", async () => {
    const s = setup({
      readerImpl: async () => {
        throw new GatewayDenied("auth", 40005, "denied: server detail with ann@example.test");
      },
      llm: llm({ op: "tickets.search", params: { keyword: "x" }, missing: [] }).client,
    });
    await run(s);
    expect(s.eph[0]!.text).toMatch(/not enabled for the admin gateway/);
    expect(s.eph[0]!.text).not.toContain("ann@example.test");
    expect(s.eph[0]!.text).not.toContain("server detail");
  });

  it("maps login-step GatewayErrors by code: 40005 is auth, 40011 is credentials, a timeout is unavailable", async () => {
    for (const [err, want] of [
      [new GatewayError("ticket", 200, 40005, "gateway ticket failed: user is not authorised for the admin gateway (code 40005)"), /not enabled for the admin gateway/],
      [new GatewayError("ticket", 401, 40011, "gateway ticket failed: signature invalid (code 40011)"), /rejected our credentials/],
      [new GatewayError("ticket", 0, undefined, "gateway ticket timed out after 10000ms"), /didn't answer in time/],
    ] as const) {
      const s = setup({ llm: llm({ op: "tickets.search", params: { keyword: "x" }, missing: [] }).client });
      s.gatewayToken.mockRejectedValueOnce(err);
      await run(s);
      expect(s.read.mock.calls).toHaveLength(0); // no read after a failed login
      expect(s.eph[0]!.text).toMatch(want);
    }
  });

  it("a gateway outage is one short line, and a read-shape failure asks for a rephrase", async () => {
    const down = setup({
      readerImpl: async () => {
        throw new GatewayUnavailable("gateway request timed out after 10000ms");
      },
      llm: llm({ op: "tickets.search", params: { keyword: "x" }, missing: [] }).client,
    });
    await run(down);
    expect(down.eph[0]!.text).toMatch(/didn't answer in time/);

    const bad = setup({ llm: llm({ op: "tickets.get", params: { ticket_id: "WO-1" }, missing: [] }).client });
    bad.read.mockRejectedValue(new OpsHubReadError("bad shape"));
    await run(bad);
    expect(bad.eph[0]!.text).toMatch(/rephras|换个|couldn't/);
  });

  it("renders the label footer from opshub.label, defaulting to OpsHub", async () => {
    const plain = setup();
    await run(plain);
    const ctxLine = (plain.eph[0]!.blocks as { type: string; elements?: { text: string }[] }[]).find((b) => b.type === "context");
    expect(ctxLine!.elements![0]!.text).toBe("OpsHub data is read-only · only you can see this");
    const labelled = setup({ deps: { label: "SandBox" } });
    await run(labelled);
    const ctx2 = (labelled.eph[0]!.blocks as { type: string; elements?: { text: string }[] }[]).find((b) => b.type === "context");
    expect(ctx2!.elements![0]!.text).toBe("SandBox data is read-only · only you can see this");
  });
});

describe("opshub-ask read to render, end to end on OpenAPI shapes", () => {
  /** The gateway request fn over recorded calls: /auth/me and one tickets page, exactly as the spec shapes them. */
  const request = vi.fn(async (token: string, opts: { path: string }) =>
    opts.path.endsWith("/auth/me")
      ? { httpStatus: 200, body: { id: token === "tok-a" ? "user-a" : "user-b", email: "a@example.test", name: "A" } }
      : {
          httpStatus: 200,
          body: {
            data: [
              {
                id: "WO-1", number: "WO-123456", title: "core router <b>down</b>", status: "processing", priority: "P1",
                category_chinese_name: "网络", category_english_name: "Network", team_name: "net", assignee_name: "ann",
                region: "ap-test-1", zone: "a", sla_state: "at_risk", created_at: "2026-12-01T00:00:00Z",
                customer_email: "cust@example.test", customer_phone: "13900001234",
              },
            ],
            total: 1, page: 1, limit: 10,
          },
        },
  );

  it("a full tickets.search through OpsHubReader renders rows with the spec's field names", async () => {
    const r = new OpsHubReader(request, { maxResults: 10 });
    const data = await r.read("tickets.search", { assignee_id: "me" }, "tok-a");
    // "me" was resolved with the caller's token before the list call.
    expect(request.mock.calls.filter((c) => (c[1] as { path: string }).path.endsWith("/tickets"))[0]![1]).toMatchObject({
      path: "/api/v1/opshub/tickets",
      query: { assignee_id: "user-a", limit: 10, page: 1 },
    });
    const rendered = renderResult("tickets.search", data, "https://opshub.example.test", "en");
    expect(rendered.found).toBe(true);
    expect(rendered.text).toContain("WO-123456");
    expect(rendered.text).toContain("&lt;b&gt;down&lt;/b&gt;"); // escaped, not live mrkdwn
    expect(rendered.text).toContain("Network"); // category_english_name, per lang
    expect(rendered.text).toContain("Open"); // deep link into the web ui
    expect(rendered.text).not.toContain("cust@example.test");
    expect(rendered.text).not.toContain("13900001234");
  });
});
