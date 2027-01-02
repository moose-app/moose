import { describe, expect, it } from "vitest";
import { HttpJiraClient, JiraError, markdownToAdf, markdownToWiki, type JiraPart } from "../src/integrations/jira.js";

// Text nobody approved, in issues and comments (docs/design/032 §4): shown as it is, with nothing in it working.

type Node = { type: string; text?: string; marks?: unknown[]; content?: Node[] };

function client(flavor: "cloud" | "datacenter", answer = () => new Response(JSON.stringify({ id: "1", key: "OPS-1" }))) {
  const bodies: any[] = [];
  const f = (async (_url: string, init: RequestInit) => (init.body && bodies.push(JSON.parse(init.body as string)), answer())) as unknown as typeof fetch;
  return { c: new HttpJiraClient({ baseUrl: "https://jira.example.com", flavor, email: "bot@example.com", token: "tok-tok-tok" }, f), bodies };
}
/** The description of an issue and the body of a comment with these parts. */
async function sent(flavor: "cloud" | "datacenter", parts: JiraPart[]) {
  const { c, bodies } = client(flavor);
  await c.create({ project: "OPS", type: "Task", summary: "s", description: parts, labels: [] });
  await c.comment("1", parts, "moose-ref-1");
  return [bodies[0].fields.description, bodies[1].body] as const;
}
const nodes = (n: Node): Node[] => [n, ...(n.content ?? []).flatMap(nodes)];
const decode = (s: string) => s.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));

const HOSTILE = [
  "[~admin] [~accountid:5b10] @here",
  "h1. Title",
  "  bq. quote",
  "fn1. note",
  "* a",
  "- b",
  "# c",
  "|| x || y |",
  "----",
  "{code}x{code} {noformat} {color:red}r{color} {jira:project=OPS}",
  "[click|https://evil.example.com] https://evil.example.com www.evil.example.com mailto:a@example.com",
  "!https://evil.example.com/x.png! [^file.txt] \\\\ -s- _i_ *b* +u+ ^p^ ~q~ ??c?? (/) :) OPS-12",
  "&#91;~admin&#93; <b>x</b>",
].join("\n");

describe("text nobody approved", () => {
  it("has no markup, mention or link on Data Center, and reads the same", async () => {
    const [description, comment] = await sent("datacenter", [{ text: HOSTILE }]);
    expect(comment).toBe(`${description}\n\nmoose-ref-1`);
    expect(decode(description)).toBe(HOSTILE);
    // What is left between the references cannot begin or end any markup.
    expect(description.replace(/&#\d+;/g, "")).not.toMatch(/[!#&()*+\-:<>?@[\\\]^_{|}~]|^\s*(h[1-6]|bq|fn)\.|www\./im);
  });

  it("is plain text nodes on Cloud", async () => {
    for (const doc of await sent("cloud", [{ text: `${HOSTILE}\n\n## H\n[a](https://evil.example.com) \`c\`` }])) {
      const all = nodes(doc);
      expect(new Set(all.map((n) => n.type))).toEqual(new Set(["doc", "paragraph", "text", "hardBreak"]));
      expect(all.filter((n) => n.marks)).toEqual([]);
      expect(all.map((n) => n.text ?? "").join("")).toContain("[a](https://evil.example.com) `c`");
      expect(all.filter((n) => n.type === "text" && !n.text)).toEqual([]);
    }
  });

  it("stands beside Moose's own Markdown, and both are redacted", async () => {
    const secret = ["abcd1234", "efgh5678", "ijkl"].join("");
    const parts: JiraPart[] = [{ md: "## Cause\n[Alert](https://o2.example.com/a?x=1)" }, { text: `it is *x* token=${secret}\r\n\0` }, { md: `password=${secret}` }];
    const wiki = (await sent("datacenter", parts))[0];
    expect(wiki).toBe("h2. Cause\n[Alert|https://o2.example.com/a?x=1]\n\nit is &#42;x&#42; token=&#91;REDACTED&#93;\n\ufffd\n\npassword=[REDACTED]");
    const adf = JSON.stringify((await sent("cloud", parts))[0]);
    expect(adf).toContain('"href":"https://o2.example.com/a?x=1"');
    expect(adf).toContain('"heading"');
    expect(adf).not.toContain(secret);
  });

  it.each(["cloud", "datacenter"] as const)(
    "is cut where it is too long, and Moose's words and the reference stay, on %s",
    async (flavor) => {
      for (const long of ["*", "a", "www.", "h1.\n", "😀", "\n"]) {
        const at = Date.now();
        const [, body] = await sent(flavor, [{ text: long.repeat(300_000) + "x" }, { text: "more" }, { md: "How to start" }]);
        expect(Date.now() - at).toBeLessThan(5000);
        const text =
          flavor === "cloud"
            ? nodes(body)
                .map((n) => n.text ?? "")
                .join("\n")
            : body;
        expect(text.length).toBeLessThan(flavor === "cloud" ? 65_000 : 32_767);
        expect(decode(text).includes("(cut: too long for Jira)")).toBe(true);
        expect(text).toMatch(/How to start\s+moose-ref-1$/);
      }
    },
    60_000,
  );

  it("leaves approved Markdown as ticket-create sends it", async () => {
    const md = "## Goal\n- a *b* [l](https://x.example.com) `c`\n\n[~x] {y}";
    for (const [flavor, want] of [
      ["cloud", markdownToAdf(md)],
      ["datacenter", markdownToWiki(md)],
    ] as const) {
      const { c, bodies } = client(flavor);
      await c.create({ project: "OPS", type: "Task", summary: "s", description: md, labels: [] });
      expect(bodies[0].fields.description).toEqual(want);
    }
  });
});

describe("a failed call", () => {
  it("says what became of the write, and never the token", async () => {
    const outcomes: Record<number, string> = {};
    for (const status of [302, 400, 401, 403, 404, 408, 413, 422, 429, 500, 503]) {
      const { c } = client("datacenter", () => new Response("Bearer tok-tok-tok", { status, headers: { "retry-after": "7" } }));
      const e = (await c.comment("1", [], "r").catch((err: unknown) => err)) as JiraError;
      expect(e.message).toContain(String(status));
      expect(e.message).not.toContain("tok-tok");
      expect(e.retryAfterMs).toBe(7000);
      outcomes[status] = e.outcome;
    }
    expect(outcomes).toEqual({ 302: "lost", 400: "refused", 401: "later", 403: "refused", 404: "refused", 408: "lost", 413: "refused", 422: "refused", 429: "later", 500: "lost", 503: "lost" });
  });

  it("does not take a login page or another service's answer for Jira's", async () => {
    for (const body of ["<html>", "{}"]) {
      const { c } = client("cloud", () => new Response(body));
      for (const call of [
        () => c.findByLabel("l"),
        () => c.me(),
        () => c.comments("1", 0),
        () => c.comment("1", [], "r"),
        () => c.create({ project: "OPS", type: "T", summary: "s", description: "", labels: [] }),
      ]) {
        await expect(call()).rejects.toMatchObject({ outcome: "lost" });
      }
    }
  });
});
