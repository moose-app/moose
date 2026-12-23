import type { Logger } from "pino";
import { inSpan } from "../telemetry/spans.js";
import type { AdmissionCache } from "./cache.js";
import type { AdmissionMarkers } from "./state.js";

// Slack commands: release and off markers (docs/design/013 §8) and reviews of decisions (§10). Operators only; only the sender sees a reply.

export type Review = "correct" | "wrong" | "unsure";
export type AdmissionCommand =
  | { kind: "release"; id: string }
  | { kind: "off"; rule: string; sec: number }
  | { kind: "on"; rule: string }
  | { kind: "review"; review: Review; ids: string[] };

export const RELEASE_TTL_SEC = 7200;
export const OFF_DEFAULT_SEC = 7200;
export const OFF_MAX_SEC = 86_400;
export const REVIEW_MAX_IDS = 50;

/** The route's fixed triggers (router `trigger()` allows trailing punctuation); wrong arguments are answered by `run`. */
export const ADMISSION_TRIGGERS = ["admission\\s+(?:release|off|on)\\b.*", "admission\\s+review\\b[\\s\\S]*"]; // review ids may be one per line

export const ADMISSION_USAGE = "Usage: `admission release <adm_id>`, `admission off <rule name> [30m|2h]` (at most 24h, default 2h), `admission on <rule name>`, `admission review <correct|wrong|unsure> <adm_id> [<adm_id>...]` (at most 50).";

const decisionId = (s: string) => /^`?(adm_[a-z0-9]+)`?$/i.exec(s)?.[1]?.toLowerCase();

