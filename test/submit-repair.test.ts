import { describe, expect, it } from "vitest";
import { wasRepaired } from "../src/agent/executed.js";
import { submitOutputTool } from "../src/runs/output.js";

const schema = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "problem", "actions"],
  properties: {
    summary: { type: "string" },
    problem: { type: "string" },
    verdict: { enum: ["real", "false_positive"] },
    actions: { type: "array", items: { type: "object", required: ["who"], properties: { who: { type: "string" } } } },
  },
};
const tool = submitOutputTool(schema, () => {});
const prepare = (args: unknown) => tool.prepareArguments!(args);
const leak = (name: string, value: string, closing = "summary") => `</${closing}>\n<parameter name="${name}">${value}`;

describe("submit_output repair of leaked tool-call markup", () => {
  it("moves chained fields back, parsing those that are not strings", () => {
    const args = {
      summary: `CPU is high on c1.${leak("problem", "pod <pod> restarts")}${leak("verdict", "real", "problem")}${leak("actions", '[{"who":"owner@example.com"}]</parameter>\n</invoke>', "verdict")}`,
    };
    const before = structuredClone(args);
    expect(prepare(args)).toEqual({ summary: "CPU is high on c1.", problem: "pod <pod> restarts", verdict: "real", actions: [{ who: "owner@example.com" }] });
    expect(args).toEqual(before);
    expect(wasRepaired(args)).toBe(true);
  });

  it("parses a non-string field that carries the leak itself", () => {
    const args = { summary: "s", actions: `[{"who":"a"}]${leak("problem", "p", "actions")}` };
    expect(prepare(args)).toEqual({ summary: "s", actions: [{ who: "a" }], problem: "p" });
  });

  it("consumes a whole run of closing tags before a leaked field", () => {
    const args = { summary: `s</label></item>\n</evidence>\n<parameter name="problem">p`, actions: [] };
    expect(prepare(args)).toEqual({ summary: "s", problem: "p", actions: [] });
  });

  it("keeps the closing tags of the text before the field's own", () => {
    const args = { summary: `has <replicas>0</replicas></summary></parameter>\n<parameter name="problem">p <b>x</b></problem>`, actions: [] };
    expect(prepare(args)).toEqual({ summary: "has <replicas>0</replicas>", problem: "p <b>x</b>", actions: [] });
  });

  it("moves a leak out of valid arguments only past the field's own closing tag", () => {
    const full = { problem: "p", actions: [] };
    const leaked = { ...full, summary: `s${leak("verdict", "real")}` };
    expect(prepare(leaked)).toEqual({ ...full, summary: "s", verdict: "real" });
    for (const summary of ['the log shows <parameter name="verdict">real', `s${leak("verdict", "real", "parameter")}`]) {
      const quoted = { ...full, summary };
      expect(prepare(quoted)).toBe(quoted);
    }
  });

  it.each<[string, Record<string, unknown>]>([
    ["a field already present", { summary: `s${leak("problem", "p")}`, problem: "kept", actions: [] }],
    ["an unknown field name", { summary: `s${leak("problem", "p")}${leak("extra", "x")}`, actions: [] }],
    ["a result still invalid", { summary: `s${leak("problem", "p")}` }],
    ["a value that is not JSON", { summary: `s${leak("problem", "p")}${leak("actions", "none")}` }],
    ["ordinary angle brackets", { summary: "kubectl logs <pod></summary>", actions: [] }],
  ])("leaves %s untouched", (_name, args) => {
    expect(prepare(args)).toBe(args);
    expect(wasRepaired(args)).toBe(false);
  });
});
