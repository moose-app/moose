import { InMemorySpanExporter, type ReadableSpan } from "@opentelemetry/sdk-trace";
import { SpanKind, SpanStatusCode, type SpanContext } from "@opentelemetry/api";
import { beforeEach, describe, expect, it } from "vitest";
import { endRelaySpan, recordPeerTask, startPeerSubmitSpan, startRelaySpan, startTriageSpan, withSpan } from "../src/telemetry/spans.js";
import { startTelemetry } from "../src/telemetry/index.js";

// The global tracer provider can be set once per process; vitest runs each test file in its own.
const exporter = new InMemorySpanExporter();
const telemetry = startTelemetry({ exporter })!;
const flushed = async (): Promise<ReadableSpan[]> => {
  await telemetry.flush();
  return exporter.getFinishedSpans();
};
const ms = (t: [number, number]) => Math.round(t[0] * 1000 + t[1] / 1e6);

describe("peer spans", () => {
  beforeEach(async () => {
    await telemetry.flush();
    exporter.reset();
  });

  it("starts a peer_submit span with the peer, skill, task and context", async () => {
    const submit = startPeerSubmitSpan({ peer: "net", skill: "qa", taskId: "t-1", contextId: "c-1" });
    submit.end();
    const [s] = await flushed();
    expect(s!.name).toBe("peer_submit net");
    expect(s!.kind).toBe(SpanKind.INTERNAL);
    expect(s!.attributes).toMatchObject({
      "gen_ai.operation.name": "peer_submit",
      "neotags.peer.name": "net",
      "neotags.peer.skill": "qa",
      "neotags.peer.task_id": "t-1",
      "gen_ai.conversation.id": "c-1",
    });
  });

  it("records invoke_agent <peer> as a CLIENT span with the stored times, parented to the submit span and linked to it", async () => {
    const submit = startPeerSubmitSpan({ peer: "net", skill: "qa", taskId: "t-1", contextId: "c-1" });
    const submitCtx = submit.spanContext();
    const startMs = Date.now() - 5_000;
    const endMs = startMs + 2_500;
    recordPeerTask({
      peer: "net",
      skill: "qa",
      taskId: "t-1",
      state: "completed",
      attempts: 2,
      startMs,
      endMs,
      submit,
      captureContent: false,
      question: "why?",
      answer: "because",
    });
    submit.end();
    const spans = await flushed();
    const s = spans.find((x) => x.name === "invoke_agent net")!;
    expect(s.kind).toBe(SpanKind.CLIENT);
    expect(ms(s.startTime)).toBe(startMs);
    expect(Math.round(s.duration[0] * 1000 + s.duration[1] / 1e6)).toBe(2_500);
    expect(s.links).toHaveLength(1);
    expect(s.links[0]!.context.traceId).toBe(submitCtx.traceId);
    expect(s.links[0]!.context.spanId).toBe(submitCtx.spanId);
    // The Pod that submitted also ends the task: the peer call hangs under the submit span in the triage trace.
    expect(s.parentSpanContext?.traceId).toBe(submitCtx.traceId);
    expect(s.parentSpanContext?.spanId).toBe(submitCtx.spanId);
    expect(s.attributes).toMatchObject({
      "gen_ai.operation.name": "invoke_agent",
      "gen_ai.agent.name": "net",
      "neotags.peer.name": "net",
      "neotags.peer.skill": "qa",
      "neotags.peer.task_id": "t-1",
      "neotags.peer.state": "completed",
      "neotags.peer.attempts": 2,
    });
    // Without captureContent the question and answer never reach the span.
    expect(s.attributes["gen_ai.input.messages"]).toBeUndefined();
    expect(s.attributes["gen_ai.output.messages"]).toBeUndefined();
    expect(s.status.code).toBe(SpanStatusCode.UNSET);
  });

  it("keeps invoke_agent <peer> in the triage trace when the submit span was created under it", async () => {
    const triage = startTriageSpan({
      record: "triage/2026-12-06/C1-1",
      firing: "f1",
      sessionId: "s1",
      alert: { name: "a", id: "id", org: "default", status: "firing", priority: 3, identity: "alert", baseUrl: "https://o2.example.com/" },
      requested: false,
      channel: "C1",
    });
    let submitCtx!: SpanContext;
    withSpan(triage, () => {
      const submit = startPeerSubmitSpan({ peer: "net", skill: "qa", taskId: "t-3", contextId: "c-1" });
      submitCtx = submit.spanContext();
      recordPeerTask({
        peer: "net",
        skill: "qa",
        taskId: "t-3",
        state: "completed",
        attempts: 1,
        startMs: 1_000,
        endMs: 2_000,
        submit,
        captureContent: false,
      });
      submit.end();
    });
    triage.end();
    const spans = await flushed();
    const task = spans.find((x) => x.name === "invoke_agent net")!;
    expect(task.spanContext().traceId).toBe(triage.spanContext().traceId);
    expect(task.parentSpanContext?.spanId).toBe(submitCtx.spanId);
    expect(task.links.map((l) => l.context.spanId)).toEqual([submitCtx.spanId]);
  });

  it("records redacted question and answer only when captureContent is on, and marks failed tasks as errors", async () => {
    recordPeerTask({
      peer: "net",
      skill: "qa",
      taskId: "t-2",
      state: "failed",
      attempts: 1,
      startMs: 1_000,
      endMs: 2_000,
      captureContent: true,
      question: "token: AKIAIOSFODNN7EXAMPLE",
      answer: "password=hunter2-very-secret",
    });
    const [s] = await flushed();
    const input = JSON.parse(String(s!.attributes["gen_ai.input.messages"])) as { role: string; content: string }[];
    const output = JSON.parse(String(s!.attributes["gen_ai.output.messages"])) as { role: string; content: string }[];
    expect(input).toEqual([{ role: "user", content: "token: [REDACTED]" }]);
    expect(output).toEqual([{ role: "assistant", content: "password=[REDACTED]" }]);
    expect(s!.status.code).toBe(SpanStatusCode.ERROR);
    expect(s!.attributes["error.type"]).toBe("peer_failed");
    expect(s!.parentSpanContext).toBeUndefined();
    expect(s!.links).toEqual([]);
  });

  it("starts a peer_relay span per operation, linked or parented on the task's traceparent", async () => {
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const spanId = "00f067aa0ba902b7";
    const sampled = startRelaySpan("pull", { peer: "net", traceparent: `00-${traceId}-${spanId}-01` });
    endRelaySpan(sampled, { status: 200 });
    // An unsampled caller trace is linked rather than parented so its sampling decision does not drop our span.
    const unsampled = startRelaySpan("hello", { peer: "net", traceparent: `00-${traceId}-${spanId}-00` });
    endRelaySpan(unsampled, { status: 422, code: "invalid_body" });
    const spans = await flushed();
    const pull = spans.find((s) => s.name === "peer_relay pull")!;
    expect(pull.kind).toBe(SpanKind.SERVER);
    expect(pull.spanContext().traceId).toBe(traceId);
    expect(pull.parentSpanContext?.spanId).toBe(spanId);
    expect(pull.attributes).toMatchObject({ "neotags.peer.name": "net", "neotags.peer.status": 200 });
    expect(pull.status.code).not.toBe(SpanStatusCode.ERROR);
    const hello = spans.find((s) => s.name === "peer_relay hello")!;
    expect(hello.parentSpanContext).toBeUndefined();
    expect(hello.links.map((l) => l.context.spanId)).toEqual([spanId]);
    expect(hello.attributes).toMatchObject({ "gen_ai.agent.name": "net", "neotags.peer.status": 422, "neotags.peer.code": "invalid_body" });
  });

  it("marks a relay 5xx reply as an error with the code", async () => {
    const s = startRelaySpan("pull", {});
    endRelaySpan(s, { status: 503, code: "shutting_down" });
    const [span] = await flushed();
    expect(span!.status.code).toBe(SpanStatusCode.ERROR);
    expect(span!.attributes).toMatchObject({ "neotags.peer.status": 503, "neotags.peer.code": "shutting_down", "error.type": "relay_error" });
    expect(span!.attributes["neotags.peer.op"]).toBe("pull");
  });
});