const unquote = (s: string) => s.trim().replace(/^[`"'“”]+|[`"'“”]+$/g, "").trim();

/** Slack sends `<url|label>` / `<url>` for links and escapes & < >. */
const slackText = (s: string) =>
  s.replace(/<([^<>|]+)\|([^<>]+)>/g, "$2").replace(/<([^<>|]+)>/g, "$1").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** The command in a request; undefined when it is not one, `error` when it is but cannot be read. */
export function parseAdmissionCommand(raw: string): AdmissionCommand | { error: string } | undefined {
  const text = slackText(raw);
  const m = /^\s*admission\s+(release|off|on|review)(?:\s+(.*?))?[\s.!?]*$/is.exec(text);
  if (!m) return undefined;
  const kind = m[1]!.toLowerCase();
  const arg = m[2] ?? "";
  if (kind === "release") {
    const id = decisionId(arg.trim());
    return id ? { kind: "release", id } : { error: `That is not a decision id. ${ADMISSION_USAGE}` };
  }
  if (kind === "review") {
    const [first = "", ...rest] = arg.split(/[\s,]+/).filter(Boolean);
    const review = first.toLowerCase();
    if (review !== "correct" && review !== "wrong" && review !== "unsure") return { error: ADMISSION_USAGE };
    const ids = rest.map((s) => decisionId(s) ?? "");
    // Nothing looks a reviewed id up, so a truncated paste is caught by its length alone.
    if (!ids.length || !ids.every((id) => /^adm_[0-9a-f]{32}$/.test(id))) return { error: `Give decision ids only after \`${review}\`. ${ADMISSION_USAGE}` };
    const unique = [...new Set(ids)];
    return unique.length > REVIEW_MAX_IDS ? { error: `At most ${REVIEW_MAX_IDS} ids at a time. ${ADMISSION_USAGE}` } : { kind: "review", review, ids: unique };
  }
  if (kind === "on") {
    const rule = unquote(arg);
    return rule ? { kind: "on", rule } : { error: ADMISSION_USAGE };
  }
  const d = /^(.*?)\s+(\d+)\s*(m|h)$/i.exec(arg);
  const rule = unquote(d ? d[1]! : arg);
  if (!rule) return { error: ADMISSION_USAGE };
  if (!d) return /\s\d+$/.test(arg) ? { error: `Give the duration a unit (m or h). ${ADMISSION_USAGE}` } : { kind: "off", rule, sec: OFF_DEFAULT_SEC };
  const sec = Number(d[2]) * (d[3]!.toLowerCase() === "h" ? 3600 : 60);
  if (sec <= 0) return { error: `The duration must be at least 1m. ${ADMISSION_USAGE}` };
  if (sec > OFF_MAX_SEC) return { error: `At most 24h. ${ADMISSION_USAGE}` };
  return { kind: "off", rule, sec };
}

export interface AdmissionCommandsDeps {
  /** Slack user ids (`admission.operators`). */
  operators: readonly string[];
  cache: AdmissionCache;
  state: AdmissionMarkers;
  log: Pick<Logger, "info" | "warn">;
}

const human = (sec: number) => (sec % 3600 === 0 ? `${sec / 3600}h` : `${Math.round(sec / 60)}m`);

export class AdmissionCommands {
  constructor(private d: AdmissionCommandsDeps) {}

  /**
   * Runs the command for `user`; the text is the reply for them alone. One log line and one span per call, per id for a
   * permitted review. A command that could not be read is answered with its error, to operators only.
   */
  async run(cmd: AdmissionCommand | { error: string }, user: string): Promise<string> {
    if ("error" in cmd || cmd.kind !== "review" || !this.d.operators.includes(user)) return this.one(cmd, user);
    for (const id of cmd.ids) await this.one({ ...cmd, ids: [id] }, user);
    return `Recorded ${cmd.ids.length} decision${cmd.ids.length === 1 ? "" : "s"} as \`${cmd.review}\`.`;
  }

  private one(cmd: AdmissionCommand | { error: string }, user: string): Promise<string> {
    const bad = "error" in cmd;
    const command = bad ? "invalid" : cmd.kind;
    const target = bad ? "" : cmd.kind === "release" ? cmd.id : cmd.kind === "review" ? cmd.ids.join(",") : cmd.rule;
    return inSpan("admission command", { "neotags.admission.command": command, "neotags.admission.target": target, "user.id": user }, async (span) => {
      let result = "ok";
      let text: string;
      try {
        if (!this.d.operators.includes(user)) {
          result = "denied";
          text = "You don't have permission to run admission commands.";
        } else if (bad) {
          result = "invalid";
          text = cmd.error;
        } else [text, result] = await this.exec(cmd);
      } catch (err) {
        result = "error";
        text = "That failed: shared state is unavailable. Nothing was changed for sure; try again.";
        this.d.log.warn({ err: (err as Error).message }, "admission command failed");
      }
      span.setAttribute("neotags.admission.result", result);
      // Only a permitted review carries a conclusion, so a refused one is never counted.
      const review = !bad && cmd.kind === "review" && result === "ok" ? cmd.review : undefined;
      if (review) span.setAttribute("neotags.admission.review", review);
      this.d.log.info({ command, target, user, result, ...(review && { review }) }, "admission command");
      return text;
    });
  }

  private async exec(cmd: AdmissionCommand): Promise<[string, string]> {
    const { cache, state } = this.d;
    // The span and log line are the record: ids expire after 24 h and reviews are weekly, so none is looked up.
    if (cmd.kind === "review") return ["", "ok"];
    if (cmd.kind === "release") {
      const fp = await cache.fpOf(cmd.id);
      if (!fp) return [`Decision \`${cmd.id}\` is unknown or expired, so there is nothing to release.`, "unknown"];
      await state.setRelease(fp, RELEASE_TTL_SEC);
      // The marker already overrides a cached suppress, so a failed delete changes nothing.
      await cache.delete(fp).catch((err: Error) => this.d.log.warn({ err: err.message }, "admission: cached verdict not deleted"));
      return [`Released \`${cmd.id}\`. The next evaluation (within the rule's frequency) will be sent as usual.`, "ok"];
    }
    if (cmd.kind === "off") {
      await state.setOff(cmd.rule, cmd.sec);
      return [`Suppression of \`${cmd.rule}\` is off for ${human(cmd.sec)}. \`admission on ${cmd.rule}\` turns it back on.`, "ok"];
    }
    await state.clearOff(cmd.rule);
    return [`Suppression of \`${cmd.rule}\` is back on.`, "ok"];
  }
}
