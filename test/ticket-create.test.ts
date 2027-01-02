import { pino } from "pino";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config/index.js";
import { HttpJiraClient, JiraError, jqlText, markdownToAdf, markdownToWiki, type JiraClient, type NewIssue } from "../src/integrations/jira.js";
import type { LlmClient } from "../src/llm/client.js";
import type { SlackMessage, SlackReader } from "../src/integrations/slack.js";
import { DEFAULT_TRIGGERS, trigger } from "../src/router/routes.js";
import { skillsFor } from "../src/skills/registry.js";
import { MemoryDraftStore, RedisDraftStore, type TicketDraft } from "../src/skills/ticket-create/drafts.js";
import { capDescription, createTicketCreate, type TicketDeps } from "../src/skills/ticket-create/index.js";
import type { SkillContext } from "../src/skills/types.js";
import type { Notifier, Task } from "../src/task.js";
import { WriteRefused } from "../src/write-controls/gate.js";

const log = pino({ level: "silent" });
// Built at run time so the source holds no secret-shaped literal (the gitleaks hook).
const FAKE = ["abcd1234", "efgh5678", "ijkl"].join("");
const FAKE_PW = ["hunter", "2hunter2"].join("");
const goodDraft = {
  ticket: true,
  reason: "",
  type: "task",
  project: "SRE",
  label: "obs-operation",
  search: "onboard cluster",
  summary: "Onboard test cluster to staging.",
  description: "## Goal\nOnboard it.\n\n## Acceptance criteria\n- Logs appear.",
};

function fakes(o: { draft?: object; jira?: Partial<JiraClient>; deps?: Partial<TicketDeps>; messages?: SlackMessage[]; kind?: "public" | "private" | "dm" | "unknown"; allowPrivate?: boolean } = {}) {
  const sent: { text: string; blocks?: unknown[] }[] = [];
  const hidden: string[] = [];
  const notifier: Notifier = {
    reply: vi.fn(async (_t, text, blocks) => void sent.push({ text, blocks })),
    ephemeral: vi.fn(async (_t, _u, text) => void hidden.push(text)),
    react: vi.fn(),
  };
  const messages = o.messages ?? [
    { ts: "100", userId: "U1", userName: "Ann", text: `please onboard the cluster, token=${FAKE}`, files: [], bot: false },
    { ts: "102", userId: "U1", userName: "Ann", text: "<trigger>", files: [], bot: false },
  ];
  const slack: SlackReader = {
    thread: vi.fn(async () => messages),
    permalink: vi.fn(async (_c: string, ts: string) => `https://slack.test/p/${ts}`),
    channel: vi.fn(async () => ({ id: "C1", name: "ops", kind: o.kind ?? ("public" as const) })),
    userName: vi.fn(async (id) => (id === "U1" ? "Ann" : id)),
    download: vi.fn(async () => Buffer.alloc(0)),
  };
  const llm: LlmClient = {
    chat: vi.fn(async () => ({ text: JSON.stringify(o.draft ?? goodDraft), usage: { promptTokens: 1, completionTokens: 1 } })),
  };
  const created: NewIssue[] = [];
  const jira: JiraClient = {
    findOpen: vi.fn(async () => []),
    create: vi.fn(async (i) => (created.push(i), { key: "SRE-7", summary: i.summary, status: "", url: "https://jira.test/browse/SRE-7" })),
    ...o.jira,
  };
  const tickets: TicketDeps = {
    jira,
    drafts: new MemoryDraftStore(),
    projects: ["SRE", "OPS"],
    issueTypes: { task: "Task", story: "Story", bug: "Bug" },
    labels: { "obs-operation": "onboarding targets" },
    createdBy: "requester",
    maxDuplicates: 3,
    ...o.deps,
  };
  const ctx = { notifier, slack, llm, log, botName: "moose", maxInputTokens: 60000, charsPerToken: 4, tickets, allowPrivateChannels: o.allowPrivate ?? false } as unknown as SkillContext;
  return { sent, hidden, ctx, llm, jira, created, tickets };
}
const task = (over: Partial<Task> = {}): Task => ({
  id: "e1",
  source: "slack",
  actor: { id: "U1" },
  text: "建单",
  reply: { kind: "slack", channel: "C1", threadTs: "100" },
  triggerTs: "102",
  thread: { ts: "100" },
  ...over,
});
const draftId = (f: ReturnType<typeof fakes>) => {
  const actions = (f.sent[0]!.blocks as { type: string; elements?: { value: string }[] }[]).find((b) => b.type === "actions")!;
  return actions.elements![0]!.value;
};

