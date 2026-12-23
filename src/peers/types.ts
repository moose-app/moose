// The wire contract with the peer teams (docs/design/015-peer-agents.md): frozen. Every JSON key here is public API,
// spelled exactly as the Python side spells it; do not rename, widen or drop one without both sides changing.

export type TextPart = { kind: "text"; text: string };
export type DataPart = { kind: "data"; data: Record<string, unknown> };
export type FilePart = { kind: "file"; file: { fileId: string; name: string; mimeType: "image/png" | "image/jpeg" } };
export interface PeerMessage { kind: "message"; role: "user"; messageId: string; contextId: string; taskId: string; parts: (TextPart | DataPart)[] } // text = question (redacted); data = params (skills with params)
export interface Requester { source: "slack" | "o2" | "triage"; slackUser?: string; o2User?: string; channel?: string; lang: "en" | "zh"; token: string }
export interface TaskEnvelope {
  taskId: string; contextId: string; skill: string; kind: string; message: PeerMessage; requester: Requester;
  deadlineSec: number; deadlineAt: string /* ISO, logs only */; attempt: number; leaseId: string; hops: 1; traceparent?: string;
}
export type ArtifactKind = "text" | "detail" | "data" | "table" | "image";
export interface SkillCard { name: string; description?: string; kind: string; readOnly: true; deadlineSec: number; params?: Record<string, unknown>; artifacts?: ArtifactKind[] }
export interface AgentCard { name: string; description?: string; version: string; skills: SkillCard[] }
export interface HelloRequest { agent: { name: string; version: string }; card: AgentCard; slots: Record<string, number> }
export interface HelloResponse { peer: string; issuer: string; skills: string[] /* card ∩ registry, readOnly */; pullWaitSec: number; leaseSec: 30; runningLeaseSec: 90; heartbeatSec: 15; maxEventBytes: 262144; maxFileBytes: 5242880; jwksPath: "/peers/v1/jwks.json" }
export interface PeerChoice { label: string; params: Record<string, unknown> } // merged into the next task's params
export type PeerFinal =
  | { state: "COMPLETED" }
  | { state: "FAILED" | "REJECTED" | "CANCELED"; reason: string }
  | { state: "INPUT_REQUIRED"; question: string; choices?: PeerChoice[] };
export type PeerArtifact =
  | { artifactId: string; name: "answer" | "detail"; parts: [TextPart] }
  | { artifactId: string; name: "data"; parts: [DataPart] }
  | { artifactId: string; name: "table"; parts: [{ kind: "data"; data: { columns: string[]; rows: string[][] } }] }
  | { artifactId: string; name: "image"; parts: [FilePart] };
export type PeerEvent =
  | { seq: number; leaseId: string; kind: "accepted"; payload: { queuePosition: number } }
  | { seq: number; leaseId: string; kind: "status"; payload: { state: "WORKING"; message?: string } }
  | { seq: number; leaseId: string; kind: "artifact"; payload: { artifact: PeerArtifact } }
  | { seq: number; leaseId: string; kind: "final"; payload: PeerFinal };
export interface Jwk { kty: "OKP"; crv: "Ed25519"; x: string; kid: string; alg: "EdDSA"; use: "sig" }

// The store-facing types (the store interface itself is in store.ts, with its memory implementation): here so every
// other slice imports the peer types from one place.

export type ImageMime = "image/png" | "image/jpeg";

/** Where the relay stored a peer's uploaded image: the one place the key format lives (relay writes, delegator reads). */
export function peerImageKey(peer: string, taskId: string, sha: string, mime: ImageMime): string {
  return `peers/${peer}/${taskId}/${sha}.${mime === "image/png" ? "png" : "jpg"}`;
}

/** An image a peer attached to its answer, ready to be posted in the Slack thread. */
export interface PeerImage {
  /** ArtifactStore key of the stored bytes. */
  key: string;
  name: string;
  mimeType: ImageMime;
  peer: string;
  displayName: string;
}

export type PeerTaskState = "queued" | "leased" | "running" | "canceling" | "completed" | "needs_input" | "failed" | "rejected" | "canceled";
export interface StoredCard { card: AgentCard; agent: { name: string; version: string }; slots: Record<string, number>; at: number }
export interface NewPeerTask { taskId: string; peer: string; kind: string; skill: string; contextId: string; message: PeerMessage; requester: Requester; traceparent?: string; submitTrace?: string; deadlineMs: number; queueWaitMs: number; mode: "wait" }
export interface PeerTaskRecord { taskId: string; peer: string; kind: string; skill: string; contextId: string; state: PeerTaskState; attempt: number; seq: number; createdAt: number; deadlineAt: number; endedAt?: number; reason?: string; final?: PeerFinal; dropped?: boolean; artifacts: PeerArtifact[]; fileIds: string[] }
export type SubmitResult = { ok: true } | { ok: false; why: "down" | "busy" | "context_busy" };
export type EventResult = { ok: true; lastSeq: number; dup: boolean; state: PeerTaskState } | { ok: false; code: "seq_gap"; lastSeq: number } | { ok: false; code: "lease_superseded" | "task_ended" | "unknown_task" | "too_large" | "too_many_events" };
export type HeartbeatResult = { ok: true; cancel: boolean; deadlineSec: number } | { ok: false; code: "lease_superseded" | "task_ended" | "unknown_task" | "bad_state" };
export type SweepResult = { changed: false } | { changed: true; from: PeerTaskState; to: PeerTaskState; reason: string };

/** The peer task store: Redis across Pods, this Pod's memory without Redis. Both implementations mirror each other. */
export interface PeerTaskStore {
  submit(t: NewPeerTask, o: { maxQueued: number }): Promise<SubmitResult>;
  get(peer: string, taskId: string): Promise<PeerTaskRecord | undefined>;
  /** The task's state alone, for the waiter's poll; undefined when the task is unknown or its record expired. */
  state(peer: string, taskId: string): Promise<PeerTaskState | undefined>;
  cancel(peer: string, taskId: string, reason: string): Promise<PeerTaskState | undefined>;
  isUp(peer: string): Promise<boolean>;
  card(peer: string): Promise<StoredCard | undefined>;
  hello(peer: string, c: StoredCard): Promise<void>;
  seen(peer: string, pod: string): Promise<void>;
  /** One non-blocking pass: leases queued tasks whose kind fits `slots`. */
  lease(peer: string, slots: Record<string, number>): Promise<TaskEnvelope[]>;
  event(peer: string, taskId: string, e: PeerEvent, textBytes: number): Promise<EventResult>;
  heartbeat(peer: string, taskId: string, leaseId: string): Promise<HeartbeatResult>;
  addFile(peer: string, taskId: string, leaseId: string, fileId: string, bytes: number): Promise<{ ok: true } | { ok: false; code: string }>;
  due(peer: string, limit: number): Promise<string[]>;
  sweep(peer: string, taskId: string, o: { lapseGrace: boolean }): Promise<SweepResult>;
  sweepLock(peer: string, pod: string): Promise<boolean>;
  counts(peer: string): Promise<{ up: boolean; queued: number; leased: number; running: number; canceling: number }>;
}
