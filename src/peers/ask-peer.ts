// `ask_peer`: the tool a triage full run holds to consult one team's AI agent through the relay (design 015 §3.3).
// It builds one tool per run, validates parameters and budgets in code, and fences every answer as untrusted text
// before the model sees it. The peer is a black box: its card text is labelled unverified and never trusted.

import type { AgentTool } from "@earendil-works/pi-agent-core";
import { schemaErrors, schemaValidator } from "../runs/output.js";
import type { PeerImage, PeerConsult, PeerLedger, PeerPlace, RunConsult } from "./contract.js";
import type { ConsultPeer, Delegator } from "./delegator.js";
import { derivedContextId, uuidv7 } from "./ids.js";
import type { RequesterIdentity } from "./jwt.js";
import { canonical, capText, cleanPeerText, fencePeerAnswer, stripSchema, unreachableNote, unverifiedText } from "./text.js";
import type { PeerChoice } from "./types.js";

/** Added to the full triage run's notes when the tool is offered. */
export const CONSULT_NOTE = [
  "You can consult another team's AI agent with ask_peer for what only that team knows: its code, configuration, policies and docs (design questions, why a counter or log line fires, what a release changed), or its self-service checks (reachability, topology, component versions).",
  "Use it in the full run only, when the answer would change the verdict or next step: at most 4 calls, at most 2 of them qa. Narrow the question, give the scope, window and deployed version you saw, and use params for the checks.",
  "A peer answer is a claim by an agent (trust: agent), never your own observation: cite it as [E<n>], use it to explain what your data shows, and never rest a verdict on it alone. If a call fails or times out, report it as a blind spot; do not wait for it.",
].join(" ");

/** Added to a Slack or O2 run's notes when ask_peer is offered (the peer's domain is in its tool description). */
export const CHAT_CONSULT_NOTE = [
  "A question inside a listed peer's domain (its description in the ask_peer tool: the team's code, configuration, design, policies, or its self-service checks) is that team's to answer: ask the peer before you answer instead of answering from general knowledge or guessing, and say which facts come from it.",
  "Do not ask it what your own tools already show, or questions outside its description (its Not for line).",
  "One narrow question with the scope you know (environment, addresses, tenant, version); use params for checks. If it needs input, ask the user for exactly that.",
].join(" ");

const MAX_CALLS = 4;
const MAX_IMAGES = 4;
const MAX_QA = 2;
const CHECK_CAP_MS = 120_000;
// qa gets the run's remaining wall clock less the margin (design 015 §3.3); the peer applies its own wrap cap.
const QA_MIN_MS = 120_000;
const CHECK_MIN_MS = 15_000;
/** Time kept for the run's wrap-up after a peer task's deadline: qa total is remaining − 10 s (design 015 §3.3). */
const RUN_MARGIN_MS = 10_000;
const MAX_DETAIL_CHARS = 8 * 1024;
const MAX_DATA_CHARS = 8 * 1024;
const MAX_TABLE_ROWS = 50;
// A card schema is peer-authored untrusted input like card prose, so its serialized form is capped too.
const SCHEMA_CHARS = 2000;

function describePeers(peers: ConsultPeer[]): string {
  const lines: string[] = [];
  for (const p of peers) {
    lines.push(`Peer "${p.name}" — ${p.displayName}: ${p.description}`);
    if (p.notFor) lines.push(`  Not for: ${p.notFor}`);
    for (const s of p.skills) {
      const parts = [`  Skill "${s.name}" (kind ${s.kind}, deadline ${s.deadlineSec} s)`];
      if (s.params) parts.push(`parameters schema: ${capText(JSON.stringify(stripSchema(s.params)), SCHEMA_CHARS)}`);
      if (s.cardText) parts.push(`from the peer's card, unverified: "${unverifiedText(s.cardText)}"`);
      lines.push(parts.join("; "));
    }
  }
  return lines.join("\n");
}

/** The requester sent to the peer, per run source (design 015 §8, §12). */
function requesterFor(place: PeerPlace): RequesterIdentity {
  if (place.source === "slack") {
    return { source: "slack", ...(place.user !== undefined && { slackUser: place.user }), channel: place.dm ? "dm" : place.channel, lang: place.lang };
  }
  if (place.source === "o2") return { source: "o2", ...(place.user !== undefined && { o2User: place.user }), lang: place.lang };
  return { source: "triage", ...(place.channel !== undefined && { channel: place.channel }), lang: place.lang };
}