describe("ticket-create: drafting", () => {
  it("drafts from the thread, redacts secrets, writes nothing to Jira and shows Create/Cancel", async () => {
    const f = fakes();
    await createTicketCreate().run(task(), f.ctx);
    const prompt = JSON.stringify(vi.mocked(f.llm.chat).mock.calls[0]![0]);
    expect(prompt).not.toContain(FAKE);
    expect(prompt).not.toContain("<trigger>");
    expect(f.created).toHaveLength(0);
    const blocks = JSON.stringify(f.sent[0]!.blocks);
    expect(blocks).toContain("Onboard test cluster to staging"); // trailing period stripped
    expect(blocks).not.toContain('staging."');
    expect(blocks).toContain("ticket-create:create");
    expect(blocks).toContain("ticket-create:cancel");
    expect(blocks).toContain("Nothing is in Jira yet");
  });

  it("lets configuration decide: unknown project and label never reach the draft", async () => {
    const f = fakes({ draft: { ...goodDraft, project: "SECRET", label: "made-up", type: "bug" } });
    await createTicketCreate().run(task(), f.ctx);
    const d = (await f.tickets.drafts.peek(draftId(f)))!;
    expect(d).toMatchObject({ project: "SRE", type: "Bug", labels: [], requester: "U1", channel: "C1", threadTs: "100" });
    expect(d.description).toContain("[Slack thread](https://slack.test/p/100)");
    expect(d.description).toContain("request of Ann");
  });

  it("redacts secrets the model repeats in the draft", async () => {
    const f = fakes({ draft: { ...goodDraft, description: `## Goal\nUse password=${FAKE_PW} to log in.` } });
    await createTicketCreate().run(task(), f.ctx);
    const d = (await f.tickets.drafts.peek(draftId(f)))!;
    expect(d.description).not.toContain(FAKE_PW);
  });

  it("lists open duplicates and offers Create anyway; a failed check says so", async () => {
    const dup = { key: "SRE-3", summary: "Onboard cluster", status: "In Progress", url: "https://jira.test/browse/SRE-3" };
    const a = fakes({ jira: { findOpen: vi.fn(async () => [dup]) } });
    await createTicketCreate().run(task(), a.ctx);
    expect(JSON.stringify(a.sent[0]!.blocks)).toContain("SRE-3");
    expect(JSON.stringify(a.sent[0]!.blocks)).toContain("Create anyway");

    const b = fakes({
      jira: {
        findOpen: vi.fn(async () => {
          throw new JiraError("down");
        }),
      },
    });
    await createTicketCreate().run(task(), b.ctx);
    expect(JSON.stringify(b.sent[0]!.blocks)).toContain("duplicate check failed");
  });

  it("asks the model's question when there is no work to ticket, and says so without Jira or a thread", async () => {
    const f = fakes({ draft: { ticket: false, reason: "What should the ticket cover?" } });
    await createTicketCreate().run(task(), f.ctx);
    expect(f.sent[0]!.text).toBe("What should the ticket cover?");
    expect(f.sent[0]!.blocks).toBeUndefined();

    const g = fakes();
    await createTicketCreate().run(task({ thread: undefined }), g.ctx);
    expect(g.sent[0]!.text).toContain("*thread*");
    const h = fakes();
    await createTicketCreate().run(task(), { ...h.ctx, tickets: undefined });
    expect(h.sent[0]!.text).toContain("not configured");
  });
});

