import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { Flow, Step } from "../web/api.js";
import { FlowList, pathOf } from "../web/flows.js";

const ID = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";
const since = "2026-12-26T01:00:00.000Z";
const step = (over: Partial<Step> = {}): Step => ({ what: "run of kb", state: "done", status: "ended", since, ...over });
const flow = (over: Partial<Flow> = {}): Flow => ({ id: ID, status: "ended", steps: [step()], private: [], noEvent: false, meets: [], ...over });
const html = (flows: Flow[], more = false) => renderToStaticMarkup(createElement(FlowList, { flows, more }));
const text = (flows: Flow[], more = false) => html(flows, more).replace(/<[^>]*>/g, "|").replace(/\|+/g, "|");

it("gives an id an address of its own, and any other search one that can be shared", () => {
  expect(pathOf(ID.toUpperCase())).toBe(`/flows/${ID}`);
  expect(pathOf("https://example.com/a/-/merge_requests/1?x=1&y=2")).toBe("/flows?about=https%3A%2F%2Fexample.com%2Fa%2F-%2Fmerge_requests%2F1%3Fx%3D1%26y%3D2");
  expect(pathOf("")).toBe("/flows");
});

it("marks the stuck step, and says why and with what error", () => {
  const stuck = step({ what: "code job in app", state: "failed", status: "stuck", reason: "failed", error: "tests failed" });
  const shown = html([flow({ status: "stuck", steps: [step(), stuck] })]);
  expect(shown.match(/state failed/g)).toHaveLength(2);
  expect(shown).toContain("is stuck at code job in app<");
  expect(shown).toContain('<span class="state failed">stuck</span>, failed (not tried again)');
  expect(shown).toContain("<code>tests failed</code>");
});

it.each([
  [{ for: "time", until: since }, / until \|.*2026/],
  [{ for: "people", people: "an owner of payments", until: since }, /for an owner of payments until /],
  [{ for: "people" }, /for its approvers/],
  [{ for: "hold", until: since }, /what holds it, at most until /],
  [{ for: "answer" }, /for the answer/],
  [{ for: "what_a_later_moose_says" }, /for what a later moose says/],
])("says what a step waits for: %j", (waits, said) => {
  expect(text([flow({ status: "waiting", steps: [step({ what: "action x", state: "pending", status: "waiting", waits })] })])).toMatch(said);
});

it("tells private steps by their status, and links the flows that share a ticket", () => {
  const shown = html([flow({ status: "stuck", private: ["stuck", "running"], meets: [OTHER] })], true);
  expect(shown).toContain("is stuck at a private step");
  expect(shown).toContain("A private step, or several: stuck, running");
  expect(shown).toContain(`<a href="/flows/${OTHER}">`);
  expect(shown).toContain("only the newest are here");
  expect(text([flow({ id: null })])).toContain("Steps without a flow id");
});

it("says the same of a flow that is unknown and one that may not be shown", () => {
  expect(text([])).toContain("Moose knows of no flow for that. Either nothing of it is stored, or none of it is in a place");
});

it("shows hostile text as text", () => {
  const evil = '<img src=x onerror="alert(1)">javascript:';
  const shown = html([flow({ status: "stuck", private: [evil], steps: [step({ what: evil, state: evil, status: "stuck", reason: evil, error: evil, waits: { for: "people", people: evil } })] })]);
  expect(shown).not.toContain("<img");
  expect(shown).not.toMatch(/href="(?!\/flows)/);
  expect(shown.match(/&lt;img/g)!.length).toBeGreaterThanOrEqual(6);
});
