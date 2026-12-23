// The bot's side of the peer relay (docs/design/015-peer-agents.md §3.3, §5.2): lists the peers a run or entry may
// consult and waits for one peer task, turned into a plain outcome for its caller. The store keeps the state machine;
// this module redacts the question, signs the requester, polls 500 ms, and cancels on abort or its local deadline.

import type { Span } from "@opentelemetry/api";
import type { Logger } from "pino";
import type { Config } from "../config/index.js";
import { redact } from "../integrations/redact.js";
import { recordPeerTask, startPeerSubmitSpan, traceparentOf } from "../telemetry/spans.js";
import { uuidv7 } from "./ids.js";
import type { RequesterIdentity, RequesterSigner } from "./jwt.js";
import type { PeerMetrics, PeerOutcomeLabel } from "./metrics.js";
import { PeerStoreUnavailable, TERMINAL } from "./store.js";
import { peerImageKey, type ImageMime, type PeerChoice, type PeerMessage, type PeerTaskRecord, type PeerTaskStore, type StoredCard, type SubmitResult } from "./types.js";

/** Where a run answers from: which source, and the Slack channel/DM user or O2 user it answers. */
export interface PeerPlace {
  source: "slack" | "o2" | "triage";
  /** Slack channel id (slack, triage); absent for a DM and O2. */
  channel?: string;
  dm?: boolean;
  /** Slack user id (slack) or O2 user (o2). */
  user?: string;
  lang: "en" | "zh";
}

export interface ConsultPeer {
  name: string;
  displayName: string;
  description: string;
  notFor: string;
  skills: { name: string; kind: string; deadlineSec: number; params?: Record<string, unknown>; cardText?: string }[];
}

export interface PeerCall {
  peer: string;
  skill: string;
  question: string;
  params?: Record<string, unknown>;
  contextId: string;
  requester: RequesterIdentity;
  deadlineMs: number;
  signal?: AbortSignal;
  traceparent?: string;
}

export type PeerOutcome =
  | {
      state: "completed";
      taskId: string;
      text: string;
      detail?: string;
      data?: unknown;
      table?: { columns: string[]; rows: string[][] };
      images: { key: string; name: string; mimeType: ImageMime }[];
      durationMs: number;
      attempts: number;
    }
  | { state: "needs_input"; taskId: string; question: string; choices: PeerChoice[]; durationMs: number }
  | { state: "failed" | "rejected" | "canceled"; taskId: string; reason: string; durationMs: number }
  | { state: "timeout"; taskId: string; durationMs: number }
  | { state: "unavailable" | "busy" | "context_busy"; reason: string };

const CARD_TTL_MS = 30_000;
/** The waiter's slack past the task deadline: the store's record may still be settling at the deadline itself. */
const LOCAL_GRACE_MS = 2_000;

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let timer: NodeJS.Timeout | undefined;
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** Peers reachable by `consult` on a channel, and the one waiting call per peer task. */
export class Delegator {
  private readonly now: () => number;
  private readonly sleep: (ms: number, s?: AbortSignal) => Promise<void>;
  private readonly pollMs: number;
  private readonly cards = new Map<string, { card: StoredCard | undefined; at: number }>();
  // One task per peer and context: a second call on the same context waits here instead of tripping context_busy.
  private readonly chains = new Map<string, Promise<void>>();

  constructor(
    private readonly o: {
      cfg: Pick<Config, "peers" | "peerRelay" | "bot">;
      store: PeerTaskStore;
      signer: RequesterSigner;
      metrics?: PeerMetrics;
      captureContent: boolean;
      log: Pick<Logger, "info" | "warn">;
      now?: () => number;
      sleep?: (ms: number, s?: AbortSignal) => Promise<void>;
      pollMs?: number;
    },
  ) {
    this.now = o.now ?? Date.now;
    this.sleep = o.sleep ?? defaultSleep;
    this.pollMs = o.pollMs ?? 500;
  }

