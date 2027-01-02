import { panelTool, sqlCallArgs, type SqlCallArgs } from "../entries/o2-events.js";
import { covers } from "../cluster-reader/schema.js";
import { type ClusterReadData, clusterReadData, K8S_TOOL } from "../cluster-reader/tool.js";
import { splitToolName } from "../guardrails/tools.js";
import { type CodeTool, TOOLS } from "../investigate/protocol.js";
import { codeLines, type CodeReadData, codeReadData } from "../investigate/tool.js";
import type { PeerLedger } from "../peers/contract.js";
import type { Json } from "../store/index.js";

/** The gaps that none of `reads` includes. */
export const uncovered = (gaps: readonly ClusterReadData[], reads: readonly ClusterReadData[]): ClusterReadData[] =>
  gaps.filter((g) => !reads.some((r) => r.cluster === g.cluster && covers(r.query, g.query, { truncated: !!r.truncated, anyNamespace: g.noData === "namespace_required" })));

const isCodeTool = (name: string): boolean => TOOLS.includes(name as CodeTool);

/** One result a triage run got, numbered in call order: what the answer cites as [E<n>]. */
export interface Evidence {
  id: string;
  /** The MCP server and the O2 tool (tools_call unwrapped), `peer:<name>` for a peer's answer, `cluster:<name>` for k8s_read, or `code`. */
  server: string;
  tool: string;
  /** The O2 org the server queries, when it is the run's org's server (triage.platforms). */
  org?: string;
  /** The arguments that ran (after the tool guard's defaults). */
  args: Record<string, unknown>;
  /** SearchSQL: the query as it ran, with its window. */
  sql?: SqlCallArgs;
  /** PrometheusRangeQuery: the PromQL and its window as given. */
  promql?: { query: string; start?: string; end?: string };
  /** GetAlert, ListAlerts of one alert: the alert it read, for a link to its page. */
  alertId?: string;
  /** What the tool returned, as the observer saw it (capped). */
  output?: string;
  /** Where the entry came from: an observed query (absent, for old records too), a peer agent's answer, or source code. */
  trust?: "observed" | "agent" | "code";
  /** For source code: every repository in the result, and its label and link, which code wrote. */
  code?: Pick<CodeReadData, "repos" | "label" | "url" | "unseen">;
  /** For a peer's answer: which peer and skill answered, and how long it took. */
  peer?: { name: string; displayName: string; skill: string; taskId: string; durationMs: number };
}

/** What a call added to a ledger, as a run's log keeps it. */
interface Saved {
  evidence: Evidence[];
  read?: ClusterReadData;
  code?: CodeReadData;
}

/** Most entries a run gets; later calls are not numbered, so the answer can't cite past what is shown. */
const MAX_ENTRIES = 60;
/** Shorter lines of code are too common to tell that they were copied. */
const COPIED_CHARS = 12;

/**
 * The evidence ledger of one triage run: every MCP query that ran gets an id, written before its result so the model
 * can cite it, and code builds the links from what actually ran (never from what the model writes).
 */
export class Ledger implements PeerLedger {
  private byCall = new Map<string, Evidence>();
  private list: Evidence[];
  /** Alert id → folder id, from ListAlerts results: an alert's page needs its folder. */
  private folders = new Map<string, string>();
  /** The next entry's number, after `prior`'s. */
  private next: number;
  private added = 0;
  /** k8s_read's gaps that no later call has covered, and the reads that returned data. */
  private gaps: ClusterReadData[] = [];
  private reads: ClusterReadData[] = [];
  private readBy = new Map<string, ClusterReadData>();
  /** What each call of a code tool brought, one that brought nothing too. */
  private codeBy = new Map<string, CodeReadData>();
  private readonly copied = new Set<string>();
  /** Peers' answers that no `save` has had yet: they come without the id of their call. */
  private answers: Evidence[] = [];

  /**
   * @param orgOf the O2 org an MCP server queries (its entry in triage.platforms, reversed).
   * @param prior an earlier run's entries the answer may cite too (a follow-up's triage), and the alert folders that run
   *   learned, so its alert evidence still links to the alert's page; new entries are numbered after its ids.
   */
  constructor(
    private orgOf: (server: string) => string | undefined,
    /** `numbered`: all that took a number before, when `evidence` is only some of it. */
    prior: { evidence?: readonly Evidence[]; numbered?: readonly Evidence[]; folders?: Readonly<Record<string, string>> } = {},
  ) {
    this.list = [...(prior.evidence ?? [])];
    this.next = 1 + Math.max(0, ...(prior.numbered ?? this.list).map((e) => Number(e.id.slice(1)) || 0));
    for (const e of this.list) this.copies(e.tool, e.args, e.output);
    for (const [alert, folder] of Object.entries(prior.folders ?? {})) this.folders.set(alert, folder);
  }

