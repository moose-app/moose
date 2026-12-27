import { redact } from "../src/integrations/redact.js";
import type { HarnessEvent } from "./types.js";

/** Longest text kept in one recorded event. */
const MAX_TEXT = 16_000;
const MAX_NAME = 256;
const TEXT_FIELDS = new Set(["input", "output", "text", "error", "message"]);
const MARK = "[REDACTED]";

export const SECRET_NAME = /(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|KEY)$/;

/**
 * Values in this process's environment that look like secrets by name. The harness is never given them, but one that
 * runs as the same user can read them from /proc, so they are also kept out of what it says.
 */
export function envSecrets(env: NodeJS.ProcessEnv): string[] {
  return Object.entries(env).flatMap(([name, v]) => (v && v.length >= 12 && SECRET_NAME.test(name) ? [v] : []));
}

/** Removes the run's known secrets, then what looks like one. */
export class Scrubber {
  private readonly secrets: string[];

  constructor(secrets: string[]) {
    // Longest first: one may contain another.
    this.secrets = [...new Set(secrets.filter(Boolean))].sort((a, b) => b.length - a.length);
  }

  text(s: string): string {
    // Bounded before the patterns run, with room for a secret across the cut.
    const out = redact(this.known(s.slice(0, MAX_TEXT * 2))).text;
    return s.length > MAX_TEXT && out.length > MAX_TEXT ? `${out.slice(0, MAX_TEXT)}… [truncated]` : out;
  }

  /** The end of a stream: a secret cut in half at its start would not be recognized, so that part is dropped. */
  tail(s: string, max: number): string {
    return redact(this.known(s)).text.slice(-max);
  }

  /** Characters `tail` needs beyond `max`. */
  get slack(): number {
    return Math.max(1_000, ...this.secrets.map((s) => s.length));
  }

  /** Every string in an event. Call ids look random, so names and ids lose only the known secrets, not their identity. */
  event(e: HarnessEvent): HarnessEvent {
    const clean = (k: string, v: string) => (TEXT_FIELDS.has(k) ? this.text(v) : this.known(v).slice(0, MAX_NAME));
    return Object.fromEntries(Object.entries(e).map(([k, v]) => [k, typeof v === "string" ? clean(k, v) : v])) as HarnessEvent;
  }

  private known(s: string): string {
    return this.secrets.reduce((out, secret) => out.replaceAll(secret, MARK), s);
  }

  in(bytes: Buffer): boolean {
    return this.secrets.some((s) => bytes.includes(s));
  }
}