describe("ticket-create: secrets", () => {
  it("keeps a secret of the request from the model, and one of the draft out of the card and Jira", async () => {
    const canary = `glpat-${"c4n4".repeat(6)}`;
    const f = fakes({ draft: { ...goodDraft, summary: `Rotate ${canary}`, description: `## Goal\nRotate ${canary}` } });
    await createTicketCreate().run(task({ text: `create a ticket ${canary}` }), f.ctx);
    const prompt = JSON.stringify(vi.mocked(f.llm.chat).mock.calls);
    expect(prompt).toContain("create a ticket [REDACTED]");
    expect(prompt).not.toContain(canary);
    const draft = await f.tickets.drafts.take(draftId(f));
    const out = JSON.stringify([f.sent, f.hidden, draft, vi.mocked(f.jira.findOpen).mock.calls]);
    expect(out).toContain("Rotate [REDACTED]");
    expect(out).not.toContain(canary);
  });
});

describe("ticket-create: buttons", () => {
  const click = (f: ReturnType<typeof fakes>, id: string, action: "create" | "cancel", actor = "U1") =>
    createTicketCreate().onAction!({ id: action, value: id, actor: { id: actor }, channel: "C1" }, f.ctx);

  it("creates once: the second click finds the draft used", async () => {
    const f = fakes();
    await createTicketCreate().run(task(), f.ctx);
    const id = draftId(f);
    const [a, b] = await Promise.all([click(f, id, "create"), click(f, id, "create")]);
    expect(f.created).toHaveLength(1);
    expect(f.created[0]).toMatchObject({ project: "SRE", type: "Task", labels: ["obs-operation"], summary: "Onboard test cluster to staging" });
    expect([a, b].filter((t) => t?.includes("SRE-7"))).toHaveLength(1);
    // the link is posted in the thread (draft message is sent[0])
    expect(f.sent).toHaveLength(2);
    expect(f.sent[1]!.text).toBe("Created SRE-7: https://jira.test/browse/SRE-7");
    expect(JSON.stringify(f.sent[1]!.blocks)).toContain("https://jira.test/browse/SRE-7|SRE-7");
    expect(vi.mocked(f.ctx.notifier.reply).mock.calls[1]![0]).toEqual({ kind: "slack", channel: "C1", threadTs: "100" });
    expect([a, b].filter((t) => t?.includes("already used"))).toHaveLength(1);
  });

  it("only the requester may click by default, without consuming the draft", async () => {
    const f = fakes();
    await createTicketCreate().run(task(), f.ctx);
    const id = draftId(f);
    expect(await click(f, id, "create", "U9")).toBeUndefined();
    expect(f.hidden[0]).toContain("<@U1>");
    expect(f.created).toHaveLength(0);
    expect(await click(f, id, "create", "U1")).toContain("SRE-7");

    const g = fakes({ deps: { createdBy: "channel" } });
    await createTicketCreate().run(task(), g.ctx);
    expect(await click(g, draftId(g), "create", "U9")).toContain("SRE-7");
  });

  it("cancel creates nothing; a Jira failure keeps the draft for another try", async () => {
    const f = fakes();
    await createTicketCreate().run(task(), f.ctx);
    expect(await click(f, draftId(f), "cancel")).toContain("Nothing was created");
    expect(f.created).toHaveLength(0);
    expect(await click(f, draftId(f), "create")).toContain("expired or was already used");

    let fail = true;
    const g = fakes({
      jira: {
        create: vi.fn(async (i) => {
          if (fail) throw new JiraError("Jira answered 400: labels: bad", 400);
          return { key: "SRE-8", summary: i.summary, status: "", url: "u" };
        }),
      },
    });
    await createTicketCreate().run(task(), g.ctx);
    const id = draftId(g);
    expect(await click(g, id, "create")).toBeUndefined();
    expect(g.hidden[0]).toContain("labels: bad");
    fail = false;
    expect(await click(g, id, "create")).toContain("SRE-8");
  });
});