  /**
   * A 30-second cache of a peer's card: consultable() and kind lookup run per call and per run. A store outage is
   * not cached as absence: a transient outage must not hide the peer from consult for the next 30 s (design 015 §5.4).
   */
  private async card(peer: string): Promise<{ ok: true; card: StoredCard | undefined } | { ok: false }> {
    const t = this.now();
    const hit = this.cards.get(peer);
    if (hit && t - hit.at < CARD_TTL_MS) return { ok: true, card: hit.card };
    try {
      const card = await this.o.store.card(peer);
      this.cards.set(peer, { card, at: t });
      return { ok: true, card };
    } catch (err) {
      if (!(err instanceof PeerStoreUnavailable)) throw err;
      return { ok: false };
    }
  }

  /** Whether a peer is allowed in this place: open everywhere, or the place's channel/DM user is listed. O2 has no channel. */
  private allowed(peer: Config["peers"][string], place: PeerPlace): boolean {
    if (place.source === "o2") return true;
    if (!peer.allowedChannels.length && !peer.allowedDmUsers.length) return true;
    return place.dm ? !!place.user && peer.allowedDmUsers.includes(place.user) : !!place.channel && peer.allowedChannels.includes(place.channel);
  }

  /**
   * Peers with state on, mode consult (or delegate when `only` names the peer, for its peer route), offered in
   * place.source, allowed in the place, in `only` when given, skills = registry ∩ card readOnly (card cached 30 s). An
   * allowed peer whose card could not be read because the store is unavailable is returned in `unreachable` rather than
   * silently dropped, so the run can name what it could not see (014 §8, 015 §5.4 amendment). A peer named in `only`
   * whose card is gone is also unreachable: its route must still state the blind spot.
   */
  async consultable(place: PeerPlace, only?: readonly string[]): Promise<{ peers: ConsultPeer[]; unreachable: string[] }> {
    const out: ConsultPeer[] = [];
    const unreachable: string[] = [];
    for (const [name, peer] of Object.entries(this.o.cfg.peers)) {
      if (peer.state !== "on") continue;
      if (only ? !peer.mode.includes("delegate") : !peer.mode.includes("consult")) continue;
      if (!peer.entries.includes(place.source)) continue;
      if (only && !only.includes(name)) continue;
      if (!this.allowed(peer, place)) continue;
      const found = await this.card(name);
      if (!found.ok) {
        unreachable.push(name);
        continue;
      }
      const stored = found.card;
      if (!stored) {
        if (only) unreachable.push(name);
        continue;
      }
      const skills: ConsultPeer["skills"] = [];
      for (const skillName of peer.skills) {
        const cardSkill = stored.card.skills.find((s) => s.name === skillName);
        if (!cardSkill || cardSkill.readOnly !== true) continue;
        skills.push({
          name: cardSkill.name,
          kind: cardSkill.kind,
          deadlineSec: cardSkill.deadlineSec,
          ...(cardSkill.params && { params: cardSkill.params }),
          ...(cardSkill.description && { cardText: cardSkill.description }),
        });
      }
      if (!skills.length) {
        if (only) unreachable.push(name);
        continue;
      }
      out.push({
        name,
        displayName: peer.displayName,
        description: peer.description,
        notFor: peer.notFor,
        skills,
      });
      this.o.metrics?.offered(name, place.source);
    }
    return { peers: out, unreachable };
  }

  /** The peer's configured `timeoutSec`: the upper bound on any task deadline, the same for every skill. */
  timeoutSec(peer: string): number | undefined {
    return this.o.cfg.peers[peer]?.timeoutSec;
  }

  /** The peer's pool kind for a skill: the card's kind, or the conventions when the card is gone. */
  private async kindOf(peer: string, skill: string): Promise<string> {
    const found = await this.card(peer);
    const kind = found.ok ? found.card?.card.skills.find((s) => s.name === skill)?.kind : undefined;
    return kind ?? (skill === "qa" ? "ask" : "path");
  }

