import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Span } from "@opentelemetry/api";
import type { Logger } from "pino";
import type { ArtifactStore } from "../artifacts/types.js";
import { schemaValidator } from "../runs/output.js";
import { MAX_EVENTS, PeerStoreUnavailable } from "../peers/store.js";
import { endRelaySpan, startRelaySpan } from "../telemetry/spans.js";
import type {
  AgentCard,
  ArtifactKind,
  HelloRequest,
  HelloResponse,
  Jwk,
  PeerArtifact,
  PeerChoice,
  PeerEvent,
  PeerFinal,
  PeerTaskStore,
  SkillCard,
} from "../peers/types.js";
import { header, HttpError, keyMatches, TRACEPARENT, type Route } from "./http.js";

// The peer relay (docs/design/015-peer-agents.md §5.3, local://peer-relay-plan.md §2a): the public API a peer
// team's agent dials out to. Everything under /peers/v1/ except the JWKS needs that peer's Bearer key, and every
// error is the relay's frozen `{detail:{code,message}}` shape.

const MAX_HELLO_BYTES = 256 * 1024;
const MAX_EVENT_BYTES = 256 * 1024;
const MAX_SMALL_BYTES = 4 * 1024;
const MAX_FILE_REQUEST_BYTES = 5 * 1024 * 1024;
const MAX_TEXT_ARTIFACT_BYTES = 64 * 1024;
const MAX_ANSWER_CHARS = 4000;
const MAX_REASON_CHARS = 500;
const MAX_QUESTION_CHARS = 1000;
const MAX_CHOICES = 20;
const MAX_TABLE_ROWS = 100;
const MAX_TABLE_COLUMNS = 20;
const POLL_TICK_MS = 500;

const PEER_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const SKILL_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
const FILE_NAME = /^[A-Za-z0-9._-]{1,100}$/;
const ARTIFACT_KINDS: Record<string, true> = { text: true, detail: true, data: true, table: true, image: true };

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);

type Op = "hello" | "pull" | "events" | "heartbeat" | "files" | "jwks" | "unknown";
type ImageMime = "image/png" | "image/jpeg";

class RelayError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly extra?: Record<string, unknown>,
    public readonly headers?: Record<string, string>,
  ) {
    super(message);
    this.name = "RelayError";
  }
}

interface Reply {
  status: number;
  body: unknown;
  code?: string;
  headers?: Record<string, string>;
}

interface RouteInfo {
  op: Op;
  taskId?: string;
  badPath?: boolean;
}

function routeInfo(path: string): RouteInfo {
  if (path === "/peers/v1/hello") return { op: "hello" };
  if (path === "/peers/v1/pull") return { op: "pull" };
  if (path === "/peers/v1/jwks.json") return { op: "jwks" };
  const m = /^\/peers\/v1\/tasks\/([^/]+)\/(events|heartbeat|files)$/.exec(path);
  if (m) {
    try {
      return { op: m[2] as Op, taskId: decodeURIComponent(m[1]!) };
    } catch {
      return { op: m[2] as Op, badPath: true };
    }
  }
  return { op: "unknown" };
}

const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Characters as people count them (code points), so an emoji is one like Python's len. */
const charLen = (s: string): number => Array.from(s).length;
const byteLen = (s: string): number => Buffer.byteLength(s, "utf8");
const jsonBytes = (v: unknown): number => byteLen(JSON.stringify(v));

function badEvent(message: string): never {
  throw new RelayError(400, "bad_event", message);
}

function tooLarge(message: string): never {
  throw new RelayError(413, "too_large", message);
}

function badCard(message: string): never {
  throw new RelayError(400, "bad_card", message);
}

function retryAfter5(): Record<string, string> {
  return { "retry-after": "5" };
}

function writeReply(res: ServerResponse, reply: Reply, req?: IncomingMessage): void {
  if (res.destroyed || res.headersSent) {
    if (!res.destroyed && res.headersSent) res.end();
    return;
  }
  if (reply.headers?.connection === "close") {
    // The request body was not drained: close the connection once the reply is flushed instead of reading to its end.
    res.once("finish", () => req?.destroy());
  }
  res.writeHead(reply.status, { "content-type": "application/json", ...reply.headers });
  res.end(JSON.stringify(reply.body));
}

