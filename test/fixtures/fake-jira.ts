import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { JiraSettings } from "../../src/integrations/jira.js";

export const TOKEN = ["jira", "secret", "0123456789"].join("-");

interface FakeIssue {
  id: string;
  key: string;
  creator: string;
  fields: { project: { key: string }; issuetype: { name: string }; summary: string; description: unknown; labels?: string[] };
  /** Not in the search index yet. */
  hidden: boolean;
  comments: { id: string; author: string; body: unknown }[];
  /** Set to close it. */
  closed?: { resolution: string; at: Date };
}

/**
 * What happens to a write: a status is an answer without the write; `lost` does it and answers 502; `hang` does it and
 * never answers; `drop` does not do it and cuts the connection.
 */
type Fault = number | "lost" | "hang" | "drop" | { status: number; headers: Record<string, string> };

/** Jira's REST API as far as Moose uses it, for both flavours. */
export async function fakeJira(flavor: JiraSettings["flavor"]) {
  const cloud = flavor === "cloud";
  const api = `/rest/api/${cloud ? 3 : 2}`;
  const user = (name: string) => (cloud ? { accountId: name } : { name, key: `JIRAUSER-${name}` });
  const hung: ServerResponse[] = [];
  const jira = {
    issues: [] as FakeIssue[],
    /** Of the next writes, in order. */
    faults: [] as Fault[],
    /** Answers every search with this status. */
    searchStatus: 200,
    /** Answers every request with 403, as an allowlist or a proxy does. */
    forbidden: false,
    /** New issues are not found by a search. */
    lag: false,
    pageSize: 100,
    writes: 0,
    searches: [] as string[],
    settings: {} as JiraSettings,
    add: (labels: string[], creator = "bot"): FakeIssue => {
      const n = jira.issues.length + 1;
      const issue: FakeIssue = { id: String(10_000 + n), key: `OPS-${n}`, creator, fields: { project: { key: "OPS" }, issuetype: { name: "Task" }, summary: "s", description: "", labels }, hidden: jira.lag, comments: [] };
      jira.issues.push(issue);
      return issue;
    },
    close: async () => {
      for (const r of hung) r.destroy();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const answer = (body: unknown, status = 200, headers = {}) => void res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
      const url = new URL(req.url!, "http://x");
      const auth = cloud ? `Basic ${Buffer.from(`bot@example.com:${TOKEN}`).toString("base64")}` : `Bearer ${TOKEN}`;
      if (req.headers.authorization !== auth) return answer({ errorMessages: ["who?"] }, 401);
      if (jira.forbidden) {
        answer({}, 403);
        return;
      }
      const path = url.pathname.replace(api, "");
      const write = (run: () => unknown) => {
        jira.writes++;
        const fault = jira.faults.shift();
        if (fault === "drop") return void req.socket.destroy();
        if (typeof fault === "number") return answer({ errorMessages: [`no: ${req.headers.authorization}`] }, fault);
        if (typeof fault === "object") return answer({}, fault.status, fault.headers);
        const done = run();
        if (fault === "lost") return answer({}, 502);
        if (fault === "hang") return void hung.push(res);
        return answer(done, 201);
      };
      if (req.method === "GET" && path === "/myself") return answer(user("bot"));
      if (req.method === "GET" && path === (cloud ? "/search/jql" : "/search")) {
        if (jira.searchStatus !== 200) return answer({}, jira.searchStatus);
        const jql = url.searchParams.get("jql")!;
        jira.searches.push(jql);
        const label = /^labels = "([^"]+)" AND creator = currentUser\(\) ORDER BY created ASC$/.exec(jql)?.[1];
        const found = jira.issues.filter((i) => !i.hidden && i.creator === "bot" && i.fields.labels?.includes(label!));
        return answer({ issues: found.slice(0, 1).map((i) => ({ id: i.id, key: i.key, fields: { summary: i.fields.summary, status: { name: "Open" } } })) });
      }
      if (req.method === "POST" && path === "/issue") {
        return write(() => {
          const { fields } = JSON.parse(raw) as Pick<FakeIssue, "fields">;
          const issue = jira.add([]);
          issue.fields = fields;
          return { id: issue.id, key: issue.key };
        });
      }
      const one = req.method === "GET" && /^\/issue\/(\d+)$/.exec(path)?.[1];
      if (one) {
        if (jira.searchStatus !== 200) return answer({}, jira.searchStatus);
        const i = jira.issues.find((x) => x.id === one);
        if (!i) return answer({ errorMessages: ["Issue does not exist"] }, 404);
        const c = i.closed;
        return answer({ fields: { project: i.fields.project, status: { statusCategory: { key: c ? "done" : "new" } }, resolution: c ? { name: c.resolution } : null, resolutiondate: c ? c.at.toISOString() : null } });
      }
      const issue = jira.issues.find((i) => path === `/issue/${i.id}/comment`);
      if (!issue) return answer({ errorMessages: ["Issue does not exist"] }, 404);
      if (req.method === "POST") {
        return write(() => {
          const c = { id: String(issue.comments.length + 1), author: "bot", body: (JSON.parse(raw) as { body: unknown }).body };
          issue.comments.push(c);
          return { id: c.id };
        });
      }
      const at = Number(url.searchParams.get("startAt"));
      answer({ startAt: at, total: issue.comments.length, comments: issue.comments.slice(at, at + jira.pageSize).map((c) => ({ ...c, author: user(c.author) })) });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  jira.settings = { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, flavor, ...(cloud && { email: "bot@example.com" }), token: TOKEN, timeoutMs: 300 };
  return jira;
}
