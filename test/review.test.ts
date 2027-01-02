import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { reviewHost, reviewHostSchema } from "../runner/review.js";
import { reviewIssues, reviewSchema } from "../src/config/review.js";
import { parseMention } from "../src/entries/gitlab-mention.js";
import { jobDoneHandler } from "../src/job-queue/done.js";
import type { ClaimedJob } from "../src/job-queue/protocol.js";
import { marker, gitlabReplySender } from "../src/replies/gitlab.js";
import { anchor, contains, parseDiffs, position, suggestion } from "../src/review/diff.js";
import { safe, sameOpinion } from "../src/review/index.js";
import type { StoredFinding } from "../src/review/store.js";
import type { Reply } from "../src/store/replies.js";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

const diff = "@@ -1,3 +1,4 @@\n a = 1\n-b = 2\n+b = compute(a)\n+c = b / 0\n d = 4\n";
const file = parseDiffs([{ old_path: "app.py", new_path: "app.py", diff }]).get("app.py")!;

describe("a diff", () => {
  it("anchors on an added line in the range, else any line of the diff, else none", () => {
    expect(anchor(file, 1, 3)).toEqual({ line: 2, code: "a = 1\nb = compute(a)\nc = b / 0" });
    expect(anchor(file, 4, 9)).toEqual({ line: 4, code: "d = 4" });
    expect(anchor(file, 20, 22)).toBeUndefined();
  });

  it("gives an unchanged line its old number too", () => {
    const refs = { base_sha: "b", start_sha: "s", head_sha: "h" };
    expect(position(file, 4, refs)).toMatchObject({ new_line: 4, old_line: 3 });
    expect(position(file, 2, refs)).not.toHaveProperty("old_line");
  });

  it("suggests only over exactly the code the model quoted", () => {
    const at = { line: 2, start: 2, end: 3, existing: "b = compute(a)\nc = b / 0\n", improved: "b = compute(a)\nc = b\n" };
    expect(suggestion(file, at)).toBe("```suggestion:-0+1\nb = compute(a)\nc = b\n```");
    for (const existing of ["b = compute(a)\nc = b/0", " b = compute(a)\nc = b / 0", "b = compute(a)"]) expect(suggestion(file, { ...at, existing }), existing).toBeUndefined();
    // Past the diff, and a change that changes nothing.
    expect(suggestion(file, { ...at, end: 9 })).toBeUndefined();
    expect(suggestion(file, { ...at, improved: at.existing })).toBeUndefined();
    // Neither a fence that could end the block early, nor a line GitLab might take for a quick action.
    for (const improved of ["```\n/approve\n```", "x = 1\n~~~", "b = compute(a)\n  /merge"]) expect(suggestion(file, { ...at, improved }), improved).toBeUndefined();
    expect(suggestion(file, { ...at, improved: "c = b  <!-- moose_reply:ab -->" })).toBeUndefined();
    expect(suggestion(file, { ...at, improved: "// b = compute(a)\nc = b" })).toBeDefined();
  });

  it("finds a block whatever its indentation", () => {
    expect(contains("x\n    c = b / 0\ny\n", "c = b / 0")).toBe(true);
    expect(contains("x\nc = b\ny\n", "c = b / 0")).toBe(false);
  });
});