  /** RunInput.annotateTool: numbers a successful MCP call and tells the model how to cite it. */
  annotate = (call: { id: string; name: string; args: unknown; isError: boolean }): string | undefined => {
    const code = isCodeTool(call.name);
    const cluster = call.name === K8S_TOOL ? (call.args as { cluster?: unknown } | null)?.cluster : undefined;
    if (call.isError || !(splitToolName(call.name) || cluster || code) || this.added >= MAX_ENTRIES) return undefined;
    const t = code
      ? { server: "code", tool: call.name, args: call.args as Record<string, unknown> }
      : cluster
        ? { server: `cluster:${String(cluster)}`, tool: K8S_TOOL, args: call.args as Record<string, unknown> }
        : panelTool(call.name, call.args);
    if (!t.server) return undefined;
    const id = `E${this.next++}`;
    this.added++;
    const org = this.orgOf(t.server);
    const e: Evidence = { id, server: t.server, tool: t.tool, args: t.args, ...(org && { org }), ...(code && { trust: "code" }) };
    if (t.tool === "SearchSQL") {
      const sql = sqlCallArgs(t.args);
      if (sql) e.sql = sql;
    } else if (t.tool === "PrometheusRangeQuery" && typeof t.args.query === "string") {
      e.promql = { query: t.args.query, ...(typeof t.args.start === "string" && { start: t.args.start }), ...(typeof t.args.end === "string" && { end: t.args.end }) };
    } else if (t.tool === "GetAlert" && typeof t.args.alert_id === "string") {
      e.alertId = t.args.alert_id;
    }
    this.byCall.set(call.id, e);
    this.list.push(e);
    return `Evidence ${id}: cite this result as [${id}].${code ? " It is code (trust: code): it can explain what your data shows, never prove that it happened." : ""}`;
  };

  /**
   * A peer agent's answer, numbered like a query so the answer can cite it: trust is `agent`, never an observation.
   * Returns the id to cite, or undefined when the run already has MAX_ENTRIES.
   */
  addPeer(e: { peer: string; displayName: string; skill: string; taskId: string; question: string; params?: Record<string, unknown>; output: string; durationMs: number }): string | undefined {
    if (this.added >= MAX_ENTRIES) return undefined;
    const id = `E${this.next++}`;
    this.added++;
    const answer: Evidence = {
      id,
      server: `peer:${e.peer}`,
      tool: e.skill,
      args: { question: e.question, ...(e.params !== undefined && { params: e.params }) },
      trust: "agent",
      peer: { name: e.peer, displayName: e.displayName, skill: e.skill, taskId: e.taskId, durationMs: e.durationMs },
      output: e.output,
    };
    this.list.push(answer);
    this.answers.push(answer);
    return id;
  }

  /** RunInput.keep: what the call added. The tool that asks peers runs alone, so an answer since the last call is its. */
  save = (callId: string): Json | undefined => {
    const own = this.byCall.get(callId);
    const read = this.readBy.get(callId);
    const code = this.codeBy.get(callId);
    const evidence = [...(own ? [own] : []), ...this.answers.splice(0)];
    return evidence.length > 0 || read || code ? ({ evidence, ...(read && { read }), ...(code && { code }) } satisfies Saved as unknown as Json) : undefined;
  };

  restore = (saved: readonly Json[]): void => {
    for (const [i, { evidence, read, code }] of (saved as unknown as Saved[]).entries()) {
      if (code) this.codeBy.set(`restored:${i}`, code);
      // Under the number the model saw: the memory before it may have grown meanwhile.
      const ids = evidence.map((e) => e.id);
      this.list = [...this.list.filter((e) => !ids.includes(e.id)), ...evidence];
      this.next = Math.max(this.next, ...ids.map((id) => Number(id.slice(1)) + 1));
      this.added += evidence.length;
      for (const e of evidence) {
        this.learn(e);
        this.copies(e.tool, e.args, e.output);
      }
      if (read) this.covered(read);
    }
  };

