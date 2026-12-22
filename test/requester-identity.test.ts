import { describe, expect, it, vi } from "vitest";
import {
  checkSlackIdentity,
  createSlackReader,
  REQUESTER_REFUSAL,
  resolveRequesterIdentity,
  type SlackIdentity,
  type SlackWebApi,
} from "../src/integrations/slack.js";

const human = (over: Partial<SlackIdentity> = {}): SlackIdentity => ({
  email: "Asker@Example.com",
  bot: false,
  deleted: false,
  guest: false,
  stranger: false,
  emailConfirmed: true,
  ...over,
});

describe("requester identity checks", () => {
  it("accepts a confirmed human with an email, lowercased, in any domain when the list is empty", () => {
    expect(checkSlackIdentity("U1", human(), [])).toEqual({ ok: true, userId: "U1", email: "asker@example.com" });
  });

  it("matches configured domains case-insensitively and strips a leading @", () => {
    expect(checkSlackIdentity("U1", human(), ["other.example", "@Example.COM"])).toEqual({ ok: true, userId: "U1", email: "asker@example.com" });
    expect(checkSlackIdentity("U1", human(), ["other.example"])).toEqual({ ok: false, reason: "email_domain" });
  });

  it("allows an email Slack does not mark unconfirmed, and refuses one explicitly unconfirmed", () => {
    const { emailConfirmed: _, ...unspecified } = human();
    expect(checkSlackIdentity("U1", unspecified, [])).toEqual({ ok: true, userId: "U1", email: "asker@example.com" });
    expect(checkSlackIdentity("U1", human({ emailConfirmed: false }), [])).toEqual({ ok: false, reason: "email_unconfirmed" });
  });

  it("refuses every account kind with its own reason", () => {
    expect(checkSlackIdentity("U1", human({ bot: true }), [])).toEqual({ ok: false, reason: "bot" });
    expect(checkSlackIdentity("U1", human({ deleted: true }), [])).toEqual({ ok: false, reason: "deleted" });
    expect(checkSlackIdentity("U1", human({ guest: true }), [])).toEqual({ ok: false, reason: "guest" });
    expect(checkSlackIdentity("U1", human({ stranger: true }), [])).toEqual({ ok: false, reason: "stranger" });
    expect(checkSlackIdentity("U1", human({ appUser: true }), [])).toEqual({ ok: false, reason: "app_user" });
  });

  it("refuses a user from another team or enterprise and accepts the bot's own workspace", () => {
    const bot = { teamId: "T1", enterpriseId: "E1" };
    expect(checkSlackIdentity("U1", human({ teamId: "T2", enterpriseId: "E1" }), [], bot)).toEqual({ ok: true, userId: "U1", email: "asker@example.com" });
    expect(checkSlackIdentity("U1", human({ teamId: "T1" }), [], bot)).toEqual({ ok: true, userId: "U1", email: "asker@example.com" });
    expect(checkSlackIdentity("U1", human({ teamId: "T2" }), [], bot)).toEqual({ ok: false, reason: "workspace" });
    expect(checkSlackIdentity("U1", human({ teamId: "T2", enterpriseId: "E2" }), [], bot)).toEqual({ ok: false, reason: "workspace" });
    expect(checkSlackIdentity("U1", human({ enterpriseId: "E2" }), [], bot)).toEqual({ ok: false, reason: "workspace" });
    // Without an enterprise on both sides, the team decides; missing ids on either side are not a mismatch.
    expect(checkSlackIdentity("U1", human({ teamId: "T2" }), [], { teamId: "T1" })).toEqual({ ok: false, reason: "workspace" });
    expect(checkSlackIdentity("U1", human({ teamId: "T1" }), [], { teamId: "T1" })).toEqual({ ok: true, userId: "U1", email: "asker@example.com" });
    expect(checkSlackIdentity("U1", human(), [], bot)).toEqual({ ok: true, userId: "U1", email: "asker@example.com" });
    expect(checkSlackIdentity("U1", human({ teamId: "T2" }), [], undefined)).toEqual({ ok: true, userId: "U1", email: "asker@example.com" });
  });

  it("refuses a missing or malformed email", () => {
    expect(checkSlackIdentity("U1", human({ email: undefined }), [])).toEqual({ ok: false, reason: "email_missing" });
    expect(checkSlackIdentity("U1", human({ email: "   " }), [])).toEqual({ ok: false, reason: "email_missing" });
    expect(checkSlackIdentity("U1", human({ email: "no-at-sign" }), [])).toEqual({ ok: false, reason: "email_invalid" });
    expect(checkSlackIdentity("U1", human({ email: "@example.com" }), [])).toEqual({ ok: false, reason: "email_invalid" });
    expect(checkSlackIdentity("U1", human({ email: "asker@" }), [])).toEqual({ ok: false, reason: "email_invalid" });
  });

  it("names the lookup failure distinctly and never throws", async () => {
    expect(await resolveRequesterIdentity(undefined, "U1", [])).toEqual({ ok: false, reason: "lookup_unavailable" });
    expect(await resolveRequesterIdentity({}, "U1", [])).toEqual({ ok: false, reason: "lookup_unavailable" });
    const failing = { userIdentity: vi.fn(async () => Promise.reject(new Error("rate limited"))) };
    expect(await resolveRequesterIdentity(failing, "U1", [])).toEqual({ ok: false, reason: "lookup_failed" });
    const ok = { userIdentity: vi.fn(async () => human()) };
    expect(await resolveRequesterIdentity(ok, "U1", ["example.com"])).toEqual({ ok: true, userId: "U1", email: "asker@example.com" });
    expect(ok.userIdentity).toHaveBeenCalledWith("U1");
    // The bot's workspace comes from the reader; a failure there is a lookup failure, not a pass.
    const wrongTeam = { userIdentity: vi.fn(async () => human({ teamId: "T2" })), botWorkspace: vi.fn(async () => ({ teamId: "T1" })) };
    expect(await resolveRequesterIdentity(wrongTeam, "U1", ["example.com"])).toEqual({ ok: false, reason: "workspace" });
    const workspaceFails = {
      userIdentity: vi.fn(async () => human()),
      botWorkspace: vi.fn(async () => {
        throw new Error("auth.test failed");
      }),
    };
    expect(await resolveRequesterIdentity(workspaceFails, "U1", ["example.com"])).toEqual({ ok: false, reason: "lookup_failed" });
  });

  it("uses a generic refusal that names neither the reason nor the email", () => {
    expect(REQUESTER_REFUSAL).toMatch(/couldn't verify/i);
    expect(REQUESTER_REFUSAL).not.toMatch(/@|example\.com|bot|domain|confirm/i);
  });
});

describe("SlackReader.userIdentity", () => {
  const reader = (user: unknown) => {
    const info = vi.fn(async () => ({ user }));
    const api = {
      conversations: { replies: vi.fn(), info: vi.fn() },
      users: { info },
      chat: { getPermalink: vi.fn() },
    } as unknown as SlackWebApi;
    return { r: createSlackReader(api), info };
  };

  it("maps Slack's profile and account flags, keeping an omitted confirmation flag absent", async () => {
    const { r, info } = reader({
      profile: { email: "Asker@Example.com" },
      is_bot: false,
      deleted: false,
      is_restricted: true,
      is_email_confirmed: false,
    });
    expect(await r.userIdentity!("U1")).toEqual({
      email: "Asker@Example.com",
      bot: false,
      deleted: false,
      guest: true,
      stranger: false,
      emailConfirmed: false,
    });
    expect(info).toHaveBeenCalledWith({ user: "U1" });

    const ultra = reader({ is_ultra_restricted: true, is_stranger: true, is_bot: true, deleted: true });
    expect(await ultra.r.userIdentity!("U2")).toEqual({
      bot: true,
      deleted: true,
      guest: true,
      stranger: true,
    });
  });

  it("maps team, enterprise and app-user fields when Slack sends them", async () => {
    const { r } = reader({ team_id: "T1", enterprise_id: "E1", is_app_user: true, profile: {} });
    expect(await r.userIdentity!("U1")).toMatchObject({ teamId: "T1", enterpriseId: "E1", appUser: true });
  });

  it("caches auth.test for the bot's workspace across lookups", async () => {
    const test = vi.fn(async () => ({ team_id: "T1", enterprise_id: "E9" }));
    const api = {
      conversations: { replies: vi.fn(), info: vi.fn() },
      users: { info: vi.fn(async () => ({ user: { team_id: "T2", profile: { email: "a@example.com" } } })) },
      auth: { test },
      chat: { getPermalink: vi.fn() },
    } as unknown as SlackWebApi;
    const r = createSlackReader(api);
    expect(test).not.toHaveBeenCalled();
    expect(await resolveRequesterIdentity(r, "U1", ["example.com"])).toEqual({ ok: false, reason: "workspace" });
    expect(await r.botWorkspace!()).toEqual({ teamId: "T1", enterpriseId: "E9" });
    expect(await r.botWorkspace!()).toEqual({ teamId: "T1", enterpriseId: "E9" });
    expect(test).toHaveBeenCalledTimes(1);
  });

  it("keeps the workspace unknown when auth.test is unavailable, and fails the lookup when it throws", async () => {
    const withoutAuth = reader({ team_id: "T2", profile: { email: "a@example.com" } });
    expect(await withoutAuth.r.botWorkspace!()).toBeUndefined();
    expect(await resolveRequesterIdentity(withoutAuth.r, "U1", ["example.com"])).toEqual({ ok: true, userId: "U1", email: "a@example.com" });

    const failingApi = {
      conversations: { replies: vi.fn(), info: vi.fn() },
      users: { info: vi.fn(async () => ({ user: { profile: { email: "a@example.com" } } })) },
      auth: { test: vi.fn(async () => Promise.reject(new Error("invalid_auth"))) },
      chat: { getPermalink: vi.fn() },
    } as unknown as SlackWebApi;
    expect(await resolveRequesterIdentity(createSlackReader(failingApi), "U1", ["example.com"])).toEqual({ ok: false, reason: "lookup_failed" });
  });

  it("recovers after a transient auth.test rejection while refusing the request that saw it", async () => {
    const test = vi
      .fn<() => Promise<{ team_id: string }>>()
      .mockRejectedValueOnce(new Error("rate_limited"))
      .mockResolvedValue({ team_id: "T1" });
    const api = {
      conversations: { replies: vi.fn(), info: vi.fn() },
      users: { info: vi.fn(async () => ({ user: { team_id: "T1", profile: { email: "a@example.com" } } })) },
      auth: { test },
      chat: { getPermalink: vi.fn() },
    } as unknown as SlackWebApi;
    const r = createSlackReader(api);
    expect(await resolveRequesterIdentity(r, "U1", ["example.com"])).toEqual({ ok: false, reason: "lookup_failed" });
    expect(await resolveRequesterIdentity(r, "U1", ["example.com"])).toEqual({ ok: true, userId: "U1", email: "a@example.com" });
    expect(await r.botWorkspace!()).toEqual({ teamId: "T1" });
    expect(test).toHaveBeenCalledTimes(2);
  });

  it("throws when Slack returns no profile for the user", async () => {
    const { r } = reader(undefined);
    await expect(r.userIdentity!("U9")).rejects.toThrow(/no profile/);
  });
});
