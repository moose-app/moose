import { pino } from "pino";
import { markdownToMrkdwn } from "../src/integrations/mrkdwn.js";
import { slackReplySender, type ReplySlackApi } from "../src/replies/slack.js";
import { answerBlocks } from "../src/router/slack-blocks.js";
import { describe, expect, it } from "vitest";
import { redact } from "../src/integrations/redact.js";

// Pod logs reach the redactor a megabyte at a time: a quadratic pattern would stall the process.

describe("redact on long input", () => {
  it.each([
    "a.",
    "a-",
    "eyJ-",
    "token-",
    "secrets_",
    "x://",
    "a://b:",
    "0://a ",
    "-----BEGIN PRIVATE KEY-----\n",
    "-----BEGIN PRIVATE KEY-----",
    "-----BEGIN RSA ",
    "mysql ",
    "--password ",
    "<password>",
    "authorization basic ",
    "x://a:b@",
    "@",
    'cookie:"a=',
    'cookie:\\"a=',
    '--password "',
    "mysql -p",
    "cookie:",
    "cookie: a",
    "cookie:a=1;",
    "set-cookie:['",
    "密码:",
    "密码是",
    "curl ",
    "curl -u a:",
    'curl -u "a:',
    'curl "',
    "curl '",
    'curl \\"',
    'curl "a" ',
    "curl a' ",
    "http_cookie:",
    "cookie:a;",
    "\\ncurl ",
    "\\ncookie:",
    "token: cookie: ",
    "token=a/",
    "token=$(",
    "token:a\\n",
    "\\n",
    "token=\\r\\n",
    "token=/x/",
    "token=cookie:",
    "Set-Cookie: a=1, ",
    "Cookie:[a=1 ",
    "redis-cli ",
    "<password><![CDATA[",
    '<a name="token" ',
    "<password ",
    '<password a="',
    "<db.",
    "${a(",
  ])(
    "stays fast on a long run of %j",
    (unit) => {
      const text = unit.repeat(Math.ceil((1024 * 1024) / unit.length));
      const started = performance.now();
      redact(text);
      expect(performance.now() - started).toBeLessThan(3000);
    },
    30_000,
  );

  // One start each, followed by a megabyte of what its repeat or value accepts.
  it.each([
    ["x://a:", "b@"],
    ['--password "', "a "],
    ["mysql -p'", "a "],
    ["cookie: a=1", "; a="],
    ["cookie: a=1", "; "],
    ["cookie: a=1", '",'],
    ["cookie: a=1", ",\n'"],
    ["密码是", "Ab1"],
    ["curl ", "-u "],
    ["token=", "\\n"],
    ["token=", "\\\\\\\\"],
    ["token=", "a/"],
    ["token=", "ab\\ncurlx"],
    ['curl -u "', "\\"],
    ['curl -u "', " "],
    ["curl ", '"'],
    ["curl ", "'a' "],
    ["curl ", '\\"'],
    ["curl ", '\\"a'],
    ['curl "', '\\"'],
    ["cookie: ", "a; "],
    ["Set-Cookie:[a=1", " "],
    ["Set-Cookie:[a=1", ' "'],
    ["Cookie:[a=1", "\t"],
    ["Set-Cookie: a=1", ", "],
    ["Set-Cookie:[a=1]", " cookie:"],
    ["<password><![CDATA[", "]]"],
    ["<password ", "a "],
    ["<password ", "\n"],
    ["<password>x</password", " "],
  ])(
    "stays fast on %j followed by a long run of %j",
    (head, unit) => {
      const started = performance.now();
      redact(head + unit.repeat(Math.ceil((1024 * 1024) / unit.length)));
      expect(performance.now() - started).toBeLessThan(3000);
    },
    30_000,
  );

  // V8 overflows its stack on a few megabytes of a repeated group, or of `x{n,}`.
  it.each([
    ["", "password=", "", "password=[REDACTED]"],
    ["token=", "a\\n", "", "token=[REDACTED]"],
    ["--password ", "a", "", "--password [REDACTED]"],
    ['--password \\"', "a", "", '--password \\"[REDACTED]'],
    ["mysql -p", "a", "", "mysql -p[REDACTED]"],
    ["redis-cli -a ", "a", "", "redis-cli -a [REDACTED]"],
    ["curl -u a:", "a", "", "curl -u a:[REDACTED]"],
    ["x://a:", "b@", "", "x://a:[REDACTED]@"],
    ["密码:", "a", "", "密码:[REDACTED]"],
    ["密码是", "Ab1!", "", "密码是[REDACTED]"],
    ["<password><![CDATA[", "a", "]]></password>", "<password><![CDATA[[REDACTED]]]></password>"],
    ['<a key="token" value="', "a", '"', '<a key="token" value="[REDACTED]"'],
    ["Bearer ", "a", "", "Bearer [REDACTED]"],
    ["", "xoxb-", "", "[REDACTED]-"],
    ["", "eyJ-", "", null],
    ["Cookie: a=12345678", ',\n"', "", null],
    ["", "a", "", null],
    ["https://example.com/", "a", "", null],
    ["ghp_", "a", "", null],
    ["github_pat_", "a", "", null],
    ["glpat-", "a", "", null],
    ["authorization: basic ", "a", "", null],
    ['--password "', "a", '"', null],
    ["--password '", "a", "'", null],
    ['curl -u "a:', "a", '"', null],
    ["Cookie: a=", "b", "", null],
    ["http://example.com/?token=", "a", "", null],
  ])(
    "takes megabytes after %j of %j",
    (head, unit, tail, want) => {
      const text = head + unit.repeat(Math.ceil((8 * 1024 * 1024) / unit.length)) + tail;
      const got = redact(text, { keepUrls: head.startsWith("https") }).text;
      // Without `want` only no throw counts. Compared as a flag: a failure must not print megabytes.
      if (want !== null) expect(got === want).toBe(true);
    },
    60_000,
  );

  it("still redacts a JWT after a near miss, and a URL's password", () => {
    const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NSJ9", "c2lnbmF0dXJlLXZhbHVl"].join(".");
    expect(redact(`eyJnot-a-token ${jwt} end`)).toEqual({ text: "eyJnot-a-token [REDACTED] end", count: 1 });
    expect(redact("postgres://app:s3cretpw@db.example.com/x").text).toBe("postgres://app:[REDACTED]@db.example.com/x");
    expect(redact("redis://:s3cretpw@cache:6379").text).toBe("redis://:[REDACTED]@cache:6379");
  });

  // A token that ends inside a pending URL's scheme run, segment after segment, and one that swallows a scheme's
  // start and leaves its `://`.
  it.each([
    ["tokens inside a scheme run", `${`${"0".repeat(31)}-a.`.repeat(30_000)}://x`],
    ["tokens over every scheme", `${"0".repeat(31)}=a://`.repeat(30_000)],
  ])(
    "stays fast with %s",
    (_name, text) => {
      const started = performance.now();
      redact(text);
      expect(performance.now() - started).toBeLessThan(3000);
    },
    120_000,
  );

  // Bounding a repeat to stay linear would let these through.
  it.each([
    [`secret_${"a".repeat(65)}=hunter2hunter`, `secret_${"a".repeat(65)}=[REDACTED]`],
    [`TOKEN_${"FOR_THE_PAYMENTS_GATEWAY_".repeat(3)}PROD=hunter2hunter`, `TOKEN_${"FOR_THE_PAYMENTS_GATEWAY_".repeat(3)}PROD=[REDACTED]`],
    [`${"a".repeat(33)}://app:s3cretpw@db.example.com/x`, `${"a".repeat(33)}://app:[REDACTED]@db.example.com/x`],
    ["trace0123456789abcdef0123456789abcdefpostgres://app:s3cretpw@db.example.com/x", "[REDACTED]://app:[REDACTED]@db.example.com/x"],
  ])("redacts %s whatever its length", (input, want) => {
    expect(redact(input).text).toBe(want);
  });

  it("redacts a key block, and leaves a BEGIN without END to the other patterns", () => {
    // Put together here, so no scanner takes the source for a key.
    const [begin, end] = ["BEGIN", "END"].map((w) => `-----${w} PRIVATE ${"KEY"}-----`);
    expect(redact(`a ${begin}\nx\n${end} b`).text).toBe("a [REDACTED] b");
    expect(redact(`${begin}\npassword=hunter2hunter`).text).toBe(`${begin}\npassword=[REDACTED]`);
  });

  it("finds URLs among long tokens as one pass would", () => {
    const random = "9f3kQ2mZ8xLpR4tVbN7cY1wD6sHjU5aE0gIoP";
    expect(redact(`=${random}.https://o2.example.com/a/${random}?q=${random} ${random}`).text).toBe("[REDACTED].https://o2.example.com/a/[REDACTED]?[REDACTED] [REDACTED]");
  });
});