function errorReply(err: unknown, log: Pick<Logger, "error">): { reply: Reply; code: string } {
  let e: RelayError;
  if (err instanceof RelayError) e = err;
  else if (err instanceof HttpError) {
    const headers = { ...(err.status === 503 && err.retryAfterSec !== undefined && { "retry-after": String(err.retryAfterSec) }) };
    e = new RelayError(err.status, err.code, err.message, undefined, headers);
  } else if (err instanceof PeerStoreUnavailable) {
    e = new RelayError(503, "store_unavailable", "the peer task store is unavailable", undefined, retryAfter5());
  } else {
    log.error({ err }, "peer relay request failed");
    e = new RelayError(500, "internal_error", "internal error");
  }
  const detail = { code: e.code, message: e.message, ...e.extra };
  return { reply: { status: e.status, body: { detail }, code: e.code, ...(e.headers && { headers: e.headers }) }, code: e.code };
}

/** Requests whose body this handler has read all the way to `end`; an error before that closes the connection. */
const bodyRead = new WeakSet<IncomingMessage>();

/**
 * Reads at most maxBytes of the body; over the cap it stops reading at once, pauses the request and rejects with
 * 413 `connection: close`, and writeReply destroys the socket after the reply flushes instead of draining the body.
 */
function readRequest(req: IncomingMessage, maxBytes: number, over: () => RelayError): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const done = (err: unknown, buf?: Buffer) => {
      if (settled) return;
      settled = true;
      req.off("data", onData);
      req.off("end", onEnd);
      if (err) {
        req.pause();
        reject(err);
      } else {
        bodyRead.add(req);
        resolve(buf!);
      }
    };
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) return done(over());
      chunks.push(chunk);
    };
    const onEnd = () => done(undefined, Buffer.concat(chunks, size));
    req.on("data", onData);
    req.on("end", onEnd);
    // Kept for the request's whole life: when the body is left unread the socket closes after the reply, and a client
    // reset in between must not surface as an unhandled error event.
    req.on("error", (err: Error) => done(err));
  });
}

/** JSON body with optional relay error code for malformed JSON (the body-too-large error keeps too_large). */
async function readJson(req: IncomingMessage, maxBytes: number, invalidCode?: string): Promise<unknown> {
  const raw = await readRequest(
    req,
    maxBytes,
    () => new RelayError(413, "too_large", `the request body is over ${Math.floor(maxBytes / 1024)} KB`, undefined, { connection: "close" }),
  );
  if (raw.length === 0) return {};
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch {
    throw new RelayError(400, invalidCode ?? "bad_request", "the request body is not JSON");
  }
}

/** Raw bytes up to maxBytes; over the cap the client gets 413 with connection: close and the socket is closed. */
async function readBytes(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return readRequest(
    req,
    maxBytes,
    () => new RelayError(413, "too_large", `the file is over ${maxBytes} bytes`, undefined, { connection: "close" }),
  );
}

function parseContentType(v: string | undefined): ImageMime | undefined {
  if (!v) return undefined;
  const base = v.split(";")[0]!.trim().toLowerCase();
  return base === "image/png" || base === "image/jpeg" ? base : undefined;
}

function magicMatches(mime: ImageMime, bytes: Buffer): boolean {
  const magic = mime === "image/png" ? PNG_MAGIC : JPEG_MAGIC;
  return bytes.length >= magic.length && bytes.subarray(0, magic.length).equals(magic);
}

function parseSlots(v: unknown, fail: (message: string) => never): Record<string, number> {
  if (!isPlain(v)) fail("slots must be an object of kind to a free-slot count");
  const out: Record<string, number> = {};
  for (const [kind, n] of Object.entries(v)) {
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 16) fail(`slots.${kind} must be an integer from 0 to 16`);
    out[kind] = n;
  }
  return out;
}

