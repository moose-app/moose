import type { Redis } from "ioredis";
import type { Logger } from "pino";

/** A ticket waiting for its Create click: what code will send to Jira, and who may click. */
export interface TicketDraft {
  requester: string;
  channel: string;
  threadTs: string;
  project: string;
  /** Issue type name exactly as Jira spells it. */
  type: string;
  summary: string;
  description: string;
  labels: string[];
}

/** Drafts live for a day: a thread rarely waits longer, and a stale one is better asked for again than created. */
export const DRAFT_TTL_SEC = 24 * 3600;

export interface DraftStore {
  put(id: string, draft: TicketDraft): Promise<void>;
  /** Reads without consuming (to check who clicked). */
  peek(id: string): Promise<TicketDraft | undefined>;
  /** Consumes the draft: of two clicks on Create, exactly one gets it. */
  take(id: string): Promise<TicketDraft | undefined>;
}

export class MemoryDraftStore implements DraftStore {
  private m = new Map<string, { draft: TicketDraft; exp: number }>();

  constructor(private now: () => number = Date.now) {}

  private live(id: string) {
    const e = this.m.get(id);
    if (e && e.exp <= this.now()) this.m.delete(id);
    return this.m.get(id)?.draft;
  }

  async put(id: string, draft: TicketDraft) {
    this.m.set(id, { draft, exp: this.now() + DRAFT_TTL_SEC * 1000 });
    for (const [k, e] of this.m) if (e.exp <= this.now()) this.m.delete(k);
  }

  async peek(id: string) {
    return this.live(id);
  }

  async take(id: string) {
    const d = this.live(id);
    this.m.delete(id);
    return d;
  }
}

const key = (id: string) => `ticket:draft:${id}`;

/** Drafts shared across Pods, so the click may land on another Pod than the mention; this Pod's own while Redis fails. */
export class RedisDraftStore implements DraftStore {
  private local = new MemoryDraftStore();

  constructor(
    private client: Redis,
    private log: Pick<Logger, "warn">,
  ) {}

  private fellBack(op: string, err: unknown) {
    this.log.warn({ err: (err as Error)?.message ?? String(err), op }, `redis ticket draft ${op} failed; using this pod's own state`);
  }

  async put(id: string, draft: TicketDraft) {
    try {
      await this.client.set(key(id), JSON.stringify(draft), "EX", DRAFT_TTL_SEC);
    } catch (err) {
      this.fellBack("put", err);
      await this.local.put(id, draft);
    }
  }

  async peek(id: string) {
    try {
      const v = await this.client.get(key(id));
      // A draft whose put failed lives only in this Pod, whatever Redis says now; the local store is empty otherwise.
      return v ? (JSON.parse(v) as TicketDraft) : this.local.peek(id);
    } catch (err) {
      this.fellBack("peek", err);
      return this.local.peek(id);
    }
  }

  async take(id: string) {
    try {
      const v = await this.client.getdel(key(id));
      return v ? (JSON.parse(v) as TicketDraft) : this.local.take(id);
    } catch (err) {
      this.fellBack("take", err);
      return this.local.take(id);
    }
  }
}