describe("jira client", () => {
  const res = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

  it("cloud: Basic auth, v3 ADF, the /search/jql endpoint", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const f = vi.fn(
      async (url: string, init: RequestInit) => (
        calls.push({ url, init }),
        url.includes("/search") ? res({ issues: [{ key: "SRE-1", fields: { summary: "S", status: { name: "To Do" } } }] }) : res({ key: "SRE-2" })
      ),
    ) as unknown as typeof fetch;
    const c = new HttpJiraClient({ baseUrl: "https://jira.test/", flavor: "cloud", email: "bot@example.com", token: "tok" }, f);
    expect(await c.findOpen("SRE", 'say "hi" -x', 3)).toEqual([{ key: "SRE-1", summary: "S", status: "To Do", url: "https://jira.test/browse/SRE-1" }]);
    expect(calls[0]!.url).toContain("/rest/api/3/search/jql?");
    expect(decodeURIComponent(calls[0]!.url)).toContain('project = "SRE" AND statusCategory != Done AND text ~ "say hi x"');
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe(`Basic ${Buffer.from("bot@example.com:tok").toString("base64")}`);
    const made = await c.create({ project: "SRE", type: "Task", summary: "S", description: "## Goal\n- a", labels: ["l"] });
    expect(made.url).toBe("https://jira.test/browse/SRE-2");
    const body = JSON.parse(calls[1]!.init.body as string);
    expect(body.fields).toMatchObject({ project: { key: "SRE" }, issuetype: { name: "Task" }, labels: ["l"] });
    expect(body.fields.description.type).toBe("doc");
  });

  it("keeps a secret that Jira or a proxy echoes out of the error", async () => {
    const canary = `glpat-${"c4n4".repeat(6)}`;
    const f = (async () => new Response(JSON.stringify({ errorMessages: [`rejected ${canary}`] }), { status: 400 })) as unknown as typeof fetch;
    const c = new HttpJiraClient({ baseUrl: "https://jira.test", flavor: "datacenter", token: "secret-pat" }, f);
    const err = await c.create({ project: "SRE", type: "Task", summary: "S", description: "d", labels: [] }).catch((e: unknown) => e as Error);
    expect((err as Error).message).toContain("rejected [REDACTED]");
    expect((err as Error).message).not.toContain(canary);
  });

  it("data center: Bearer token, v2, wiki markup; errors carry Jira's reason and no token", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const f = vi.fn(async (url: string, init: RequestInit) => (calls.push({ url, init }), res({ errors: { labels: "no spaces" } }, 400))) as unknown as typeof fetch;
    const c = new HttpJiraClient({ baseUrl: "https://jira.test", flavor: "datacenter", token: "secret-pat" }, f);
    const err = await c.create({ project: "OPS", type: "Bug", summary: "S", description: "## H\n- x", labels: [] }).catch((e) => e as JiraError);
    expect(err).toBeInstanceOf(JiraError);
    expect((err as JiraError).status).toBe(400);
    expect((err as JiraError).message).toContain("labels: no spaces");
    expect((err as JiraError).message).not.toContain("secret-pat");
    expect(calls[0]!.url).toBe("https://jira.test/rest/api/2/issue");
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe("Bearer secret-pat");
    expect(JSON.parse(calls[0]!.init.body as string).fields.description).toBe("h2. H\n* x");
  });

  it("converts the Markdown subset", () => {
    const adf = markdownToAdf("## Goal\ntext with `code` and [a](https://x.test)\n\n- one\n- two\n\n1. s\n\n```\nls\n```");
    expect((adf.content as { type: string }[]).map((n) => n.type)).toEqual(["heading", "paragraph", "bulletList", "orderedList", "codeBlock"]);
    expect(markdownToWiki("```\nls\n```\n[a](https://x.test) `c`")).toBe("{code}\nls\n{code}\n[a|https://x.test] {{c}}");
    expect(jqlText('a" OR project = X -b')).toBe("a OR project = X b");
  });
});