  /** Serialise tasks per peer and context: the next call starts once the previous one ends. */
  private async serialise<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    const next = prev.then(() => mine);
    this.chains.set(key, next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.chains.get(key) === next) this.chains.delete(key);
    }
  }

  /** Redact question → sign → submit → poll 500 ms → cancel on abort or local deadline; one log line at the end. */
  call(c: PeerCall): Promise<PeerOutcome> {
    return this.serialise(`${c.peer}\u0000${c.contextId}`, () => this.run(c));
  }

  private async run(c: PeerCall): Promise<PeerOutcome> {
    const startMs = this.now();
    const taskId = uuidv7(startMs);
    const peer = this.o.cfg.peers[c.peer];
    // The peer's own timeout bounds every task, whatever the caller allowed.
    const deadlineMs = Math.min(c.deadlineMs, (peer?.timeoutSec ?? 1200) * 1000);
    const kind = await this.kindOf(c.peer, c.skill);
    const queueWaitSec = peer?.queueWaitSec[c.skill] ?? peer?.queueWaitSec[kind] ?? peer?.queueWaitSec.default ?? 60;
    const question = redact(c.question).text;
    const submitSpan = startPeerSubmitSpan({ peer: c.peer, skill: c.skill, taskId, contextId: c.contextId });
    const parts: PeerMessage["parts"] = [{ kind: "text", text: question }];
    if (c.params) parts.push({ kind: "data", data: c.params });
    const submitTrace = traceparentOf(submitSpan);
    let result: SubmitResult;
    try {
      const token = this.o.signer.sign({
        requester: c.requester,
        peer: c.peer,
        skill: c.skill,
        taskId,
        contextId: c.contextId,
        deadlineSec: Math.max(1, Math.ceil(deadlineMs / 1000)),
      });
      result = await this.o.store.submit(
        {
          taskId,
          peer: c.peer,
          kind,
          skill: c.skill,
          contextId: c.contextId,
          message: { kind: "message", role: "user", messageId: uuidv7(startMs), contextId: c.contextId, taskId, parts },
          requester: { ...c.requester, token },
          ...(c.traceparent && { traceparent: c.traceparent }),
          ...(submitTrace && { submitTrace }),
          deadlineMs,
          queueWaitMs: queueWaitSec * 1000,
          mode: "wait",
        },
        { maxQueued: this.o.cfg.peerRelay.maxQueued },
      );
    } catch (err) {
      submitSpan.end();
      if (!(err instanceof PeerStoreUnavailable)) throw err;
      return this.refused(c, { state: "unavailable", reason: "the peer task store is unavailable" }, startMs);
    }
    if (!result.ok) {
      submitSpan.end();
      const refused: PeerOutcome =
        result.why === "down"
          ? { state: "unavailable", reason: `peer is down; ask in ${peer?.owner.slack ?? "its team channel"}` }
          : result.why === "busy"
            ? { state: "busy", reason: "peer queue is full" }
            : { state: "context_busy", reason: "peer is busy with the previous task on this context" };
      return this.refused(c, refused, startMs);
    }
    submitSpan.end();

    const localDeadline = startMs + deadlineMs + LOCAL_GRACE_MS;
    let record: PeerTaskRecord | undefined;
    for (;;) {
      if (c.signal?.aborted) {
        await this.cancelQuietly(c.peer, taskId, "aborted");
        return this.ended(
          c,
          startMs,
          submitSpan,
          await this.attempts(c.peer, taskId, record),
          { state: "canceled", taskId, reason: "aborted", durationMs: this.now() - startMs },
          question,
        );
      }
      if (this.now() >= localDeadline) {
        await this.cancelQuietly(c.peer, taskId, "timeout");
        return this.ended(c, startMs, submitSpan, await this.attempts(c.peer, taskId, record), { state: "timeout", taskId, durationMs: this.now() - startMs }, question);
      }
      try {
        const s = await this.o.store.state(c.peer, taskId);
        // Poll only the state while the task runs; read the whole record once when it ends (one LRANGE/JSON parse).
        if (s && TERMINAL.has(s)) record = await this.o.store.get(c.peer, taskId);
      } catch (err) {
        if (!(err instanceof PeerStoreUnavailable)) throw err;
        // No memory fallback (004 amendment): keep polling until the local deadline, then report a timeout.
      }
      if (record && TERMINAL.has(record.state)) break;
      await this.sleep(Math.min(this.pollMs, Math.max(1, localDeadline - this.now())), c.signal);
    }

    const durationMs = (record.endedAt ?? this.now()) - startMs;
    const outcome = toOutcome(taskId, record, durationMs);
    return this.ended(c, startMs, submitSpan, record.attempt, outcome, question);
  }

  /** Best-effort attempt count for a task abandoned at the local deadline or by abort; 0 when the store is unavailable. */
  private async attempts(peer: string, taskId: string, record: PeerTaskRecord | undefined): Promise<number> {
    if (record) return record.attempt;
    try {
      return (await this.o.store.get(peer, taskId))?.attempt ?? 0;
    } catch (err) {
      if (!(err instanceof PeerStoreUnavailable)) throw err;
      return 0;
    }
  }

  private async cancelQuietly(peer: string, taskId: string, reason: string): Promise<void> {
    try {
      await this.o.store.cancel(peer, taskId, reason);
    } catch (err) {
      if (!(err instanceof PeerStoreUnavailable)) throw err;
    }
  }

  /** Log and count a call that never became a task (down, busy, context busy, store unavailable). */
  private refused(c: PeerCall, outcome: PeerOutcome, startMs: number): PeerOutcome {
    const label: PeerOutcomeLabel = outcome.state === "unavailable" ? "unavailable" : "busy";
    this.o.metrics?.ended(c.peer, label);
    this.o.log.warn({ peer: c.peer, skill: c.skill, state: outcome.state, ms: this.now() - startMs }, "peer task refused");
    return outcome;
  }

  /** One log line, one metric and one invoke_agent span per submitted task, none carrying the question or answer. */
  private ended(c: PeerCall, startMs: number, submitSpan: Span, attempts: number, outcome: PeerOutcome, question?: string): PeerOutcome {
    const endMs = this.now();
    if ("taskId" in outcome) {
      recordPeerTask({
        peer: c.peer,
        skill: c.skill,
        taskId: outcome.taskId,
        state: outcome.state,
        attempts,
        startMs,
        endMs,
        submit: submitSpan,
        captureContent: this.o.captureContent,
        ...(question !== undefined && { question }),
        ...(outcome.state === "completed" && { answer: outcome.text }),
      });
      this.o.metrics?.ended(c.peer, outcome.state);
      const fields = { peer: c.peer, skill: c.skill, taskId: outcome.taskId, state: outcome.state, attempts, durationMs: "durationMs" in outcome ? outcome.durationMs : endMs - startMs };
      if (outcome.state === "completed" || outcome.state === "needs_input") this.o.log.info(fields, "peer task ended");
      else this.o.log.warn(fields, "peer task ended");
    }
    return outcome;
  }
}

