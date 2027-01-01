import { describe, expect, it } from "vitest";
import { K8S_TOOL } from "../src/cluster-reader/tool.js";
import type { Json } from "../src/store/index.js";
import { type Evidence, Ledger } from "../src/triage/ledger.js";

// A triage run's evidence, kept call by call and given back to a run that goes on (docs/design/033-session-log.md §5).

const orgOf = (s: string) => (s === "o2" ? "default" : undefined);
const sql = { request_body: { query: { sql: "SELECT 1", start_time: 1, end_time: 2 } } };
const query = { query: "pods" as const, namespace: "x" };
const alerts = JSON.stringify({ items: [{ alert_id: "a1", folder_id: "f1" }] });

/** Has the calls in it, each saved as it ends. */
function filled(prior?: ConstructorParameters<typeof Ledger>[1]) {
  const ledger = new Ledger(orgOf, prior);
  const saved: (Json | undefined)[] = [];
  const call = (id: string, name: string, args: unknown, output: string, o: { isError?: boolean; data?: unknown } = {}) => {
    ledger.annotate({ id, name, args, isError: o.isError ?? false });
    ledger.record({ id, name, output, ...(o.data !== undefined && { data: o.data }) });
    saved.push(ledger.save(id));
  };
  call("c1", "o2__SearchSQL", sql, "3 rows");
  call("c2", "o2__SearchSQL", sql, "timed out", { isError: true });
  call("c3", K8S_TOOL, { cluster: "east", ...query }, "no data", { isError: true, data: { cluster: "east", query, noData: "unavailable" } });
  call("c4", K8S_TOOL, { cluster: "east", ...query }, "2 pods", { data: { cluster: "east", query } });
  call("c5", K8S_TOOL, { cluster: "west", ...query }, "no data", { isError: true, data: { cluster: "west", query, noData: "unavailable" } });
  ledger.addPeer({ peer: "net", displayName: "Network", skill: "ask", taskId: "t", question: "q", output: "a policy", durationMs: 5 });
  saved.push(ledger.save("c6"));
  call("c7", "o2__ListAlerts", {}, `Evidence E4: cite\n${alerts}`);
  return { ledger, saved: JSON.parse(JSON.stringify(saved.filter((s) => s !== undefined))) as Json[], raw: saved };
}
const seen = (l: Ledger) => ({ entries: l.entries(), reads: l.clusterReads(), unread: l.unreadClusters(), folders: l.folderMap() });

describe("a triage ledger", () => {
  it("comes back from what its calls saved, and numbers new evidence after it", () => {
    const { ledger, saved, raw } = filled();
    expect(raw[1], "a failed query has no evidence").toBeUndefined();
    expect(ledger.unreadClusters()).toEqual(["west"]);
    const back = new Ledger(orgOf);
    back.restore(saved);
    expect(seen(back)).toEqual(seen(ledger));
    expect(back.get("E3")).toMatchObject({ trust: "agent", peer: { name: "net" } });
    expect(back.folderOf("a1")).toBe("f1");
    const next = { id: "n", name: "o2__SearchSQL", args: sql, isError: false };
    expect(back.annotate(next)).toBe(ledger.annotate(next));
  });

  it("goes on from a memory, whose own later entries give way to the numbers the model saw", () => {
    const memory: Evidence[] = [{ id: "E1", server: "o2", tool: "SearchSQL", args: {} }];
    const { ledger, saved } = filled({ evidence: memory, folders: { a0: "f0" } });
    const back = new Ledger(orgOf, { evidence: [...memory, { id: "E2", server: "o2", tool: "GetAlert", args: {}, output: "another question's" }], folders: { a0: "f0" } });
    back.restore(saved);
    expect(seen(back)).toEqual(seen(ledger));
    expect(back.get("E2")).toMatchObject({ tool: "SearchSQL", output: "3 rows" });
  });
});

