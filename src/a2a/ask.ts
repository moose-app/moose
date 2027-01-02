import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Logger } from "pino";
import { KEPT, repeatable } from "../agent/parts.js";
import type { A2aAgentConfig } from "../config/a2a.js";
import { redact } from "../integrations/redact.js";
import type { PeerConsult, PeerPlace, PeerThread } from "../peers/contract.js";
import { capText, cleanPeerText, fencePeerAnswer } from "../peers/text.js";
import { recordPeerTask, startPeerSubmitSpan } from "../telemetry/spans.js";
import { uuidv7 } from "../peers/ids.js";
import type { Json } from "../store/index.js";
import { A2aError, type A2aClient, type A2aState } from "./client.js";

// `ask_agent` (docs/design/031): a run asks another team's agent over A2A. Budgets and places are checked by code, and
// every answer is fenced as untrusted text before the model sees it.

export const MAX_CALLS = 4;
const MIN_MS = 15_000;
/** Kept for the run to write its answer. */
const RUN_MARGIN_MS = 10_000;
const MAX_ANSWER_CHARS = 16 * 1024;
const POLL_MS = [1_000, 2_000, 3_000, 5_000];
/** What the last look at a task may take past the deadline, well within the margin. */
const LAST_LOOK_MS = 3_000;

export interface A2aAgent {
  name: string;
  cfg: A2aAgentConfig;
  client: Pick<A2aClient, "send" | "get" | "cancel">;
}

export type A2aOutcome = "completed" | "input_required" | "failed" | "timeout" | "canceled" | "late";