describe("redact with keepUrls", () => {
  const random = "9f3kQ2mZ8xLpR4tVbN7cY1wD6sHjU5aE0gIoP";
  const link = `https://docs.example.com/d/${random}/edit?query=${random}`;

  it("leaves links whole, and not their Slack labels or the text around them", () => {
    expect(redact(`${link} <${link}|${random}> ${random}`, { keepUrls: true }).text).toBe(`${link} <${link}|[REDACTED]> [REDACTED]`);
  });

  it("still redacts known secrets inside a link", () => {
    const { text } = redact("https://u:hunter2hunter@o2.example.com/a?token=abcdef123456&t=xoxb-1234567890-abcdefghij", { keepUrls: true });
    expect(text).not.toMatch(/hunter2|abcdef123456|xoxb-/);
  });
});

describe("an answer's links through the reply sender", () => {
  it("keeps every query value of an escaped link", async () => {
    const query = Buffer.from("SELECT reason, count(*) FROM \"k8s_events\" WHERE pod = 'Collector-7f9' GROUP BY 1").toString("base64");
    const link = `https://o2.example.com/web/logs?org_identifier=default&stream=k8s_events&query=${query}`;
    let sent = "";
    const api = { chat: { postMessage: async (m: unknown) => ((sent = JSON.stringify(m)), { ok: true, ts: "1.000001" }), getPermalink: async () => ({}) } } as unknown as ReplySlackApi;
    const answer = `See ${link}`;
    const body = { text: markdownToMrkdwn(answer), blocks: answerBlocks(answer), keepLinks: true };
    await slackReplySender(api, pino({ level: "silent" })).send({ idempotencyKey: "k", target: { kind: "slack", team: "T1", channel: "C1" }, body } as never);
    expect(sent.split(link.replaceAll("&", "&amp;")).length).toBe(3); // text and block
    expect(sent).not.toContain("[REDACTED]");
  });
});