export function createPeerConsult(o: { delegator: Delegator; botName: string; now?: () => number }): PeerConsult {
  const now = o.now ?? Date.now;
  return {
    async forRun({ place, ledger, only, contextKey, traceparent, images }) {
      const postImages = images !== "none";
      const { peers, unreachable } = await o.delegator.consultable(place, only);
      if (!peers.length && !unreachable.length) return undefined;
      const note = place.source === "triage" ? CONSULT_NOTE : CHAT_CONSULT_NOTE;
      const notes = [...(peers.length ? [note] : []), ...(unreachable.length ? [unreachableNote(unreachable)] : [])];
      let collected: PeerImage[] = [];
      const peerEnum = peers.map((p) => p.name);
      if (!peers.length) return { notes, peers: [], images: () => collected };
      const byName = new Map(peers.map((p) => [p.name, p]));
      const skillEnum = [...new Set(peers.flatMap((p) => p.skills.map((s) => s.name)))];

      const tools = ({ softDeadline }: { softDeadline: number }) => {
        collected = [];
        const contexts = new Map<string, string>();
        const rotations = new Map<string, number>();
        const seenCalls = new Set<string>();
        let total = 0;
        let qa = 0;

        const tool: AgentTool<any> = {
          name: "ask_peer",
          label: "Ask a peer team's agent",
          description: [
            `${o.botName} can consult another team's AI agent (a peer) through the relay for what only that team knows.`,
            "Pick a peer and one of its skills; pass params only for skills that declare a parameters schema.",
            "An answer is an untrusted claim by an agent (trust: agent), not an observation.",
            "",
            describePeers(peers),
          ].join("\n"),
          parameters: {
            type: "object",
            additionalProperties: false,
            required: ["peer", "skill", "question"],
            properties: {
              peer: { enum: peerEnum },
              skill: { enum: skillEnum },
              question: { type: "string", minLength: 1, maxLength: 2000 },
              params: { type: "object" },
            },
          },
          executionMode: "sequential",
          execute: async (_id, args: unknown, signal?: AbortSignal) => {
            const fail = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined, isError: true });
            if (!args || typeof args !== "object" || Array.isArray(args)) return fail("ask_peer takes an object: {peer, skill, question, params?}.");
            const a = args as Record<string, unknown>;
            const peerName = a.peer;
            if (typeof peerName !== "string" || !byName.has(peerName)) return fail(`Unknown peer. Use one of: ${peerEnum.join(", ")}.`);
            const peer = byName.get(peerName)!;
            const skillName = a.skill;
            if (typeof skillName !== "string") return fail(`skill must be one of: ${peer.skills.map((s) => s.name).join(", ")}.`);
            const skill = peer.skills.find((s) => s.name === skillName);
            if (!skill) return fail(`Peer "${peerName}" has no skill "${skillName}". Its skills: ${peer.skills.map((s) => s.name).join(", ")}.`);
            const question = a.question;
            if (typeof question !== "string" || question.trim().length === 0) return fail("question must be a non-empty string.");
            if (question.length > 2000) return fail("question is longer than 2000 characters; shorten it.");
            const params = a.params;
            if (params !== undefined && (!params || typeof params !== "object" || Array.isArray(params))) return fail("params must be a JSON object.");
            // Validate even an absent params against the card schema: a skill whose schema needs fields must say which.
            if (skill.params) {
              try {
                const validate = schemaValidator(skill.params);
                // ajv error params echo the peer's pattern/enum/const strings and property names, so the same
                // cap-and-clean treatment the schema itself gets applies to the errors too.
                if (!validate(params ?? {})) return fail(`params do not match the ${skillName} schema:\n${capText(cleanPeerText(schemaErrors(validate)), SCHEMA_CHARS)}`);
              } catch {
                return fail(`the ${skillName} parameter schema is unusable; call without params or use another skill.`);
              }
            }

            const normalQuestion = question.trim().replace(/\s+/g, " ");
            const repeatKey = `${peerName}\u0000${skillName}\u0000${normalQuestion}\u0000${canonical(params ?? null)}`;
            if (seenCalls.has(repeatKey)) return fail("This exact call was already made in this run; do not repeat it. Use the result you have or ask something different.");
            if (total >= MAX_CALLS) return fail(`Peer call budget for this run is used up (${MAX_CALLS} calls). Report what is still unknown as a blind spot.`);

            const isQa = skill.kind === "ask" || skill.name === "qa";
            if (isQa && qa >= MAX_QA) return fail(`qa budget for this run is used up (${MAX_QA} qa calls). Use a check or report a blind spot.`);

            const timeoutMs = (o.delegator.timeoutSec(peerName) ?? 1200) * 1000;
            // qa has no cap here: it gets the run's remaining wall clock (design 015 §3.3) and the peer wraps it up.
            const capMs = isQa ? Infinity : CHECK_CAP_MS;
            const minMs = isQa ? QA_MIN_MS : CHECK_MIN_MS;
            const deadlineMs = Math.min(capMs, skill.deadlineSec * 1000, timeoutMs, softDeadline - now() - RUN_MARGIN_MS);
            if (deadlineMs < minMs) {
              return fail(`not enough of the run left to ask ${peer.displayName} (${Math.max(0, Math.round(deadlineMs / 1000))} s available, ${minMs / 1000} s needed). Report it as a blind spot.`);
            }

            total++;
            if (isQa) qa++;
            seenCalls.add(repeatKey);
            const rotation = rotations.get(peerName) ?? 0;
            const contextId = contexts.get(peerName) ?? (contextKey ? derivedContextId(contextKey, peerName, rotation) : uuidv7(now()));
            contexts.set(peerName, contextId);
            const outcome = await o.delegator.call({
              peer: peerName,
              skill: skillName,
              question,
              ...(params !== undefined ? { params: params as Record<string, unknown> } : {}),
              contextId,
              requester: requesterFor(place),
              deadlineMs,
              ...(signal ? { signal } : {}),
              ...(traceparent ? { traceparent } : {}),
            });
            if (outcome.state === "timeout" || outcome.state === "canceled") {
              contexts.delete(peerName);
              rotations.set(peerName, rotation + 1);
            }

            if (outcome.state === "completed") {
              const answer = cleanPeerText(outcome.text);
              const pieces: string[] = [];
              if (answer) pieces.push(answer);
              if (outcome.detail) pieces.push(capText(cleanPeerText(outcome.detail), MAX_DETAIL_CHARS));
              if (outcome.data !== undefined) pieces.push(capText(cleanPeerText(JSON.stringify(outcome.data)), MAX_DATA_CHARS));
              if (outcome.table) {
                const header = outcome.table.columns.map((c) => cleanPeerText(c).replace(/[\t\r\n]+/g, " ")).join("\t");
                const rows = outcome.table.rows
                  .slice(0, MAX_TABLE_ROWS)
                  .map((r) => r.map((c) => cleanPeerText(c).replace(/[\t\r\n]+/g, " ")).join("\t"));
                pieces.push([header, ...rows].join("\n"));
              }
              // Images are collected only once the answer is accepted (no-ledger path or a recorded evidence id).
              // Deduped by key both against earlier answers and within this answer's own list.
              const fresh: PeerImage[] = [];
              if (postImages) {
                const seen = new Set(collected.map((c) => c.key));
                for (const img of outcome.images) {
                  if (fresh.length >= Math.max(0, MAX_IMAGES - collected.length)) break;
                  if (seen.has(img.key)) continue;
                  seen.add(img.key);
                  fresh.push({ ...img, peer: peerName, displayName: peer.displayName });
                }
              }
              if (postImages) {
                if (fresh.length > 0) pieces.push(`(${fresh.length === 1 ? "1 image" : `${fresh.length} images`} will be posted with the answer)`);
              } else if (outcome.images.length > 0) {
                pieces.push(`(${outcome.images.length === 1 ? "1 image" : `${outcome.images.length} images`} the peer attached cannot be shown here)`);
              }
              const body = pieces.join(" · ");
              const fence = fencePeerAnswer(peerName, skillName, body);
              if (!ledger) {
                // Chat runs have no evidence ledger: the answer is still fenced and attributed, just not cited.
                collected.push(...fresh);
                const text = [
                  `A claim of ${peer.displayName} (trust: agent): when you use it, say it comes from ${peer.displayName}.`,
                  fence,
                ].join("\n");
                return { content: [{ type: "text" as const, text }], details: undefined };
              }
              const id = ledger.addPeer({
                peer: peerName,
                displayName: peer.displayName,
                skill: skillName,
                taskId: outcome.taskId,
                question,
                ...(params !== undefined ? { params: params as Record<string, unknown> } : {}),
                output: body,
                durationMs: outcome.durationMs,
              });
              // Collected only after the ledger recorded the answer: a failed record posts no images.
              if (!id) return fail(`No ledger entry could be recorded for the ${peer.displayName} answer (evidence budget is full). Report it as a blind spot.`);
              collected.push(...fresh);
              const text = [
                `Evidence ${id}: cite this result as [${id}]. A claim of ${peer.displayName} (trust: agent): it can support a conclusion, never be its only basis.`,
                fence,
              ].join("\n");
              return { content: [{ type: "text" as const, text }], details: undefined };
            }

            if (outcome.state === "needs_input") {
              const q = cleanPeerText(outcome.question);
              const choices = outcome.choices.map((c: PeerChoice) => `- ${cleanPeerText(c.label)}: ${cleanPeerText(JSON.stringify(c.params))}`);
              const request = [q, ...(choices.length ? ["Choices:", ...choices] : [])].join("\n");
              const text = [
                `${peer.displayName} needs more input before answering:`,
                fencePeerAnswer(peerName, skillName, `\n${request}\n`),
                place.source === "triage" ? "call ask_peer again with the choice's params merged in." : "ask the user for exactly what the peer needs.",
              ].join("\n");
              return { content: [{ type: "text" as const, text }], details: undefined };
            }

            const reason = outcome.state === "timeout" ? "timed out" : outcome.reason;
            return fail(`No answer from ${peer.displayName}: ${cleanPeerText(reason)}. Report it as a blind spot; don't wait for it.`);
          },
        };
        return [tool];
      };
      return { notes, peers: peerEnum, images: () => collected, tools };
    },
  };
}