describe("jira config", () => {
  const base = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y" };
  const load = (env: Record<string, string>, yaml: string) => loadConfig({ ...base, MOOSE_CONFIG: "f", ...env }, () => yaml);

  it("is off without baseUrl and needs its secrets with one", () => {
    expect(loadConfig(base, () => "").secrets.jira).toBeUndefined();
    const yaml = "jira:\n  baseUrl: https://jira.example.com\n";
    expect(() => load({}, yaml)).toThrow(/JIRA_EMAIL/);
    expect(load({ JIRA_EMAIL: "bot@example.com", JIRA_API_TOKEN: "t" }, yaml).secrets.jira).toEqual({ email: "bot@example.com", token: "t" });
    const dc = load({ JIRA_API_TOKEN: "t" }, `${yaml}  flavor: datacenter\n`);
    expect(dc.secrets.jira).toEqual({ token: "t" });
    expect(dc.jira.projects).toEqual(["SRE"]);
  });

  it("rejects a label with whitespace, which Jira would refuse at every Create", () => {
    expect(() => load({}, 'jira:\n  labels: { "tech debt": "x" }\n')).toThrow(/whitespace/);
    expect(load({}, "jira:\n  labels: { tech-debt: x }\n").jira.labels).toEqual({ "tech-debt": "x" });
  });

  it("registers ticket-create only with jira.baseUrl, so its triggers claim nothing without Jira", () => {
    const names = (yaml: string, env: Record<string, string> = {}) => skillsFor(load(env, yaml)).map((s) => s.name);
    expect(names("")).not.toContain("ticket-create");
    expect(names("skills:\n  disabled: [kb-ask]\n")).toEqual(["kb-collect", "kb-files"]);
    const on = "jira:\n  baseUrl: https://jira.example.com\n";
    expect(names(on, { JIRA_EMAIL: "b@example.com", JIRA_API_TOKEN: "t" })).toContain("ticket-create");
    expect(names(`${on}skills:\n  disabled: [ticket-create]\n`, { JIRA_EMAIL: "b@example.com", JIRA_API_TOKEN: "t" })).not.toContain("ticket-create");
  });

  it("rejects a project that is not a key", () => {
    expect(() => load({}, "jira:\n  projects: [sre]\n")).toThrow(/project key/);
  });
});

describe("ticket-create: channel policy", () => {
  it("refuses DMs and channels it can't see, and private channels unless enabled", async () => {
    for (const kind of ["dm", "unknown"] as const) {
      const f = fakes({ kind });
      await createTicketCreate().run(task(), f.ctx);
      expect(vi.mocked(f.llm.chat)).not.toHaveBeenCalled();
      expect(f.sent[0]!.blocks).toBeUndefined();
    }
    // Private channels off: an unseen channel is told the public-only rule, not to add scopes that would not help.
    const u = fakes({ kind: "unknown" });
    await createTicketCreate().run(task(), u.ctx);
    expect(u.sent[0]!.text).toContain("make tickets from threads from *public* channels");
    expect(u.sent[0]!.text).not.toContain("groups:read");
    const p = fakes({ kind: "private" });
    await createTicketCreate().run(task(), p.ctx);
    expect(p.sent[0]!.text).toContain("public");
    expect(vi.mocked(p.llm.chat)).not.toHaveBeenCalled();

    const ok = fakes({ kind: "private", allowPrivate: true });
    await createTicketCreate().run(task(), ok.ctx);
    expect(JSON.stringify(ok.sent[0]!.blocks)).toContain("private channel");
  });
});