function parseSkill(v: unknown): SkillCard {
  if (!isPlain(v)) badCard("a skill must be an object");
  if (typeof v.name !== "string" || !SKILL_NAME.test(v.name)) badCard("a skill name matches ^[a-z][a-z0-9_-]{0,31}$");
  if (typeof v.kind !== "string" || !SKILL_NAME.test(v.kind)) badCard("a skill kind matches ^[a-z][a-z0-9_-]{0,31}$");
  if (v.readOnly !== true) badCard(`skill ${v.name} must be readOnly: true`);
  if (typeof v.deadlineSec !== "number" || !Number.isInteger(v.deadlineSec) || v.deadlineSec <= 0) badCard(`skill ${v.name} needs a positive integer deadlineSec`);
  if (v.description !== undefined && typeof v.description !== "string") badCard(`skill ${v.name} description must be a string`);
  if (v.artifacts !== undefined) {
    if (!Array.isArray(v.artifacts) || v.artifacts.some((a) => typeof a !== "string" || ARTIFACT_KINDS[a] !== true)) {
      badCard(`skill ${v.name} artifacts must be artifact kinds`);
    }
  }
  if (v.params !== undefined) {
    if (!isPlain(v.params)) badCard(`skill ${v.name} params must be a JSON Schema object`);
    try {
      schemaValidator(v.params);
    } catch {
      badCard(`skill ${v.name} params schema cannot be compiled`);
    }
  }
  return {
    name: v.name,
    ...(v.description !== undefined && { description: v.description }),
    kind: v.kind,
    readOnly: true,
    deadlineSec: v.deadlineSec,
    ...(v.params !== undefined && { params: v.params }),
    ...(v.artifacts !== undefined && { artifacts: v.artifacts as ArtifactKind[] }),
  };
}

function parseHello(body: unknown): HelloRequest {
  if (!isPlain(body)) badCard("the hello body must be an object");
  const agent = body.agent;
  const card = body.card;
  if (!isPlain(agent) || typeof agent.name !== "string" || !agent.name || typeof agent.version !== "string" || !agent.version) {
    badCard("agent needs name and version strings");
  }
  if (!isPlain(card)) badCard("card must be an object");
  if (typeof card.name !== "string" || !PEER_NAME.test(card.name)) badCard("the card name matches ^[a-z][a-z0-9-]{0,31}$");
  if (typeof card.version !== "string" || !card.version) badCard("the card needs a version string");
  if (card.description !== undefined && typeof card.description !== "string") badCard("the card description must be a string");
  if (!Array.isArray(card.skills)) badCard("card.skills must be an array");
  const skills = card.skills.map(parseSkill);
  const names = new Set(skills.map((s) => s.name));
  if (names.size !== skills.length) badCard("skill names must be unique");
  const slots = parseSlots(body.slots, badCard);
  const parsedCard: AgentCard = {
    name: card.name,
    ...(card.description !== undefined && { description: card.description }),
    version: card.version,
    skills,
  };
  return { agent: { name: agent.name, version: agent.version }, card: parsedCard, slots };
}

function parseTextPart(part: unknown): { text: string; bytes: number } {
  if (!isPlain(part) || part.kind !== "text" || typeof part.text !== "string") badEvent("a text artifact needs a text part");
  return { text: part.text, bytes: byteLen(part.text) };
}

function parseTable(data: unknown): number {
  if (!isPlain(data) || !Array.isArray(data.columns) || !Array.isArray(data.rows)) badEvent("a table needs string columns and rows");
  const columns = data.columns as unknown[];
  if (columns.some((c) => typeof c !== "string")) badEvent("table columns must be strings");
  if (columns.length > MAX_TABLE_COLUMNS) badEvent(`a table has at most ${MAX_TABLE_COLUMNS} columns`);
  if (data.rows.length > MAX_TABLE_ROWS) badEvent(`a table has at most ${MAX_TABLE_ROWS} rows`);
  for (const row of data.rows as unknown[]) {
    if (!Array.isArray(row) || row.length !== columns.length || row.some((c) => typeof c !== "string")) {
      badEvent("each table row must have one string per column");
    }
  }
  const bytes = jsonBytes(data);
  if (bytes > MAX_TEXT_ARTIFACT_BYTES) tooLarge(`a table artifact is over ${MAX_TEXT_ARTIFACT_BYTES} bytes`);
  return bytes;
}

