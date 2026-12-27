import { quoted, who } from "../actions/card.js";
import { isObj } from "../guardrails/tools.js";
import { redact } from "../integrations/redact.js";
import { esc } from "../triage/render.js";
import { HIDDEN } from "./request.js";

// A proposed change as the approvers read it (docs/design/024-api-operations.md §5). Code writes every fact; the
// model's words are the note alone. In phase 1 it is an ordinary reply without buttons: a person runs it by hand.

export type Warning = "deletes" | "grants_access" | "returns_key";

export interface ProposedStep {
  summary: string;
  method: string;
  /** Path and query as they are sent. */
  target: string;
  /** What it sends besides: headers and body, one line each. */
  sends: string[];
  /** The current state, one line each. */
  now: string[];
}

export interface Proposal {
  api: string;
  environment: string;
  production: boolean;
  host: string;
  steps: ProposedStep[];
  warnings: Warning[];
  /** What code could not check, for the approver to look at. Names from the document or the model go through `code`. */
  notices: string[];
  /** The step whose answer has a key, and the fields it is in. */
  key?: { step: number; fields: string[] };
  /** The model's own words, redacted. */
  note: string;
}

/** Who is on the card: Slack ids, all set by code. */
export interface ProposalPeople {
  requester: string;
  /** The person the change is for, when an approver asked in their thread. */
  onBehalfOf?: string | undefined;
  approvers: readonly string[];
}

/** One section block's text at most (Slack: 3000), and all steps together: more is not read before it is approved. */
const SECTION_CHARS = 2800;
const STEPS_CHARS = 11_000;
const NOTE_CHARS = 800;

const HIDDEN_ALL = new RegExp(HIDDEN.source, "gu");
/** Characters that show nothing, or turn the text around, written out: two accounts that look alike are not the same. */
export const visible = (s: string): string => s.replace(HIDDEN_ALL, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);

/** A value on one line. JSON, so that `"true"` is not `true`; without a backtick, which would end the code block. */
export const shown = (v: unknown): string => visible(JSON.stringify(v) ?? "null").replace(/`/g, "\\u0060");

/** A field's name on a line of code: as safe as a value. */
export const nameShown = (s: string): string => shown(s).slice(1, -1);

/** A name outside a code block, as code: nothing in it is formatted or becomes a link. */
export const code = (s: string): string => `\`${nameShown(s.length > 100 ? `${s.slice(0, 100)}…` : s)}\``;

/** An object as one line per field, anything else as one line. */
export function lines(v: unknown): string[] {
  if (!isObj(v) || !Object.keys(v).length) return [shown(v)];
  return Object.entries(v).map(([k, x]) => `${nameShown(k)}: ${shown(x)}`);
}

/** The current state goes through the redactor too: its fields were judged by name only. */
export const stateLines = (v: unknown): string[] => lines(v).map((l) => redact(l).text);

const WARNINGS: Record<Warning, string> = { deletes: "Deletes data", grants_access: "Grants access", returns_key: "Returns a key" };

function stepText(s: ProposedStep, i: number): string[] {
  // Slack's `@` and `:` in a path need no escape; written out they are easier to compare.
  const target = visible(s.target.replace(/%40/g, "@").replace(/%3A/gi, ":")).replace(/`/g, "%60");
  const body = [`${s.method} ${target}`, ...s.sends.map((l) => `  ${l}`), ...(s.now.length ? ["now:", ...s.now.map((l) => `  ${l}`)] : [])];
  return codeSections(`*${i + 1}. ${esc(visible(s.summary).replace(/[*_~`]/g, ""))}*`, body);
}

/** Lines in code blocks of at most SECTION_CHARS each, the first under `title`. A line is never cut. */
function codeSections(title: string, body: readonly string[]): string[] {
  const out: string[] = [];
  let head = `${title}\n`;
  let block: string[] = [];
  let size = 0;
  for (const line of body.map(esc)) {
    if (block.length && size + line.length > SECTION_CHARS) {
      out.push(`${head}\`\`\`${block.join("\n")}\`\`\``);
      head = "";
      block = [];
      size = 0;
    }
    block.push(line);
    size += line.length + 1;
  }
  out.push(`${head}\`\`\`${block.join("\n")}\`\`\``);
  return out;
}

/** Why the steps do not fit on one card; undefined when they do. What is not shown cannot be approved. */
export function tooLong(p: Pick<Proposal, "steps">): string | undefined {
  const sections = p.steps.flatMap(stepText);
  if (sections.some((s) => s.length > 3000)) return "one field is too long to show";
  const total = sections.reduce((n, s) => n + s.length, 0);
  return total > STEPS_CHARS || sections.length > 20 ? "it is too long to show on one card; split it into smaller changes" : undefined;
}

const mention = (id: string) => (id.startsWith("S") ? `<!subteam^${id}>` : who(id));

/** `note`: the model's note, as it may be posted in this channel. */
export function renderProposal(p: Proposal, people: ProposalPeople, note: string): { text: string; blocks: unknown[] } {
  const recipient = people.onBehalfOf ?? people.requester;
  const title = `${p.production ? "🔴" : "🟡"} ${p.environment.toUpperCase()} · ${p.api} · ${p.host}`;
  const warnings = [...p.warnings.map((w) => WARNINGS[w]), ...(p.production ? ["Production"] : [])];
  const sections = [
    `*Proposed change.* Nothing has run.\n*Requested by* ${who(people.requester)}${people.onBehalfOf ? ` for ${who(people.onBehalfOf)}` : ""}`,
    ...p.steps.flatMap(stepText),
    ...(warnings.length ? [`:warning: *${warnings.join(" · ")}*`] : []),
    ...(p.notices.length ? [p.notices.map((n) => `:grey_question: ${esc(visible(n))}`).join("\n")] : []),
    ...(p.key ? [`:key: The answer of step ${p.key.step} has a key, for ${who(recipient)}. Send it by direct message, never in this thread.`] : []),
    ...(note.trim() ? [`*Moose's note:* ${quoted(visible(note.replace(/\s+/g, " ")), NOTE_CHARS)}`] : []),
    `${people.approvers.map(mention).join(" ")} please check it. If it is right, run it by hand and say so here.`,
  ];
  return {
    // Complete in itself: it is all there is when Slack refuses the blocks.
    text: [`*${esc(title)}*`, ...sections].join("\n\n"),
    blocks: [
      { type: "header", text: { type: "plain_text", text: title.slice(0, 150) } },
      // Always expanded: nothing to approve may be behind "See more". Verbatim: a URL or an `@channel` in a summary or
      // a value stays text; only the mentions that code wrote are ones.
      ...sections.map((text) => ({ type: "section", expand: true, text: { type: "mrkdwn", text, verbatim: true } })),
    ],
  };
}