describe("findings", () => {
  const old: StoredFinding = {
    id: "1",
    path: "app.py",
    line: 3,
    header: "Division by zero",
    content: "",
    code: "result = total / 0",
    sha: "a".repeat(40),
    confidence: 9,
    state: "posted",
    verdict: null,
  };
  it("are one opinion by their code and header, or by header once the lines are gone", () => {
    expect(sameOpinion({ path: "app.py", header: "division by zero", line: 8, code: "  result = total / 0" }, old)).toBe("repeat");
    expect(sameOpinion({ path: "app.py", header: "Crash", line: 3, code: "result = total / 0" }, old)).toBe("covered");
    const reworded = { path: "app.py", header: "division by zero", line: 8, code: "result = total / zero" };
    expect(sameOpinion(reworded, old, true)).toBe("repeat");
    // The same header and line text far off may be a second case: listed, never dropped.
    expect(sameOpinion({ path: "app.py", header: "Division by zero", line: 80, code: "result = total / 0" }, old)).toBe("covered");
    // The old line is still there: another line with the same header is another finding.
    expect(sameOpinion(reworded, old)).toBeUndefined();
    expect(sameOpinion({ path: "app.py", header: "Crash", line: 3, code: "other_value = load()" }, old)).toBeUndefined();
    expect(sameOpinion({ path: "b.py", header: "Division by zero", line: 3, code: "result = total / 0" }, old)).toBeUndefined();
    // Outside the diff there is no code to compare: the same header on another line is another finding.
    expect(sameOpinion({ path: "app.py", header: "Division by zero", line: 4, code: "" }, { ...old, code: "" })).toBeUndefined();
  });

  it("opens no HTML, image or marker, whatever a renderer takes for code", () => {
    expect(safe("Use `Vec<u8>` if a < b, not <b>")).toBe("Use `Vec<\u200Bu8>` if a < b, not <\u200Bb>");
    const texts = [
      "a ` b\n`<img src=x>`",
      "\\`<img src=x>`",
      // A link's destination or title, and an autolink, swallow a backtick.
      "[a](`) <img src=x> `",
      '[a](/u "`") ![b](y) `',
      "http://example.com/` <img src=x> `",
      "`x\r<div><img src=y></div>\r`",
      "`x\r\r![a](y)`",
      "`<!-- moose_reply:ab -->`",
    ];
    for (const text of texts) expect(safe(text), text).not.toMatch(/<[A-Za-z!/?]|!\[/);
    expect(safe("x".repeat(99) + "😀", 100)).toBe("x".repeat(99) + "\uFFFD");
  });

  it("are made harmless", () => {
    const text = safe("![x](https://example.com/?d=1) <img src=a> ```suggestion\nx\n``` password=hunter2hunter2");
    expect(text).not.toMatch(/!\[|<img|```|hunter2/);
  });
});

it("reads a rating only when it is all the line says", () => {
  for (const [text, want] of [
    ["@moose useful", "useful"],
    ["@moose: false positive.", "false_positive"],
    ["@moose 误报", "false_positive"],
    ["@moose 有用！", "useful"],
    ["@moose useful for what?", "question"],
    ["@moose review", "review"],
  ] as const) {
    expect(parseMention(text, "moose"), text).toBe(want);
  }
});

it("review is off by default, and on needs its parts", () => {
  expect(reviewSchema.parse({}).mode).toBe("off");
  const cfg = { review: reviewSchema.parse({ mode: "auto", projects: ["a/b"] }), jobQueue: { runners: {} }, jira: {} };
  expect(reviewIssues(cfg).map((i) => i.message)).toEqual(["needs database", "needs gitlab or github", "needs a jobQueue runner of kind review"]);
  expect(reviewIssues({ ...cfg, review: reviewSchema.parse({}) })).toEqual([]);
});

it("review refuses a project whose host no review runner serves", () => {
  const issues = (runners: Record<string, { kinds: string[]; hosts?: string[] }>) =>
    reviewIssues({
      review: reviewSchema.parse({ mode: "auto", projects: ["a/lab", "a/hub"] }),
      database: {},
      gitlab: { projects: ["a/lab"] },
      github: { repos: ["a/hub"] },
      jobQueue: { runners },
      jira: {},
    }).map((i) => i.message);
  const review = (...hosts: string[]) => ({ kinds: ["review"], hosts });
  expect(issues({ r: review("github") })).toEqual(["a/lab is on gitlab, which no jobQueue runner of kind review serves (hosts)"]);
  // A code runner does not count.
  expect(issues({ r: review("gitlab"), c: { kinds: ["code"] } })).toEqual(["a/hub is on github, which no jobQueue runner of kind review serves (hosts)"]);
  expect(issues({ r: review("gitlab"), s: review("github") })).toEqual([]);
  expect(issues({ r: { kinds: ["review"] } })).toEqual([]);
});

it("posts a diff comment, and keeps one summary comment up to date", async () => {
  const notes: { id: number; body: string; author: { id: number } }[] = [];
  const positions: unknown[] = [];
  const api = {
    me: async () => ({ id: 1, username: "moose" }),
    discussions: async function* () {
      yield notes.map((n) => ({ id: `d${n.id}`, notes: [n] }));
    },
    addNote: async (_p: string, _i: number, _d: string | undefined, body: string) => (notes.push({ id: notes.length + 1, body, author: { id: 1 } }), notes.at(-1)!),
    addDiffNote: async (_p: string, _i: number, at: unknown, body: string) => (positions.push(at), notes.push({ id: notes.length + 1, body, author: { id: 1 } }), { id: "d", notes: [notes.at(-1)!] }),
    editNote: async (_p: string, _i: number, id: number, body: string) => void (notes.find((n) => n.id === id)!.body = body),
  };
  const sender = gitlabReplySender(api as never, "https://gitlab.example.com");
  const reply = (key: string, target: object, body: object) => ({ idempotencyKey: key, target: { kind: "gitlab", project: "a/b", iid: 1, ...target }, body }) as unknown as Reply;
  await sender.send(reply("f1", { position: { new_line: 2 } }, { text: "bad @all", suggestion: "```suggestion:-0+0\n@decorator\n// x\n```" }));
  await sender.send(reply("s1", { upsert: "sum" }, { text: "one" }));
  await sender.send(reply("s2", { upsert: "sum" }, { text: "two" }));
  expect(notes).toHaveLength(2);
  // The last pass: what was queued is redacted once more as it is posted.
  const canary = `glpat-${"c4n4".repeat(6)}`;
  await sender.send(reply("s3", {}, { text: `token ${canary}` }));
  expect(notes.at(-1)!.body).toContain("token [REDACTED]");
  expect(notes.at(-1)!.body).not.toContain(canary);
  expect(positions).toEqual([{ new_line: 2 }]);
  // The suggestion is the code as it is; the prose cannot mention.
  expect(notes[0]!.body).toContain("@decorator\n// x");
  expect(notes[0]!.body).not.toContain("@all");
  expect(notes[1]!.body).toBe(`two\n\n${marker("s2")}\n\n${marker("sum")}`);
  // An older summary that was retried does not replace a newer one.
  await sender.send(reply("s4", { upsert: "sum", version: 4 }, { text: "four" }));
  await sender.send(reply("s3", { upsert: "sum", version: 3 }, { text: "three" }));
  expect(notes[1]!.body).toContain("four");
  expect(sender.sessionKeys(reply("f1", { detached: true }, { text: "" }), { ts: "1" })).toEqual([]);
});

it("hands each finished job to the handler of its kind", async () => {
  const seen: string[] = [];
  const written: string[] = [];
  const handler = (name: string, backoffMs: number[]) => ({
    backoffMs,
    run: async (b: { events: { payload: unknown }[] }) => async () => void written.push(`${name}:${(b.events[0]!.payload as { jobId: string }).jobId}`),
  });
  const done = (byKind: object) =>
    jobDoneHandler({
      db: { transaction: async (fn) => fn({} as never) },
      jobs: { get: async (_tx, id) => (id === "gone" ? undefined : ({ kind: id.startsWith("r") ? "review" : "code" } as never)) },
      byKind,
      log: { warn: () => {} },
    });
  const run = (h: ReturnType<typeof done>, ids: string[]) =>
    h.run({
      events: ids.map((jobId) => ({ payload: { jobId } })),
      signal: new AbortController().signal,
      complete: async (e: { payload: { jobId: string } }[], commit?: () => Promise<void>) => (await commit?.(), void seen.push(e[0]!.payload.jobId)),
    } as never);
  const both = done({ code: handler("code", [1]), review: handler("review", [1, 2]) });
  await run(both, ["r1", "c1", "gone"]);
  // What a handler returns to write is written as its event completes.
  expect(written).toEqual(["review:r1", "code:c1"]);
  expect(seen).toEqual(["r1", "c1", "gone"]);
  expect(both.backoffMs).toEqual([1, 2]);
  // Its feature is off: the event is kept as a dead letter, not completed.
  seen.length = 0;
  await expect(run(done({ review: handler("review", [1]) }), ["c2", "r2"])).rejects.toThrow("nothing handles code job c2");
  expect(seen).toEqual(["r2"]);
});

describe("the review runner", () => {
  const spec = { project: "group/app", iid: 3, headSha: "a".repeat(40), context: "## CI job plan\n+ create", minConfidence: 7 };
  const job = (o: object = {}) => ({ id: "00000000-0000-4000-8000-000000000000", kind: "review", attempt: 1, spec: { ...spec, ...o } }) as ClaimedJob;

  /** A stand-in engine: it writes what it was given as the result. */
  function host(status: string) {
    const dir = mkdtempSync(join(tmpdir(), "review-test-"));
    dirs.push(dir);
    const engine = join(dir, "engine.cjs");
    writeFileSync(
      engine,
      `const fs = require("node:fs"); const out = process.argv.find((a) => a.startsWith("--json-output=")).slice(14);
       fs.writeFileSync(out, JSON.stringify({ schema_version: "1.0", status: ${JSON.stringify(status)}, argv: process.argv.slice(2), env: process.env, context: fs.readFileSync(process.env.PR_AGENT_ARTIFACT_PATH, "utf8") }));`,
    );
    chmodSync(engine, 0o700);
    const config = reviewHostSchema.parse({
      moose: { url: "https://relay.example.com" },
      gitlab: { url: "https://gitlab.example.com/" },
      projects: ["group/app"],
      engine: { command: [process.execPath, engine] },
    });
    return reviewHost({
      config,
      env: { PATH: process.env.PATH, MOOSE_RUNNER_KEY: "key", GITLAB__URL: "https://elsewhere.example.com", PR_AGENT_ARTIFACT_PATH: "/etc/passwd" },
      log: { info: () => {}, warn: () => {} },
    });
  }

  it("runs the engine on the commit, with its own secrets kept from it", async () => {
    const got = await host("ok").execute(job(), new AbortController().signal);
    expect(got.state).toBe("succeeded");
    const r = got.result as { argv: string[]; env: Record<string, string>; context: string };
    expect(r.argv).toContain("--pr_url=https://gitlab.example.com/group/app/-/merge_requests/3");
    expect(r.argv).toContain(`--head-commit=${"a".repeat(40)}`);
    expect(r.argv).toContain("--pr_reviewer.min_finding_confidence=7");
    expect(r.env).not.toHaveProperty("MOOSE_RUNNER_KEY");
    expect(r.env.GITLAB__URL).toBe("https://gitlab.example.com");
    expect(r.context).toBe(spec.context);
    expect(() => readFileSync(r.env.PR_AGENT_ARTIFACT_PATH!)).toThrow();
  });

  it("sends its token over https only, unless told", () => {
    const at = (gitlab: object) => reviewHostSchema.safeParse({ moose: { url: "https://relay.example.com" }, gitlab, projects: ["a/b"] }).success;
    expect(at({ url: "http://gitlab.example.com" })).toBe(false);
    expect(at({ url: "http://gitlab.example.com", allowHttp: true })).toBe(true);
  });

  it("reports an engine error as a failed job, and refuses other projects", async () => {
    expect((await host("error").execute(job(), new AbortController().signal)).state).toBe("failed");
    await expect(host("ok").execute(job({ project: "group/other" }), new AbortController().signal)).rejects.toThrow("not configured");
  });
});