function parseArtifact(v: unknown): { artifact: PeerArtifact; textBytes: number; image?: { fileId: string; mimeType: ImageMime } } {
  if (!isPlain(v)) badEvent("payload.artifact must be an object");
  if (typeof v.artifactId !== "string" || !v.artifactId) badEvent("an artifact needs an artifactId");
  if (!Array.isArray(v.parts) || v.parts.length !== 1) badEvent("an artifact has exactly one part");
  const part = v.parts[0];
  switch (v.name) {
    case "answer": {
      const { text, bytes } = parseTextPart(part);
      if (charLen(text) > MAX_ANSWER_CHARS) tooLarge(`the answer text is over ${MAX_ANSWER_CHARS} characters`);
      return { artifact: { artifactId: v.artifactId, name: "answer", parts: [{ kind: "text", text }] }, textBytes: bytes };
    }
    case "detail": {
      const { text, bytes } = parseTextPart(part);
      if (bytes > MAX_TEXT_ARTIFACT_BYTES) tooLarge(`a detail artifact is over ${MAX_TEXT_ARTIFACT_BYTES} bytes`);
      return { artifact: { artifactId: v.artifactId, name: "detail", parts: [{ kind: "text", text }] }, textBytes: bytes };
    }
    case "data": {
      if (!isPlain(part) || part.kind !== "data" || !isPlain(part.data)) badEvent("a data artifact needs a data part");
      const bytes = jsonBytes(part.data);
      if (bytes > MAX_TEXT_ARTIFACT_BYTES) tooLarge(`a data artifact is over ${MAX_TEXT_ARTIFACT_BYTES} bytes`);
      return { artifact: { artifactId: v.artifactId, name: "data", parts: [{ kind: "data", data: part.data }] }, textBytes: bytes };
    }
    case "table": {
      if (!isPlain(part) || part.kind !== "data") badEvent("a table artifact needs a data part");
      const bytes = parseTable(part.data);
      return { artifact: { artifactId: v.artifactId, name: "table", parts: [{ kind: "data", data: part.data as { columns: string[]; rows: string[][] } }] }, textBytes: bytes };
    }
    case "image": {
      if (!isPlain(part) || part.kind !== "file" || !isPlain(part.file)) badEvent("an image artifact needs a file part");
      const f = part.file;
      if (typeof f.fileId !== "string" || !/^[a-f0-9]{64}$/.test(f.fileId)) badEvent("an image fileId is a sha256 hex");
      if (typeof f.name !== "string" || !f.name) badEvent("an image needs a file name");
      if (f.mimeType !== "image/png" && f.mimeType !== "image/jpeg") badEvent("an image mimeType is image/png or image/jpeg");
      return {
        artifact: { artifactId: v.artifactId, name: "image", parts: [{ kind: "file", file: { fileId: f.fileId, name: f.name, mimeType: f.mimeType } }] },
        textBytes: 0,
        image: { fileId: f.fileId, mimeType: f.mimeType },
      };
    }
    default:
      badEvent("artifact name is answer, detail, data, table or image");
  }
}