describe("ticket-create: review fixes", () => {
  it("does not take inherited names as labels", async () => {
    for (const label of ["constructor", "toString", "__proto__"]) {
      const f = fakes({ draft: { ...goodDraft, label } });
      await createTicketCreate().run(task(), f.ctx);
      expect((await f.tickets.drafts.peek(draftId(f)))!.labels).toEqual([]);
    }
  });

  it("caps the description so the preview shows all of it", async () => {
    const f = fakes({ draft: { ...goodDraft, description: `## Goal\n${"word ".repeat(2000)}` } });
    await createTicketCreate().run(task(), f.ctx);
    const d = (await f.tickets.drafts.peek(draftId(f)))!;
    expect(d.description.length).toBeLessThan(2300);
    expect(JSON.stringify(f.sent[0]!.blocks)).not.toContain("not shown here");
  });

  it("restores the draft only after a refusal; after a timeout or 5xx the ticket may exist", async () => {
    const click = (f: ReturnType<typeof fakes>, id: string) => createTicketCreate().onAction!({ id: "create", value: id, actor: { id: "U1" }, channel: "C1" }, f.ctx);
    for (const [err, kept] of [
      [new JiraError("Jira is unreachable: timeout"), false],
      [new JiraError("Jira answered 503: x", 503), false],
      [new JiraError("Jira answered 400: x", 400), true],
    ] as const) {
      const f = fakes({
        jira: {
          create: vi.fn(async () => {
            throw err;
          }),
        },
      });
      await createTicketCreate().run(task(), f.ctx);
      const id = draftId(f);
      expect(await click(f, id)).toBeUndefined();
      expect(!!(await f.tickets.drafts.peek(id))).toBe(kept);
      expect(f.hidden[0]).toContain(kept ? "still there" : "may exist");
    }
  });

  it("a failed thread reply after creating does not turn into an error", async () => {
    const f = fakes();
    await createTicketCreate().run(task(), f.ctx);
    vi.mocked(f.ctx.notifier.reply).mockRejectedValueOnce(new Error("slack down"));
    const t = await createTicketCreate().onAction!({ id: "create", value: draftId(f), actor: { id: "U1" }, channel: "C1" }, f.ctx);
    expect(t).toContain("SRE-7");
  });
});

describe("ticket-create: triggers", () => {
  const matches = (text: string) => DEFAULT_TRIGGERS["ticket-create"]!.some((s) => trigger(s).test(text));
  it("claims the plain requests in English and Chinese, and not other requests", () => {
    for (const t of ["建单", "建单!", "提单", "建个jira", "建一个工单", "create a ticket", "Create a Jira ticket for this.", "open a task", "file a ticket from this thread"]) {
      expect(matches(t), t).toBe(true);
    }
    for (const t of ["record this", "triage", "what is a ticket", "create a ticket system design doc"]) expect(matches(t), t).toBe(false);
  });
});

describe("RedisDraftStore", () => {
  const draft: TicketDraft = { requester: "U1", channel: "C1", threadTs: "1", project: "SRE", type: "Task", summary: "s", description: "d", labels: [] };
  const fakeRedis = (fail = false) => {
    const m = new Map<string, string>();
    const boom = () => {
      if (fail) throw new Error("down");
    };
    return {
      m,
      client: {
        set: vi.fn(async (k: string, v: string) => {
          boom();
          m.set(k, v);
          return "OK";
        }),
        get: vi.fn(async (k: string) => {
          boom();
          return m.get(k) ?? null;
        }),
        getdel: vi.fn(async (k: string) => {
          boom();
          const v = m.get(k) ?? null;
          m.delete(k);
          return v;
        }),
      },
    };
  };

  it("is single-use through GETDEL and expires with the key's TTL", async () => {
    const r = fakeRedis();
    const s = new RedisDraftStore(r.client as never, { warn: vi.fn() });
    await s.put("a", draft);
    expect(r.client.set).toHaveBeenCalledWith("ticket:draft:a", expect.any(String), "EX", 24 * 3600);
    expect(await s.peek("a")).toEqual(draft);
    expect(await s.take("a")).toEqual(draft);
    expect(await s.take("a")).toBeUndefined();
  });

  it("keeps a draft this Pod's own when Redis failed at put, and still finds it once Redis is back", async () => {
    const r = fakeRedis(true);
    const warn = vi.fn();
    const s = new RedisDraftStore(r.client as never, { warn });
    await s.put("a", draft);
    expect(warn).toHaveBeenCalled();
    expect(await s.peek("a")).toEqual(draft); // Redis still down
    const back = fakeRedis();
    const s2 = new RedisDraftStore(back.client as never, { warn });
    (s2 as unknown as { local: MemoryDraftStore }).local = (s as unknown as { local: MemoryDraftStore }).local;
    expect(await s2.peek("a")).toEqual(draft); // Redis healthy but without the key
    expect(await s2.take("a")).toEqual(draft);
    expect(await s2.take("a")).toBeUndefined();
  });
});

