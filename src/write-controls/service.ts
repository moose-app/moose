import { WRITE_ONLY } from "./gate.js";
import type { Logger } from "pino";
import type { WriteControlsConfig } from "../config/write-controls.js";
import { redact } from "../integrations/redact.js";
import type { Transactor, Tx } from "../store/index.js";
import { describeScope, NoActiveStop, type ActiveStop, type Freeze, type Scope, type StopLevel, type WriteControls } from "../store/write-controls.js";

// Who may stop, resume and exempt, and the announcements. Callers pass an identity they have verified (a Slack event's
// user, an API key's owner); nothing here comes from a model.

/** A refusal whose message the caller shows. */
export class Refused extends Error {
  constructor(
    readonly code: "forbidden" | "bad_request" | "conflict",
    message: string,
  ) {
    super(message);
  }
}

export type ResumeResult = { resumed: true; stop: ActiveStop } | { resumed: false; stop: ActiveStop; requestedBy: string };

export interface ServiceOptions {
  cfg: Pick<WriteControlsConfig, "sre" | "onCall" | "notifyChannel" | "nonProdClusters" | "freezes">;
  db: Transactor;
  controls: WriteControls;
  post: (channel: string, text: string) => Promise<unknown>;
  log: Pick<Logger, "info" | "warn" | "error">;
  /** The values a stop's scope can match. A field without a list is not checked. */
  known?: () => Known;
}

export type Known = Partial<Record<keyof Scope, readonly string[]>>;

/** A request to resume counts this long, and only while its author is still an SRE. */
export const RESUME_REQUEST_TTL_MS = 3_600_000;

/** Text from a person or a caller, for a channel message: no mentions or links of its own, no secrets. */
export const plain = (s: string): string => redact(s).text.replace(/</g, "&lt;").replace(/>/g, "&gt;").slice(0, 500);

const MAX_LISTED = 20;

/** A scope value in a code span, without the characters Slack reads as formatting or a mention. */
const code = (s: string): string => {
  const safe = s.replace(/[^\w./:-]/g, "?");
  return `\`${safe.length > 80 ? `${safe.slice(0, 80)}…` : safe}\``;
};

export class WriteControlService {
  private registered: { name: string; bot: boolean }[] = [];

  constructor(private o: ServiceOptions) {}

  /** The action types features registered: a stop may name them. `bot`: the bot runs or queues it, as a write. */
  register(types: readonly { name: string; bot: boolean }[]): void {
    this.registered = [...types];
  }

  /** Whether anyone can stop or resume. */
  get configured(): boolean {
    return this.o.cfg.sre.length > 0;
  }

  isSre(user: string): boolean {
    return this.o.cfg.sre.includes(user);
  }

  async stop(actor: string, s: { level: StopLevel; scope: Scope; reason: string }): Promise<string> {
    this.sre(actor);
    const started = Date.now();
    const reason = redact(s.reason).text;
    const id = await this.o.db.transaction((tx) => this.o.controls.stop(tx, { ...s, reason, actor }));
    this.o.log.info({ stopId: id, actor, level: s.level, scope: s.scope, ms: Date.now() - started }, "writes stopped");
    const warning = this.warning(s);
    const did = warning ? "recorded a stop of" : "stopped";
    const note = this.note(s);
    this.announce(
      `:octagonal_sign: <@${actor}> ${did} *${s.level}* for ${plain(describeScope(s.scope))}. Reason: ${plain(s.reason)}\nStop \`${id}\`${warning ? `\n:warning: ${warning}` : ""}${note ? `\n:information_source: ${note}` : ""}`,
    );
    return id;
  }

  /** What to tell about a stop that may block nothing meant: an unknown value, or a write type stopped as an action. */
  warning({ level, scope }: { level: StopLevel; scope: Scope }): string | undefined {
    const known = this.o.known?.() ?? {};
    const unknown = (["cluster", "service", "actionType"] as const).flatMap((field) => {
      const value = scope[field];
      const list = field === "actionType" && known[field] ? [...new Set([...known[field], ...this.registered.map((t) => t.name)])] : known[field];
      // A typed value may hold a pasted secret; a configured name stays readable.
      if (value === undefined || !list?.length || list.includes(value)) return [];
      // A match but for the case is listed first, so a long list does not cut it.
      const near = (v: string) => Number(v.toLowerCase() === value.toLowerCase());
      const sorted = [...list].sort((a, b) => near(b) - near(a) || a.localeCompare(b));
      const more = sorted.length > MAX_LISTED ? ` and ${sorted.length - MAX_LISTED} more` : "";
      const name = field === "actionType" ? "action" : field;
      // A cluster Moose only reads is spelt right: the point is that no action runs there.
      const what = field === "cluster" ? "no action runs in cluster" : `unknown ${name}`;
      return [`${what} ${code(redact(value).text)} (known: ${sorted.slice(0, MAX_LISTED).map(code).join(", ")}${more})`];
    });
    const problems = unknown.length ? [`${unknown.join("; ")}. Values are compared exactly: if one is misspelt, stop again`] : [];
    const type = scope.actionType;
    if (level === "actions" && type !== undefined && (WRITE_ONLY as readonly string[]).includes(type))
      problems.push(`\`stop actions\` does not cover ${code(type)}: use \`stop writes action=${type}\``);
    if (!problems.length) return undefined;
    return `This stop may not stop what you meant: ${problems.join("; ")}. It is in force until you resume it.`;
  }