function parseFinal(v: unknown): PeerFinal {
  if (!isPlain(v)) badEvent("a final payload must be an object");
  switch (v.state) {
    case "COMPLETED":
      return { state: "COMPLETED" };
    case "FAILED":
    case "REJECTED":
    case "CANCELED": {
      if (typeof v.reason !== "string") badEvent("a final reason must be a string");
      if (charLen(v.reason) > MAX_REASON_CHARS) badEvent(`a final reason is at most ${MAX_REASON_CHARS} characters`);
      return { state: v.state, reason: v.reason };
    }
    case "INPUT_REQUIRED": {
      if (typeof v.question !== "string") badEvent("a final question must be a string");
      if (charLen(v.question) > MAX_QUESTION_CHARS) badEvent(`a final question is at most ${MAX_QUESTION_CHARS} characters`);
      let choices: PeerChoice[] | undefined;
      if (v.choices !== undefined) {
        if (!Array.isArray(v.choices) || v.choices.length > MAX_CHOICES) badEvent(`choices must be at most ${MAX_CHOICES}`);
        choices = v.choices.map((c: unknown) => {
          if (!isPlain(c) || typeof c.label !== "string" || !isPlain(c.params)) badEvent("a choice needs a label and params");
          return { label: c.label, params: c.params };
        });
      }
      return { state: "INPUT_REQUIRED", question: v.question, ...(choices && { choices }) };
    }
    default:
      badEvent("final state is COMPLETED, FAILED, REJECTED, CANCELED or INPUT_REQUIRED");
  }
}

function parseEvent(body: unknown): { event: PeerEvent; textBytes: number; image?: { fileId: string; mimeType: ImageMime } } {
  if (!isPlain(body)) badEvent("the event body must be an object");
  if (typeof body.seq !== "number" || !Number.isInteger(body.seq) || body.seq < 1) badEvent("seq must be a positive integer");
  if (typeof body.leaseId !== "string" || !body.leaseId) badEvent("leaseId must be a string");
  if (!isPlain(body.payload)) badEvent("payload must be an object");
  const seq = body.seq;
  const leaseId = body.leaseId;
  switch (body.kind) {
    case "accepted": {
      const q = body.payload.queuePosition;
      if (typeof q !== "number" || !Number.isInteger(q) || q < 0) badEvent("accepted needs a queuePosition integer");
      return { event: { seq, leaseId, kind: "accepted", payload: { queuePosition: q } }, textBytes: 0 };
    }
    case "status": {
      const p = body.payload;
      if (p.state !== "WORKING") badEvent("status state must be WORKING");
      if (p.message !== undefined && typeof p.message !== "string") badEvent("status message must be a string");
      if (typeof p.message === "string" && charLen(p.message) > MAX_ANSWER_CHARS) badEvent(`a status message is at most ${MAX_ANSWER_CHARS} characters`);
      return { event: { seq, leaseId, kind: "status", payload: { state: "WORKING", ...(typeof p.message === "string" && { message: p.message }) } }, textBytes: 0 };
    }
    case "artifact": {
      const a = parseArtifact(body.payload.artifact);
      return {
        event: { seq, leaseId, kind: "artifact", payload: { artifact: a.artifact } },
        textBytes: a.textBytes,
        ...(a.image && { image: { fileId: a.image.fileId, mimeType: a.image.mimeType } }),
      };
    }
    case "final":
      return { event: { seq, leaseId, kind: "final", payload: parseFinal(body.payload) }, textBytes: 0 };
    default:
      badEvent("event kind is accepted, status, artifact or final");
  }
}