describe("markdown conversion edge cases", () => {
  it("never produces an empty text node, and skips empty headings and bullets", () => {
    const adf = markdownToAdf("## \n- \n## Goal\n- real\n\n`a`");
    const walk = (n: unknown): unknown[] => (Array.isArray(n) ? n.flatMap(walk) : n && typeof n === "object" ? [n, ...Object.values(n).flatMap(walk)] : []);
    const texts = walk(adf).filter((n) => (n as { type?: string }).type === "text") as { text: string }[];
    expect(texts.length).toBeGreaterThan(0);
    expect(texts.every((t) => t.text.length > 0)).toBe(true);
    expect((adf.content as { type: string }[]).map((n) => n.type)).toEqual(["heading", "bulletList", "paragraph"]);
  });
});

describe("capDescription", () => {
  it("cuts at a line end and closes a fence the cut left open", () => {
    const text = `## Goal\nx\n\n\`\`\`\n${"log line\n".repeat(50)}\`\`\`\n- after`;
    const out = capDescription(text, 120);
    expect(out.length).toBeLessThanOrEqual(124);
    expect(out.match(/^```/gm)!.length % 2).toBe(0);
    expect(out.endsWith("\n```")).toBe(true);
    expect(capDescription("short", 120)).toBe("short");
    // no line break in the first `max` characters: cut where it is, never dropped
    expect(capDescription("x".repeat(2500), 2000)).toBe("x".repeat(2000));
    // a stray opening fence in a text that needs no cut is closed too
    expect(capDescription("## Goal\n```\ncode", 2000)).toBe("## Goal\n```\ncode\n```");
    expect(capDescription("```\na\n```", 2000)).toBe("```\na\n```");
    // the footer after a capped description is not inside a code block
    const adf = markdownToAdf(`${out}\n\nCreated from a [Slack thread](https://slack.test/p/1).`);
    const last = (adf.content as { type: string }[]).at(-1)!;
    expect(last.type).toBe("paragraph");
  });
});

describe("ticket-create under a stop", () => {
  it("keeps the draft for after the resume", async () => {
    let stopped = true;
    const create = vi.fn(async (i: NewIssue) => {
      if (stopped) throw new WriteRefused("stopped: writes, everything");
      return { key: "SRE-7", summary: i.summary, status: "", url: "https://jira.test/browse/SRE-7" };
    });
    const f = fakes({ jira: { create } });
    const error = vi.fn();
    const info = vi.fn();
    f.ctx.log = { ...f.ctx.log, error, info, warn: vi.fn() } as unknown as SkillContext["log"];
    await createTicketCreate().run(task(), f.ctx);
    const click = () => createTicketCreate().onAction!({ id: "create", value: draftId(f), actor: { id: "U1" }, channel: "C1" }, f.ctx);
    expect(await click()).toBeUndefined();
    expect(f.hidden[0]).toMatch(/I did not write that: stopped.*still there/);
    expect(error).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith(expect.anything(), "ticket creation refused");
    stopped = false;
    expect(await click()).toContain("SRE-7");
  });

  it("keeps an unreadable control store at error", async () => {
    const refused = new WriteRefused("I cannot check whether writes are stopped", undefined, "unavailable");
    const f = fakes({ jira: { create: vi.fn(async () => Promise.reject(refused)) } });
    const error = vi.fn();
    f.ctx.log = { info: vi.fn(), warn: vi.fn(), error } as unknown as SkillContext["log"];
    await createTicketCreate().run(task(), f.ctx);
    await createTicketCreate().onAction!({ id: "create", value: draftId(f), actor: { id: "U1" }, channel: "C1" }, f.ctx);
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ err: refused }), "ticket creation failed");
    expect(f.hidden[0]).toContain("still there");
  });
});