  /** What a stop that took effect as meant still leaves running: whether a bot's action is production depends on its parameters. */
  note({ level, scope: { actionType } }: { level: StopLevel; scope: Scope }): string | undefined {
    const bots = this.registered.filter((t) => t.bot && (actionType === undefined || t.name === actionType));
    if (level !== "actions" || !bots.length) return undefined;
    return `\`stop actions\` holds only the production actions of ${bots.map((t) => code(t.name)).join(", ")}: for their others use \`stop writes\`.`;
  }

  /** Ends a stop, or records the first of the two SREs a production resume takes. */
  async resume(actor: string, stopId: string, reason: string): Promise<ResumeResult> {
    this.sre(actor);
    const given = redact(reason.trim()).text;
    const result = await this.o.db
      .transaction<ResumeResult>(async (tx) => {
        const stop = (await this.o.controls.active(tx)).find((s) => s.id === stopId);
        if (!stop) throw new Refused("conflict", "There is no active stop with that id.");
        const cluster = stop.scope.cluster;
        const prod = cluster === undefined || !this.o.cfg.nonProdClusters.includes(cluster);
        const first = this.counted(stop);
        if (prod && first && first.actor !== actor) {
          await this.o.controls.resume(tx, { stopId, actor, reason: given || first.reason });
          return { resumed: true, stop };
        }
        if (!given) throw new Refused("bad_request", prod && first ? "Another SRE has to confirm: you asked to resume this stop." : "Resuming needs a reason.");
        if (!prod) {
          await this.o.controls.resume(tx, { stopId, actor, reason: given });
          return { resumed: true, stop };
        }
        await this.o.controls.requestResume(tx, { stopId, actor, reason: given });
        return { resumed: false, stop, requestedBy: actor };
      })
      .catch((err: unknown) => {
        if (err instanceof NoActiveStop) throw new Refused("conflict", "That stop has just been ended by another resume. See `stop status` for what still holds.");
        throw err;
      });
    const what = `*${result.stop.level}* for ${plain(describeScope(result.stop.scope))} (stop \`${stopId}\`)`;
    this.o.log.info({ stopId, actor, resumed: result.resumed }, result.resumed ? "writes resumed" : "resume awaits a second SRE");
    this.announce(
      result.resumed
        ? `:white_check_mark: <@${actor}> resumed ${what}.${given ? ` Reason: ${plain(reason)}` : ""}`
        : `:hourglass: <@${actor}> asks to resume ${what}. Reason: ${plain(reason)}\nAnother SRE confirms within an hour with \`resume ${stopId}\`.`,
    );
    return result;
  }

  /** `requester` is the action's, as its record has it; `record` writes in the exemption's transaction. */
  async approveExemption(approver: string, e: { actionId: string; requester: string; reason: string }, record?: (tx: Tx) => Promise<void>): Promise<void> {
    if (!this.o.cfg.onCall.includes(approver)) throw new Refused("forbidden", "Only someone on call can exempt an action from a freeze.");
    if (approver === e.requester) throw new Refused("forbidden", "Another on-call has to approve: you requested this action.");
    if (!e.reason.trim()) throw new Refused("bad_request", "An exemption needs a reason.");
    await this.o.db.transaction(async (tx) => {
      await this.o.controls.exempt(tx, { ...e, reason: redact(e.reason).text, approver });
      await record?.(tx);
    });
    this.o.log.info({ actionId: e.actionId, requester: e.requester, approver }, "freeze exemption approved");
    this.announce(
      `:unlock: <@${approver}> exempted action \`${plain(e.actionId)}\`, requested by ${/^[UW][A-Z0-9]+$/.test(e.requester) ? `<@${e.requester}>` : e.requester}, from change freezes. Reason: ${plain(e.reason)}`,
    );
  }

  /** Active stops, and freezes that have not ended. */
  async state(now = new Date()): Promise<{ stops: ActiveStop[]; freezes: Freeze[] }> {
    const stops = await this.o.db.transaction((tx) => this.o.controls.active(tx));
    // Only a request that still counts is shown.
    return { stops: stops.map(({ resumeRequest: _r, ...s }) => ({ ...s, ...(this.counted({ resumeRequest: _r }) && { resumeRequest: _r }) })), freezes: this.o.cfg.freezes.filter((f) => f.end > now) };
  }

  private counted({ resumeRequest: r }: Pick<ActiveStop, "resumeRequest">): ActiveStop["resumeRequest"] {
    return r && this.isSre(r.actor) && Date.now() - r.at.getTime() < RESUME_REQUEST_TTL_MS ? r : undefined;
  }

  private sre(actor: string): void {
    if (this.isSre(actor)) return;
    this.o.log.warn({ actor }, "write control refused: not an SRE");
    throw new Refused("forbidden", "Only the SREs configured in writeControls.sre can stop or resume.");
  }

  /** Not awaited: a slow Slack does not hold up a stop, which is already in force. */
  private announce(text: string): void {
    const channel = this.o.cfg.notifyChannel;
    if (!channel) return;
    void this.o.post(channel, text).catch((err: unknown) => this.o.log.error({ err, channel, text }, "write control announcement failed"));
  }
}