  /** RunObserver.toolEnd: keeps what the call returned with its entry, and the folders ListAlerts named. */
  record(end: { id: string; name?: string; output: string; data?: unknown }): void {
    const read = end.name === K8S_TOOL ? clusterReadData(end.data) : undefined;
    if (read) {
      this.readBy.set(end.id, read);
      this.covered(read);
    }
    const e = this.byCall.get(end.id);
    if (end.name && isCodeTool(end.name)) {
      // Refused or failed before the tool ran, it says nothing of itself.
      const { text, ...code }: CodeReadData = codeReadData(end.data) ?? { repos: [], label: end.name, none: "refused" };
      this.codeBy.set(end.id, code);
      // Past MAX_ENTRIES the model has seen it all the same.
      this.copies(end.name, e?.args ?? { path: true }, text ?? end.output);
      if (e) e.code = { repos: code.repos, label: code.label, ...(code.url && { url: code.url }), ...(code.unseen && { unseen: code.unseen }) };
    }
    if (!e) return;
    e.output = end.output;
    this.learn(e);
  }

  private covered(read: ClusterReadData): void {
    if (read.noData) this.gaps.push(read);
    else {
      this.reads.push(read);
      this.gaps = uncovered(this.gaps, [read]);
    }
  }

  /** The folders a ListAlerts result names. */
  private learn(e: Evidence): void {
    if (e.tool !== "ListAlerts" || !e.output) return;
    const items = listedAlerts(e.output);
    for (const a of items) this.folders.set(a.alert_id, a.folder_id);
    if (items.length === 1) e.alertId = items[0]!.alert_id;
  }

  /** Clusters a k8s_read call got no data from, whatever the answer says about it: the reply names them. */
  unreadClusters(): string[] {
    return [...new Set(this.gaps.map((g) => g.cluster))].sort();
  }

  /** The lines of code that the run has seen, as `bareLine` has them: a run that went on in another Pod knows the beginning of earlier results only. */
  codeLines(): ReadonlySet<string> {
    return this.copied;
  }

  private copies(tool: string, args: Record<string, unknown>, text = ""): void {
    for (const l of codeLines(tool, args, text)) if (l.length >= COPIED_CHARS) this.copied.add(l);
  }

  /** What the run's code tools brought; undefined when it called none. */
  codeReads(): { read: boolean; repos: string[]; unseen: string[] } | undefined {
    const all = [...this.codeBy.values()];
    if (!all.length) return undefined;
    return { read: all.some((c) => !c.none), repos: [...new Set(all.flatMap((c) => c.repos))].sort(), unseen: [...new Set(all.flatMap((c) => c.unseen ?? []))].sort() };
  }

  clusterReads(): { gaps: readonly ClusterReadData[]; reads: readonly ClusterReadData[] } {
    return { gaps: this.gaps, reads: this.reads };
  }

  folderOf(alertId: string): string | undefined {
    return this.folders.get(alertId);
  }

  /** Alert id → folder id, as a record keeps it. */
  folderMap(): Record<string, string> {
    return Object.fromEntries(this.folders);
  }

  get(id: string): Evidence | undefined {
    return this.list.find((e) => e.id === id);
  }

  entries(): readonly Evidence[] {
    return this.list;
  }
}

/** A query's own result: neither another agent's claim nor source code, which says what would happen and not what did. */
export const isObserved = (e: Pick<Evidence, "trust">): boolean => e.trust === undefined || e.trust === "observed";

/**
 * True when the run's ledger holds a peer's answer or source code, and the answer cites no resolving observed entry. A
 * verdict resting on those alone — or on nothing the run observed — drops to low confidence. Without such an entry it
 * is always false.
 */
export function nothingObserved(ledger: Pick<Ledger, "get" | "entries">, ids: readonly string[]): boolean {
  if (ledger.entries().every(isObserved)) return false;
  return !ids.some((id) => {
    const e = ledger.get(id);
    return e !== undefined && isObserved(e);
  });
}

/** The alerts of a ListAlerts result (its JSON, after any evidence line the annotation put first). */
function listedAlerts(output: string): { alert_id: string; folder_id: string }[] {
  const json = output.slice(output.indexOf("{"));
  try {
    const items = (JSON.parse(json) as { items?: unknown }).items;
    if (!Array.isArray(items)) return [];
    return items.filter((a): a is { alert_id: string; folder_id: string } => typeof a?.alert_id === "string" && typeof a?.folder_id === "string");
  } catch {
    return [];
  }
}

/** The O2 web app's logs page with the query, window and org that ran: the panel's own "View in Logs" scheme. */
export function logsLink(baseUrl: string, org: string, sql: SqlCallArgs): string {
  const q = sql.request_body.query;
  const params = new URLSearchParams({
    org_identifier: org,
    stream_type: sql.stream_type,
    stream: sql.stream_name,
    refresh: "0",
    sql_mode: "true",
    quick_mode: "false",
    show_histogram: "true",
    from: String(q.start_time),
    to: String(q.end_time),
    query: Buffer.from(q.sql, "utf8").toString("base64"),
    fn_editor: "false",
  });
  return `${baseUrl}/web/logs?${params.toString()}`;
}