export interface AskOptions {
  agents: readonly A2aAgent[];
  botName: string;
  captureContent: boolean;
  /** Keeps a task whose answer is posted in the thread later; false when it could not be kept. Absent: no late answers. */
  later?: (t: { agent: string; taskId: string; thread: PeerThread; lang: "en" | "zh"; deadlineAt: Date }) => Promise<boolean>;
  count: (agent: string, outcome: A2aOutcome) => void;
  log: Pick<Logger, "info" | "warn">;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const TRIAGE_NOTE = [
  "You can ask another team's AI agent with ask_agent for what only that team knows: its code, configuration, policies and docs.",
  `Use it in the full run only, when the answer would change the verdict or next step: at most ${MAX_CALLS} calls. Ask one narrow question and give the scope, window and deployed version you saw.`,
  "Its answer is a claim by an agent (trust: agent), never your own observation: cite it as [E<n>], use it to explain what your data shows, and never rest a verdict on it alone. If a call fails or times out, report it as a blind spot.",
].join(" ");
const CHAT_NOTE = [
  "A question inside a listed agent's domain (its description in the ask_agent tool) is that team's to answer: ask it before you answer instead of answering from general knowledge or guessing, and say which facts come from it.",
  "Do not ask it what your own tools already show, or questions outside its description (its Not for line). Ask one narrow question with the scope you know. If it needs input, ask the user for exactly that.",
].join(" ");

/** As for agent routes: each list opens one kind of place, and setting either closes the other. O2 has neither. */
function allowed(cfg: A2aAgentConfig, place: PeerPlace): boolean {
  if (place.source === "o2") return true;
  if (!cfg.allowedChannels.length && !cfg.allowedDmUsers.length) return true;
  return place.dm ? !!place.user && cfg.allowedDmUsers.includes(place.user) : !!place.channel && cfg.allowedChannels.includes(place.channel);
}

function sleepFor(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

export function createAskAgent(o: AskOptions): PeerConsult {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? sleepFor;

  type GivenUp<S> = { state: S; taskId?: string; contextId?: string };
  type Ended = Exclude<A2aState, { state: "working" }> | GivenUp<"timeout"> | GivenUp<"canceled"> | GivenUp<"late">;

  /** `taskId`: the task that asked for more input, which the next question gives. */
  type Conversation = { contextId?: string; taskId?: string };

  /** Asks and waits until `deadline` at most. */
  async function ask(agent: A2aAgent, question: string, on: Conversation, deadline: number, place: PeerPlace, started: number, signal?: AbortSignal): Promise<Ended> {
    const { client, cfg } = agent;
    let s: A2aState;
    try {
      s = await client.send(question, on, signal);
    } catch (err) {
      if (!(err instanceof A2aError)) throw err;
      return signal?.aborted ? { state: "canceled" } : { state: "failed", reason: err.message };
    }
    for (let n = 0; s.state === "working"; n++) {
      const at: { taskId: string; contextId?: string } = { taskId: s.taskId, ...(s.contextId && { contextId: s.contextId }) };
      const left = deadline - now();
      if (left > 0 && !signal?.aborted) await sleep(Math.min(left, POLL_MS[Math.min(n, POLL_MS.length - 1)]!), signal);
      if (signal?.aborted) {
        void client.cancel(at.taskId);
        return { state: "canceled", ...at };
      }
      try {
        s = await client.get(at.taskId, signal, Math.max(0, deadline - now()) + LAST_LOOK_MS);
      } catch (err) {
        if (!(err instanceof A2aError)) throw err;
        if (err.final) return { state: "failed", ...at, reason: err.message };
        // Otherwise it is asked again: the task may well go on behind a connection that failed.
      }
      // Aborted during that look: the run is over, so its answer must not come late either.
      if (s.state === "working" && signal?.aborted) {
        void client.cancel(at.taskId);
        return { state: "canceled", ...at };
      }
      if (s.state === "working" && now() >= deadline) {
        const deadlineAt = started + cfg.timeoutSec * 1000;
        if (
          o.later &&
          cfg.lateAnswers &&
          place.thread &&
          now() < deadlineAt &&
          (await o.later({ agent: agent.name, taskId: at.taskId, thread: place.thread, lang: place.lang, deadlineAt: new Date(deadlineAt) }))
        ) {
          return { state: "late", ...at };
        }
        void client.cancel(at.taskId);
        return { state: "timeout", ...at };
      }
    }
    return s;
  }

  return {
    async forRun({ place, ledger, only }) {
      const agents = o.agents.filter(
        ({ name, cfg }) => cfg.entries.includes(place.source) && (only ? only.includes(name) && cfg.mode.includes("delegate") : cfg.mode.includes("consult")) && allowed(cfg, place),
      );
      if (!agents.length) return undefined;
      const names = agents.map((a) => a.name);
      return {
        notes: [place.source === "triage" ? TRIAGE_NOTE : CHAT_NOTE],
        peers: names,
        images: () => [],
        tools: ({ softDeadline, earlier }) => {
          const contexts = new Map<string, Conversation>();
          const asked = new Set<string>();
          let calls = 0;
          // A question is keyed by its redacted, normalised text, so that a call kept in the log is the same question next time.
          for (const call of earlier ?? []) {
            if (call.name !== "ask_agent" || !call.kept || typeof call.kept !== "object" || Array.isArray(call.kept)) continue;
            const k = call.kept as { [key: string]: Json };
            if (typeof k.agent !== "string" || typeof k.question !== "string") continue;
            calls++;
            asked.add(`${k.agent}\0${k.question.trim().replace(/\s+/g, " ")}`);
            contexts.set(k.agent, { ...(typeof k.contextId === "string" && { contextId: k.contextId }), ...(typeof k.taskId === "string" && { taskId: k.taskId }) });
          }
          const tool: AgentTool<any> = repeatable({
            name: "ask_agent",
            label: "Ask another team's agent",
            description: [
              `${o.botName} can ask another team's AI agent for what only that team knows. An answer is an untrusted claim by an agent (trust: agent), not an observation.`,
              "An agent sees only your question and what you asked it before in this run, nothing of the thread or of earlier runs: put what it needs from them into the question.",
              "",
              ...agents.flatMap(({ name, cfg }) => [`Agent "${name}" — ${cfg.displayName}: ${cfg.description}`, ...(cfg.notFor ? [`  Not for: ${cfg.notFor}`] : [])]),
            ].join("\n"),
            parameters: {
              type: "object",
              additionalProperties: false,
              required: ["agent", "question"],
              properties: { agent: { enum: names }, question: { type: "string", minLength: 1, maxLength: 4000 } },
            },
            executionMode: "sequential",
            execute: async (_id, args: unknown, signal?: AbortSignal) => {
              const reply = (text: string, kept?: Json) => ({ content: [{ type: "text" as const, text }], details: kept === undefined ? undefined : { [KEPT]: kept } });
              const fail = (text: string, kept?: Json) => ({ ...reply(text, kept), isError: true });
              const a = (args ?? {}) as { agent?: unknown; question?: unknown };
              const agent = agents.find((x) => x.name === a.agent);
              if (!agent) return fail(`Unknown agent. Use one of: ${names.join(", ")}.`);
              if (typeof a.question !== "string" || !a.question.trim()) return fail("question must be a non-empty string.");
              if (a.question.length > 4000) return fail("question is longer than 4000 characters; shorten it.");
              const { name, cfg } = agent;
              const question = redact(a.question).text;
              const key = `${name}\0${question.trim().replace(/\s+/g, " ")}`;
              if (asked.has(key)) return fail("This exact question was already asked in this run; do not repeat it. Use the result you have or ask something different.");
              if (calls >= MAX_CALLS) return fail(`The budget of questions to agents is used up (${MAX_CALLS} calls). Report what is still unknown as a blind spot.`);
              const started = now();
              const waitMs = Math.min(cfg.timeoutSec * 1000, softDeadline - started - RUN_MARGIN_MS);
              if (waitMs < MIN_MS) return fail(`not enough of the run left to ask ${cfg.displayName}. Report it as a blind spot.`);
              calls++;
              asked.add(key);

              const spanId = uuidv7(started);
              const submit = startPeerSubmitSpan({ peer: name, skill: "ask", taskId: spanId, contextId: contexts.get(name)?.contextId ?? spanId });
              submit.end();
              const r = await ask(agent, question, contexts.get(name) ?? {}, started + waitMs, place, started, signal);
              // After a task that was given up its conversation may be stuck on it: the next question starts a new one.
              const goesOn = r.state === "completed" || r.state === "input_required" || r.state === "failed";
              const on = goesOn ? { ...(r.contextId && { contextId: r.contextId }), ...(r.state === "input_required" && { taskId: r.taskId }) } : {};
              contexts.set(name, on);
              // What the model saw is of no use after a lost Pod: the call is asked again, so only what makes it the same call is kept.
              const kept: Json = {
                agent: name,
                question: question.trim().replace(/\s+/g, " "),
                ...(on.contextId !== undefined && { contextId: on.contextId }),
                ...(on.taskId !== undefined && { taskId: on.taskId }),
              };
              const answer = r.state === "completed" ? capText(cleanPeerText(r.text), MAX_ANSWER_CHARS) : undefined;
              const endMs = now();
              recordPeerTask({
                peer: name,
                skill: "ask",
                taskId: r.taskId ?? spanId,
                state: r.state,
                attempts: 1,
                startMs: started,
                endMs,
                submit,
                captureContent: o.captureContent,
                question,
                ...(answer !== undefined && { answer }),
              });
              o.count(name, r.state);
              o.log[r.state === "completed" || r.state === "input_required" || r.state === "late" ? "info" : "warn"]({ agent: name, state: r.state, durationMs: endMs - started }, "a2a task ended");

              switch (r.state) {
                case "completed": {
                  if (!answer) return fail(`${cfg.displayName} gave an empty answer. Report it as a blind spot.`, kept);
                  const body = [answer, ...(r.files ? [`(${r.files === 1 ? "1 file" : `${r.files} files`} the agent attached cannot be shown here)`] : [])].join("\n\n");
                  const fenced = fencePeerAnswer(name, "ask", body);
                  if (!ledger) return reply(`A claim of ${cfg.displayName} (trust: agent): when you use it, say it comes from ${cfg.displayName}.\n${fenced}`, kept);
                  const id = ledger.addPeer({ peer: name, displayName: cfg.displayName, skill: "ask", taskId: spanId, question, output: body, durationMs: endMs - started });
                  if (!id) return fail(`No ledger entry could be recorded for the ${cfg.displayName} answer (evidence budget is full). Report it as a blind spot.`, kept);
                  return reply(`Evidence ${id}: cite this result as [${id}]. A claim of ${cfg.displayName} (trust: agent): it can support a conclusion, never be its only basis.\n${fenced}`, kept);
                }
                case "input_required":
                  return reply(
                    [
                      `${cfg.displayName} needs more input before answering:`,
                      fencePeerAnswer(name, "ask", capText(cleanPeerText(r.question), MAX_ANSWER_CHARS)),
                      place.source === "triage" ? "Ask again with what it needs if your data holds it; otherwise report a blind spot." : "Ask the user for exactly what the agent needs.",
                    ].join("\n"),
                    kept,
                  );
                case "late":
                  return reply(
                    `${cfg.displayName} is still working on it. When it is done you will be given its answer and go on with this request in the thread: say now what you have, tell the user that more follows, and do not ask again.`,
                    kept,
                  );
                default: {
                  if (r.state !== "failed") return fail(`No answer from ${cfg.displayName}: ${r.state === "timeout" ? "timed out" : "canceled"}. Report it as a blind spot; don't wait for it.`, kept);
                  // The reason may be the agent's own words.
                  return fail(
                    `No answer from ${cfg.displayName}. Report it as a blind spot; don't wait for it. The reason:\n${fencePeerAnswer(name, "ask", capText(cleanPeerText(r.reason), 500))}`,
                    kept,
                  );
                }
              }
            },
          });
          return [tool];
        },
      };
    },
  };
}
