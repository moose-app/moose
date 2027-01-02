import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, noteFailure, request } from "../web/api.js";

const answer = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status }));
const failure = async (fetch: ReturnType<typeof vi.fn>) => {
  vi.stubGlobal("fetch", fetch);
  return request("/api/v1/tasks/x/notes", { method: "POST" }).then(
    () => undefined,
    (err: unknown) => err as ApiError,
  );
};
afterEach(() => vi.unstubAllGlobals());

describe("what a failed note says", () => {
  it.each([400, 403, 404, 409, 429])("says a %i was not saved", async (status) => {
    const err = await failure(answer(status, { detail: { message: "no" } }));
    expect([err!.refused, noteFailure(err)]).toEqual([true, "Not saved: no."]);
  });

  it.each([
    ["a server error", answer(502, { detail: { message: "unavailable" } })],
    ["no answer", vi.fn(async () => Promise.reject(new Error("timeout")))],
    ["an answer that is no JSON", vi.fn(async () => new Response("cut off", { status: 200 }))],
  ])("does not claim that after %s", async (_what, fetch) => {
    const err = await failure(fetch);
    expect(err!.refused).toBe(false);
    expect(noteFailure(err)).toMatch(/may or may not have been saved.*Check the record/);
  });

  it("goes to the SSO on 401, to come back to the page", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { pathname: "/tasks/x", search: "?a=1", assign });
    await failure(answer(401, {}));
    expect(assign).toHaveBeenCalledWith("/auth/login?next=%2Ftasks%2Fx%3Fa%3D1");
  });
});