export interface PeerRelayOptions {
  peers: Record<string, { keys: readonly string[]; skills: readonly string[] }>;
  store: PeerTaskStore;
  files?: ArtifactStore;
  jwks: () => { keys: Jwk[] };
  issuer: string;
  pullWaitSec: number;
  isDraining: () => boolean;
  pod: string;
  log: Pick<Logger, "info" | "warn" | "error">;
  sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function fileKey(peer: string, taskId: string, sha: string, mime: ImageMime): string {
  return `peers/${peer}/${taskId}/${sha}.${mime === "image/png" ? "png" : "jpg"}`;
}

function sendRelayError(req: IncomingMessage, res: ServerResponse, err: unknown, log: Pick<Logger, "error">): { status: number; code: string } {
  const { reply, code } = errorReply(err, log);
  // An error sent before the request body was read closes the connection instead of letting Node drain the body.
  const hasBody = header(req, "content-length") !== undefined || header(req, "transfer-encoding") !== undefined;
  if (hasBody && !bodyRead.has(req)) reply.headers = { ...reply.headers, connection: "close" };
  writeReply(res, reply, req);
  return { status: reply.status, code };
}

/** `/peers/v1/` on its own port server: auth, the six peer endpoints and their frozen status codes. */
export function createPeerRelay(o: PeerRelayOptions): { route: Route } {
  const sleep = o.sleep ?? realSleep;
  const activePulls = new Map<string, number>();

  function authenticate(req: IncomingMessage): string | undefined {
    const m = /^bearer\s+(\S+)\s*$/i.exec(header(req, "authorization") ?? "");
    const given = m?.[1];
    let found: string | undefined;
    for (const [name, p] of Object.entries(o.peers)) {
      for (const key of p.keys) if (keyMatches(given, key) && !found) found = name;
    }
    return found;
  }

  async function hello(req: IncomingMessage, peer: string): Promise<Reply> {
    const parsed = parseHello(await readJson(req, MAX_HELLO_BYTES, "bad_card"));
    await o.store.hello(peer, { card: parsed.card, agent: parsed.agent, slots: parsed.slots, at: Date.now() });
    const allowed = o.peers[peer]!.skills;
    const skills = parsed.card.skills.filter((s) => allowed.includes(s.name)).map((s) => s.name);
    const body: HelloResponse = {
      peer,
      issuer: o.issuer,
      skills,
      pullWaitSec: o.pullWaitSec,
      leaseSec: 30,
      runningLeaseSec: 90,
      heartbeatSec: 15,
      maxEventBytes: 262144,
      maxFileBytes: 5242880,
      jwksPath: "/peers/v1/jwks.json",
    };
    return { status: 200, body };
  }

  async function pull(req: IncomingMessage, res: ServerResponse, peer: string): Promise<Reply | undefined> {
    if (o.isDraining()) throw new RelayError(503, "shutting_down", "shutting down; ask again", undefined, retryAfter5());
    const raw = await readJson(req, MAX_SMALL_BYTES);
    if (!isPlain(raw) || !("slots" in raw)) throw new RelayError(400, "bad_request", "the pull body is {slots: {kind: n}}");
    const slots = parseSlots(raw.slots, (m) => {
      throw new RelayError(400, "bad_request", m);
    });
    if (!(await o.store.card(peer))) throw new RelayError(409, "hello_required", "send hello before pulling");
    const active = activePulls.get(peer) ?? 0;
    if (active >= 2) throw new RelayError(429, "too_many_pulls", "at most 2 pulls at once per peer");
    activePulls.set(peer, active + 1);
    let closed = false;
    let onClose: (() => void) | undefined;
    const closePromise = new Promise<void>((resolve) => {
      onClose = () => {
        closed = true;
        resolve();
      };
      res.once("close", onClose);
    });
    try {
      await o.store.seen(peer, o.pod);
      const ticks = Math.max(1, Math.ceil((o.pullWaitSec * 1000) / POLL_TICK_MS));
      for (let i = 0; i < ticks; i++) {
        if (res.destroyed || closed) return undefined;
        if (i > 0 && o.isDraining()) throw new RelayError(503, "shutting_down", "shutting down; ask again", undefined, retryAfter5());
        const tasks = await o.store.lease(peer, slots);
        if (tasks.length > 0) return { status: 200, body: { tasks } };
        if (i === ticks - 1) break;
        await Promise.race([sleep(POLL_TICK_MS), closePromise]);
      }
      return res.destroyed || closed ? undefined : { status: 200, body: { tasks: [] } };
    } finally {
      if (onClose) res.off("close", onClose);
      const left = (activePulls.get(peer) ?? 1) - 1;
      if (left <= 0) activePulls.delete(peer);
      else activePulls.set(peer, left);
    }
  }

  async function events(req: IncomingMessage, peer: string, taskId: string): Promise<Reply> {
    const body = await readJson(req, MAX_EVENT_BYTES, "bad_event");
    const parsed = parseEvent(body);
    if (parsed.image) {
      const rec = await o.store.get(peer, taskId);
      if (!rec) throw new RelayError(404, "unknown_task", "no such task");
      // Uploads record their fileId on the task (`addFile`); no need to download the image to check it exists.
      if (!rec.fileIds.includes(parsed.image.fileId)) badEvent(`unknown fileId ${parsed.image.fileId}`);
    }
    const result = await o.store.event(peer, taskId, parsed.event, parsed.textBytes);
    if (result.ok) return { status: 200, body: { lastSeq: result.lastSeq } };
    switch (result.code) {
      case "seq_gap":
        throw new RelayError(409, "seq_gap", `expected seq ${result.lastSeq + 1}`, { lastSeq: result.lastSeq });
      case "lease_superseded":
        throw new RelayError(409, "lease_superseded", "this lease no longer owns the task");
      case "task_ended":
        throw new RelayError(410, "task_ended", "the task has ended");
      case "unknown_task":
        throw new RelayError(404, "unknown_task", "no such task");
      case "too_large":
        throw new RelayError(413, "too_large", "the text artifacts of this task are over the limit");
      case "too_many_events":
        throw new RelayError(413, "too_many_events", `the task has reached its limit of ${MAX_EVENTS} events`);
    }
  }

  async function heartbeat(req: IncomingMessage, peer: string, taskId: string): Promise<Reply> {
    const body = await readJson(req, MAX_SMALL_BYTES);
    if (!isPlain(body) || typeof body.leaseId !== "string" || !body.leaseId) {
      throw new RelayError(400, "bad_request", "the heartbeat body is {leaseId}");
    }
    const result = await o.store.heartbeat(peer, taskId, body.leaseId);
    if (result.ok) return { status: 200, body: { cancel: result.cancel, deadlineSec: result.deadlineSec } };
    switch (result.code) {
      case "unknown_task":
        throw new RelayError(404, "unknown_task", "no such task");
      case "task_ended":
        throw new RelayError(410, "task_ended", "the task has ended");
      case "bad_state":
        throw new RelayError(409, "bad_state", "the task is not accepted yet");
      case "lease_superseded":
        throw new RelayError(409, "lease_superseded", "this lease no longer owns the task");
    }
  }

  async function uploadFile(req: IncomingMessage, peer: string, taskId: string): Promise<Reply> {
    const store = o.files;
    if (!store) throw new RelayError(501, "files_unavailable", "file storage is not configured");
    const mime = parseContentType(header(req, "content-type"));
    if (!mime) throw new RelayError(415, "unsupported_media", "Content-Type must be image/png or image/jpeg");
    const leaseId = header(req, "x-lease-id");
    if (!leaseId) throw new RelayError(400, "bad_request", "X-Lease-Id is required");
    const name = header(req, "x-file-name");
    if (!name || !FILE_NAME.test(name)) throw new RelayError(400, "bad_request", "X-File-Name must match ^[A-Za-z0-9._-]{1,100}$");
    const declared = Number(header(req, "content-length"));
    if (Number.isFinite(declared) && declared > MAX_FILE_REQUEST_BYTES) {
      throw new RelayError(413, "too_large", `the file is over ${MAX_FILE_REQUEST_BYTES} bytes`, undefined, { connection: "close" });
    }
    const bytes = await readBytes(req, MAX_FILE_REQUEST_BYTES);
    if (!magicMatches(mime, bytes)) throw new RelayError(415, "unsupported_media", "the file magic bytes do not match its Content-Type");
    const state = await o.store.state(peer, taskId);
    if (state === undefined) throw new RelayError(404, "unknown_task", "no such task");
    if (state !== "running" && state !== "canceling") {
      if (state === "queued" || state === "leased") throw new RelayError(409, "bad_state", "the task is not accepted yet");
      throw new RelayError(410, "task_ended", "the task has ended");
    }
    const sha = createHash("sha256").update(bytes).digest("hex");
    const key = fileKey(peer, taskId, sha, mime);
    // Content-addressed: a duplicate upload rewrites the same bytes. Only after the object is stored does addFile
    // check the lease and caps and count the file (once per fileId). A deterministic rejection deletes the object
    // again unless the record already lists the sha (another request's duplicate was accepted), so no orphan is
    // left. A racy rejection (lease_superseded, bad_state) leaves the object: another request with the same sha may
    // be about to be accepted by a concurrent addFile, and deleting here would orphan that accepted upload.
    await store.put(key, bytes, undefined, { contentType: mime });
    const added = await o.store.addFile(peer, taskId, leaseId, sha, bytes.length);
    if (!added.ok) {
      // Best effort for deterministic codes only: the rejection is the caller's answer; a failed cleanup is
      // logged, not thrown.
      const cleanup = async () => {
        try {
          const rec = await o.store.get(peer, taskId);
          if (!rec?.fileIds.includes(sha)) await store.delete(key);
        } catch (err) {
          o.log.warn({ err, key }, "peer relay: could not delete a rejected upload");
        }
      };
      switch (added.code) {
        case "unknown_task":
          await cleanup();
          throw new RelayError(404, "unknown_task", "no such task");
        case "task_ended":
          await cleanup();
          throw new RelayError(410, "task_ended", "the task has ended");
        case "too_large":
          await cleanup();
          throw new RelayError(413, "too_large", "the task's files are over the size limit");
        case "too_many":
          await cleanup();
          throw new RelayError(409, "too_many", "the task already has the maximum number of files");
        default:
          // lease_superseded / bad_state: racy; an orphan is rare and bounded (the peer racing itself with a stale
          // lease), safer than deleting an object a concurrent upload is about to accept.
          throw new RelayError(409, added.code, "the file cannot be added to this task");
      }
    }
    return { status: 201, body: { fileId: sha, bytes: bytes.length } };
  }

  function jwks(req: IncomingMessage): Reply {
    if (req.method !== "GET") throw new RelayError(405, "method_not_allowed", "use GET", undefined, { allow: "GET" });
    return { status: 200, body: o.jwks(), headers: { "cache-control": "max-age=300" } };
  }

  async function dispatch(req: IncomingMessage, res: ServerResponse, info: RouteInfo, peer: string | undefined): Promise<Reply | undefined> {
    if (info.badPath) throw new RelayError(400, "bad_request", "malformed path");
    if (info.op === "jwks") return jwks(req);
    if (info.op === "unknown") throw new RelayError(404, "not_found", "not found");
    if (!peer) throw new RelayError(401, "unauthorized", "missing or wrong Authorization: Bearer key");
    if (req.method !== "POST") throw new RelayError(405, "method_not_allowed", "use POST", undefined, { allow: "POST" });
    if (info.op === "hello") return hello(req, peer);
    if (info.op === "pull") return pull(req, res, peer);
    const taskId = info.taskId!;
    if (info.op === "events") return events(req, peer, taskId);
    if (info.op === "heartbeat") return heartbeat(req, peer, taskId);
    return uploadFile(req, peer, taskId);
  }

  const route: Route = async (req, res) => {
    const path = (req.url ?? "/").split("?")[0]!;
    const info = routeInfo(path);
    const traceparent = header(req, "traceparent")?.trim().toLowerCase();
    const peer = info.op === "jwks" ? undefined : authenticate(req);
    const span: Span = startRelaySpan(info.op, {
      ...(peer && { peer }),
      ...(info.taskId && { taskId: info.taskId }),
      ...(traceparent && TRACEPARENT.test(traceparent) && { traceparent }),
    });
    let status = 500;
    let code: string | undefined;
    try {
      const reply = await dispatch(req, res, info, peer);
      if (!reply) {
        endRelaySpan(span, { status: 499, code: "client_closed" });
        return;
      }
      writeReply(res, reply, req);
      status = reply.status;
      code = reply.code;
    } catch (err) {
      const ended = sendRelayError(req, res, err, o.log);
      status = ended.status;
      code = ended.code;
    }
    endRelaySpan(span, { status, ...(code && { code }) });
  };

  return { route };
}