function toOutcome(taskId: string, r: PeerTaskRecord, durationMs: number): PeerOutcome {
  if (r.state === "completed") {
    let text = "";
    let detail: string | undefined;
    let data: unknown;
    let table: { columns: string[]; rows: string[][] } | undefined;
    let images: { key: string; name: string; mimeType: ImageMime }[] = [];
    for (const a of r.artifacts) {
      if (a.name === "answer") text = a.parts[0]?.text ?? text;
      else if (a.name === "detail") detail = a.parts[0]?.text;
      else if (a.name === "data") data = a.parts[0]?.data;
      else if (a.name === "table") {
        const d = a.parts[0]?.data;
        if (d) table = { columns: d.columns, rows: d.rows };
      } else if (a.name === "image") {
        const f = a.parts[0]?.file;
        if (!f) continue;
        const mimeType = f.mimeType;
        images.push({ key: peerImageKey(r.peer, taskId, f.fileId, mimeType), name: f.name, mimeType });
      }
    }
    return {
      state: "completed",
      taskId,
      text,
      ...(detail !== undefined && { detail }),
      ...(data !== undefined && { data }),
      ...(table && { table }),
      images,
      durationMs,
      attempts: r.attempt,
    };
  }
  if (r.state === "needs_input") {
    const f = r.final;
    return {
      state: "needs_input",
      taskId,
      question: f && f.state === "INPUT_REQUIRED" ? f.question : "",
      choices: f && f.state === "INPUT_REQUIRED" ? (f.choices ?? []) : [],
      durationMs,
    };
  }
  const reason = r.reason ?? (r.final && "reason" in r.final ? r.final.reason : undefined) ?? r.state;
  return { state: r.state as "failed" | "rejected" | "canceled", taskId, reason, durationMs };
}
