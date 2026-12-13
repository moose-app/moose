import type { Logger } from "pino";
import { inSpan } from "../telemetry/spans.js";
import type { AdmissionCache } from "./cache.js";
import type { AdmissionMarkers } from "./state.js";

// Slack commands that write the release and off markers (docs/design/013 §8). Operators only; replies are ephemeral.

export type AdmissionCommand = { kind: "release"; id: string } | { kind: "off"; rule: string; sec: number } | { kind: "on"; rule: string };

export const RELEASE_TTL_SEC = 7200;
export const OFF_DEFAULT_SEC = 7200;
export const OFF_MAX_SEC = 86_400;

/** The route's fixed triggers (router `trigger()` allows trailing punctuation); wrong arguments are answered by `run`. */
export const ADMISSION_TRIGGERS = ["admission\\s+(?:release|off|on)\\b.*"];

export const ADMISSION_USAGE = "Usage: `admission release <adm_id>`, `admission off <rule name> [30m|2h]` (at most 24h, default 2h), `admission on <rule name>`.";

const unquote = (s: string) => s.trim().replace(/^[`"'“”]+|[`"'“”]+$/g, "").trim();

/** Slack sends `<url|label>` / `<url>` for links and escapes & < >. */
const slackText = (s: string) =>
  s.replace(/<([^<>|]+)\|([^<>]+)>/g, "$2").replace(/<([^<>|]+)>/g, "$1").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** The command in a request; undefined when it is not one, `error` when it is but cannot be read. */
export function parseAdmissionCommand(raw: string): AdmissionCommand | { error: string } | undefined {
  const text = slackText(raw);
  const m = /^\s*admission\s+(release|off|on)(?:\s+(.*?))?[\s.!?]*$/is.exec(text);
  if (!m) return undefined;
  const kind = m[1]!.toLowerCase();
  const arg = m[2] ?? "";
  if (kind === "release") {
    const id = /^`?(adm_[a-z0-9]+)`?$/i.exec(arg.trim())?.[1];
    return id ? { kind: "release", id: id.toLowerCase() } : { error: `That is not a decision id. ${ADMISSION_USAGE}` };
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

  /** Runs the command for `user`; the text is the reply for them alone. One log line and one span per call. A command that could not be read is answered with its error, to operators only. */
  run(cmd: AdmissionCommand | { error: string }, user: string): Promise<string> {
    const bad = "error" in cmd;
    const command = bad ? "invalid" : cmd.kind;
    const target = bad ? "" : cmd.kind === "release" ? cmd.id : cmd.rule;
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
      this.d.log.info({ command, target, user, result }, "admission command");
      return text;
    });
  }

  private async exec(cmd: AdmissionCommand): Promise<[string, string]> {
    const { cache, state } = this.d;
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
