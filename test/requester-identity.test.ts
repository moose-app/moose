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

  it("throws when Slack returns no profile for the user", async () => {
    const { r } = reader(undefined);
    await expect(r.userIdentity!("U9")).rejects.toThrow(/no profile/);
  });
});
