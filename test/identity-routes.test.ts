import type { Logger } from "pino";
import { describe, expect, it } from "vitest";
import { Router } from "../src/router/index.js";
import { buildRoutes } from "../src/router/registry.js";
import { PURGE_BATCH } from "../src/sessions/pg.js";
import { startRetention } from "../src/sessions/retention.js";
import { IdentityCommands, parseIdentityCommand } from "../src/identity/commands.js";
import { DEFAULT_TRIGGERS, identityRoute, trigger, type RouteContext } from "../src/router/routes.js";
import { mayQuote, type Audience } from "../src/sessions/visibility.js";
import type { Task } from "../src/task.js";
import { MemoryDatabase } from "./doubles/store.js";

const context: RouteContext = { channel: "C1", dm: false, user: "U1", messages: [], files: 0, triageChannel: false, boundTriage: false, alertRoot: false };
const notifier = { reply: async () => {}, react: async () => {} };

const log = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as unknown as Logger;

it("routes a command through the registry to the hooks, and purges in batches until done", async () => {
  const seen: unknown[] = [];
  const router = new Router({
    botName: "bot",
    notifier: { ...notifier, reply: async (_t, text) => void seen.push(text) },
    log,
    routes: buildRoutes({
      cfg: { routes: {} },
      skills: [],
      context: () => undefined,
      notifier: { ...notifier, reply: async (_t, text) => void seen.push(text) },
      log,
      identity: () => ({ run: async (text, user, _slack, dm) => `${text} ${user} ${dm}` }),
    }),
  });
  await router.handle({ id: "e", source: "slack", actor: { id: "U1" }, text: "identity whoami", dm: true, reply: { kind: "slack", channel: "D1" } });
  expect(seen).toEqual(["identity whoami U1 true"]);

  const batches = [PURGE_BATCH, PURGE_BATCH, 3];
  const retention = startRetention(new MemoryDatabase(), log, { purge: async () => batches.shift() ?? 0 });
  await expect.poll(() => batches.length).toBe(0);
  retention.stop();
});

describe("identity route", () => {
  it("exists only with the commands, and is never the model's choice", () => {
    expect(identityRoute(() => undefined, undefined, notifier).available(context)).toBe(false);
    const route = identityRoute(() => ({ run: async () => "" }), undefined, notifier);
    expect([route.available(context), route.offered!(context)]).toEqual([true, false]);
  });

  it("is triggered by its commands only", () => {
    const matches = (text: string) => DEFAULT_TRIGGERS.identity!.some((t) => trigger(t).test(text));
    for (const text of ["identity whoami", "identity link", "identity link gitlab kim kim@example.com", "identity unlink <@U12>"]) expect(matches(text), text).toBe(true);
    for (const text of ["who owns the identity service?", "identity provider link is down"]) expect(matches(text), text).toBe(false);
  });

  it("answers the sender alone in a channel", async () => {
    const sent: unknown[] = [];
    const route = identityRoute(() => ({ run: async () => "secret" }), undefined, {
      ...notifier,
      reply: async () => void sent.push("reply"),
      ephemeral: async (target, user, text) => void sent.push([target, user, text]),
    });
    const task: Task = { id: "e", source: "slack", actor: { id: "U1" }, text: "identity link", reply: { kind: "slack", channel: "C1", threadTs: "1.1" } };
    await route.run(task, context);
    expect(sent).toEqual([[{ kind: "slack", channel: "C1" }, "U1", "secret"]]);
  });

  it("takes only a Slack user id for a Slack account", () => {
    expect(parseIdentityCommand("identity link slack u0123abcd kim@example.com")).toMatchObject({ account: { account: "U0123ABCD" } });
    for (const name of ["kim", "wang", "ulrichson"]) expect(parseIdentityCommand(`identity link slack ${name} kim@example.com`), name).toBeUndefined();
    expect(parseIdentityCommand("identity unlink slack &lt;@U12&gt;")).toBeUndefined();
  });

  it("reads the commands as Slack writes them", () => {
    expect(parseIdentityCommand("identity link <@U12|kim> <mailto:Kim@example.com|Kim@example.com>")).toEqual({
      kind: "admin-link",
      account: { platform: "slack", account: "U12" },
      email: "kim@example.com",
    });
    expect(parseIdentityCommand("identity unlink gitlab <http://git.example.com/kim|git.example.com/kim>.")).toEqual({
      kind: "unlink",
      account: { platform: "gitlab", account: "git.example.com/kim" },
    });
    expect(parseIdentityCommand("identity link kim@example.com")).toBeUndefined();
  });

  it("says so when the database is down", async () => {
    const db = new MemoryDatabase();
    db.down = true;
    const commands = new IdentityCommands({ db, cfg: { admins: [], emailDomains: [] }, log: { info: () => {}, error: () => {} } });
    const slack = { userIdentity: async () => ({ bot: false, deleted: false, guest: false, stranger: false }) };
    expect(await commands.run("identity whoami", "U1", slack, true)).toContain("can't reach the database");
  });
});

describe("mayQuote", () => {
  const places: Record<string, Audience> = {
    public: { kind: "public" },
    org: { kind: "org" },
    private: { kind: "place", place: "slack:T:C1" },
    other: { kind: "place", place: "slack:T:C2" },
    shared: { kind: "place", place: "slack:T:C3", external: true },
  };
  it("never widens the audience", () => {
    const allowed = Object.entries(places).flatMap(([from, a]) =>
      Object.entries(places)
        .filter(([, b]) => mayQuote(a, b))
        .map(([to]) => `${from}>${to}`),
    );
    expect(allowed.filter((p) => !p.startsWith("public>")).sort()).toEqual(["org>org", "org>other", "org>private", "other>other", "private>private", "shared>shared"]);
    expect(allowed.filter((p) => p.startsWith("public>"))).toHaveLength(5);
  });
});

describe("retention's stop", () => {
  it("resolves once the pass under way has ended", async () => {
    let end!: () => void;
    const pass = new Promise<number>((resolve) => (end = () => resolve(0)));
    let stopped = false;
    const done = startRetention(new MemoryDatabase(), log, { purge: () => pass })
      .stop()
      .then(() => (stopped = true));
    await new Promise((r) => setImmediate(r));
    expect(stopped).toBe(false);
    end();
    await done;
  });
});
