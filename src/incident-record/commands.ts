import type { Logger } from "pino";
import { DatabaseUnavailable } from "../db/tx.js";
import { resolveRequesterIdentity, slackText, type SlackReader } from "../integrations/slack.js";
import type { OnyxClient } from "../integrations/onyx.js";
import { redact } from "../integrations/redact.js";
import type { LlmClient } from "../llm/client.js";
import { ConfluenceError, type ConfluenceApi } from "../outbox/confluence.js";
import { attach } from "../sessions/attach.js";
import { PgSessions } from "../sessions/pg.js";
import { fitToBudget, line, prepare } from "../skills/kb-collect/prepare.js";
import type { Transactor } from "../store/index.js";
import { sessionKey } from "../store/sessions.js";
import type { Task } from "../task.js";
import type { TriageMemory } from "../triage/followup.js";
import { Ledger } from "../triage/ledger.js";
import { evidenceUrl } from "../triage/links.js";
import { WriteRefused } from "../write-controls/gate.js";
import { byTime, clean, draftSections, emptySections, MAX_TEXT, MAX_TITLE, markdown, SECTIONS, slackLines, storageBody, type Doc, type Evidence, type Section } from "./draft.js";
import { PgIncidentRecords, type IncidentRecord, type Page } from "./store.js";

// Slack `write this up`: a draft of the incident's record, changed and confirmed by the person who asked, then written
// to Confluence and the knowledge base. Code reads every command; the model only words the statements.

export const INCIDENT_TRIGGERS = [
  "write (?:this|it) up",
  "(?:draft (?:the |an )?)?incident (?:record|write-?up)",
  "写(?:一下)?(?:事故记录|事故复盘|复盘)",
  "write-?up",
  "writeup\\s+(?:show|evidence|edit|add|remove|cause|publish|discard)(?![\\w-])[\\s\\S]*",
];
export const INCIDENT_USAGE =
  "Usage, in a thread of a public channel: `write this up` drafts the incident record (again to update it). Then `writeup show`, `writeup evidence`, " +
  "`writeup edit <impact|timeline|cause|handling|followups> <n> <text>`, `writeup edit title <text>`, `writeup add <section> <text> [M2]`, `writeup remove <section> <n>`, " +
  "`writeup cause confirmed`, `writeup publish <revision>` or `writeup discard`.";

/** Threads of one session a draft reads. */
const MAX_THREADS = 3;
const TRANSCRIPT_CHARS = 30_000;
/** Slack cuts a long message: a draft goes in pieces. */
const PIECE_CHARS = 12_000;
const LISTED = 60;
const CITE = /\[\s*([ME]\d{1,4}(?:\s*,\s*[ME]\d{1,4})*)\s*\]/g;

export interface IncidentRecordOptions {
  db: Transactor;
  llm: LlmClient;
  /** Both write-gated; absent without their credentials or settings. */
  onyx?: OnyxClient;
  confluence?: ConfluenceApi;
  target: { space: string; parent: string };
  /** The latest triage a thread shows; absent without triage. */
  memory(messages: Awaited<ReturnType<SlackReader["thread"]>>, botUserId: string): Promise<TriageMemory | undefined>;
  emailDomains: readonly string[];
  log: Pick<Logger, "info" | "warn" | "error">;
}

/** A command in its thread, its checks passed. */
interface Here {
  task: Task;
  slack: SlackReader;
  team: string;
  user: string;
  channel: string;
  threadTs: string;
  sessionId: string;
}

const CHANGED = "The record changed, or is being published, while I worked: look at `writeup show` and try again.";
const NONE = "This thread has no draft. `write this up` makes one.";

export class IncidentRecordCommands {
  private records = new PgIncidentRecords();
  private sessions = new PgSessions();

  constructor(private o: IncidentRecordOptions) {}

  /** The reply, for the sender's eyes only, in pieces Slack takes whole. */
  async run(task: Task, slack: SlackReader): Promise<string[]> {
    try {
      return pieces(await this.dispatch(task, slack));
    } catch (err) {
      if (!(err instanceof DatabaseUnavailable)) throw err;
      this.o.log.error({ err: err.message }, "incident record command failed");
      return ["I can't reach the database right now; try again shortly."];
    }
  }

  private async dispatch(task: Task, slack: SlackReader): Promise<string[] | string> {
    if (!task.thread || !task.triggerTs || task.dm) return INCIDENT_USAGE;
    if (task.viaApp) return "That has to be typed by you in Slack, not posted by an app.";
    const who = await resolveRequesterIdentity(slack, task.actor.id, this.o.emailDomains);
    if (!who.ok && who.reason !== "email_missing") {
      return who.reason === "lookup_failed" || who.reason === "lookup_unavailable" ? "I couldn't ask Slack about your account; try again shortly." : "Only company members can write up incidents: not guests, external or app accounts.";
    }
    const team = (await slack.botWorkspace?.().catch(() => undefined))?.teamId;
    if (!team) return "I couldn't ask Slack which workspace this is; try again shortly.";
    const channel = task.reply.channel;
    if ((await slack.channel(channel)).kind !== "public") {
      return "I only write up threads of public channels: the record goes where the whole company can read it.";
    }
    const threadTs = task.thread.ts;
    const sessionId = await this.o.db.transaction(async (tx) => {
      const { sessionId } = await attach(tx, this.sessions, [sessionKey.slack(team, channel, threadTs)]);
      return this.sessions.current(tx, sessionId);
    });
    const here: Here = { task, slack, team, user: task.actor.id, channel, threadTs, sessionId };

    const words = task.text.trim().split(/\s+/);
    if (words[0]?.toLowerCase() !== "writeup" || words.length === 1) return this.draft(here);
    const verb = words[1]!.toLowerCase().replace(/[.!?]+$/, "");
    const record = await this.o.db.transaction((tx) => this.records.get(tx, sessionId));
    if (!record || record.state === "discarded") return NONE;
    if (verb === "show") return this.shown(record);
    if (verb === "evidence") return this.evidence(record.doc);
    if (record.requester !== here.user) return `Only <@${record.requester}>, who asked for this draft, may change it. \`write this up\` makes a new revision that is yours.`;
    const section = SECTIONS.find((s) => s === words[2]?.toLowerCase());
    const n = Number(words[3]);
    const rest = (skip: number) => slackText(task.text.trim().replace(new RegExp(`^(?:\\S+\\s+){${skip}}`), ""));
    switch (verb) {
      case "edit":
        if (words[2]?.toLowerCase() === "title" && words.length > 3) return this.retitle(record, rest(3));
        return section && words.length > 4 && record.doc.sections[section][n - 1] ? this.write(here, record, section, rest(4), n - 1) : INCIDENT_USAGE;
      case "add":
        return section && words.length > 3 ? this.write(here, record, section, rest(3)) : INCIDENT_USAGE;
      case "remove":
        return section && record.doc.sections[section][n - 1] ? this.remove(record, section, n - 1) : INCIDENT_USAGE;
      case "cause":
        if (words[2]?.toLowerCase().replace(/[.!?]+$/, "") !== "confirmed") return INCIDENT_USAGE;
        if (!record.doc.sections.cause.length) return "There is no cause to confirm: `writeup add cause <text>` first.";
        return this.save(record, { ...record.doc, causeConfirmedBy: here.user, kept: keep(record.doc, "cause") });
      case "publish":
        return this.publish(here, record, Number(words[2]?.replace(/[.!?]+$/, "")));
      case "discard":
        return this.discard(record);
      default:
        return INCIDENT_USAGE;
    }
  }

  private shown(r: IncidentRecord): string[] {
    const foot =
      r.state === "published"
        ? `Published, revision ${r.revision}${r.page?.url ? `: <${r.page.url}|page>` : ""}. \`write this up\` or an edit starts a new revision.`
        : `Draft, revision ${r.revision}. Nothing is written outside Slack until <@${r.requester}> sends \`writeup publish ${r.revision}\`; \`writeup discard\` drops it.`;
    return [...slackLines(r.doc), foot];
  }

  private evidence(doc: Doc): string[] {
    const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    return [
      ...doc.evidence.slice(-LISTED).map((e) => `• ${e.url ? `<${e.url.replaceAll("|", "%7C")}|${e.id}>` : e.id} ${esc(e.label)}`),
      ...(doc.evidence.length > LISTED ? [`_Only the latest ${LISTED} of ${doc.evidence.length}._`] : []),
    ];
  }

  private async save(record: IncidentRecord, doc: Doc): Promise<string[] | string> {
    const next = await this.o.db.transaction((tx) => this.records.change(tx, record, { doc, state: "draft" }));
    return next ? this.shown(next) : CHANGED;
  }

  private retitle(record: IncidentRecord, text: string) {
    const title = clean(text, MAX_TITLE);
    return title ? this.save(record, { ...record.doc, title, kept: keep(record.doc, "title") }) : INCIDENT_USAGE;
  }

  private remove(record: IncidentRecord, section: Section, at: number) {
    const list = record.doc.sections[section].filter((_, i) => i !== at);
    return this.save(record, changed(record.doc, section, list));
  }

  /** A person's statement: it cites the evidence it names; outside the timeline, else the message that says it. */
  private async write(here: Here, record: IncidentRecord, section: Section, text: string, at?: number): Promise<string[] | string> {
    const evidence = record.doc.evidence.map((e) => ({ ...e }));
    const cites = [...new Set([...text.matchAll(CITE)].flatMap((m) => m[1]!.split(/\s*,\s*/)))];
    const unknown = cites.filter((id) => !evidence.some((e) => e.id === id));
    if (unknown.length) return `There is no evidence ${unknown.join(", ")}; see \`writeup evidence\`.`;
    const body = clean(text.replace(CITE, ""), MAX_TEXT);
    if (!body) return INCIDENT_USAGE;
    if (!cites.length && at !== undefined) cites.push(...record.doc.sections[section][at]!.cites);
    if (!cites.length) {
      if (section === "timeline") return "A timeline event needs its evidence: add an id in brackets, e.g. `[M2]`; see `writeup evidence`.";
      const ts = here.task.triggerTs!;
      const own = { id: nextId(evidence, "M"), label: `a statement of its author: ${body.slice(0, 80)}`, channel: here.channel, ts };
      evidence.push(own);
      cites.push(own.id);
    }
    try {
      for (const e of evidence) if (cites.includes(e.id) && !e.url && e.channel && e.ts) e.url = await here.slack.permalink(e.channel, e.ts);
    } catch (err) {
      this.o.log.warn({ err }, "incident record: no link to the evidence");
      return "I couldn't get the link to that evidence from Slack; try again shortly.";
    }
    const list = [...record.doc.sections[section]];
    list[at ?? list.length] = { text: body, cites, by: here.user };
    return this.save(record, changed({ ...record.doc, evidence }, section, list));
  }

  private async draft(here: Here): Promise<string[] | string> {
    const old = await this.o.db.transaction((tx) => this.records.get(tx, here.sessionId));
    if (old?.publishing) return CHANGED;
    const found = await this.gather(here, old && old.state !== "discarded" ? old.doc : undefined);
    if (!found) return "There is nothing in this thread to write up yet.";
    let drafted;
    try {
      // Only what this run was shown may be cited.
      drafted = await draftSections(this.o.llm, found.sources, new Set(found.sources.lines.map((l) => l.slice(0, l.indexOf(" ")))));
    } catch (err) {
      this.o.log.warn({ err }, "incident record: not drafted");
      return old && old.state !== "discarded" ? "I couldn't draft it just now. The earlier draft is unchanged." : "I couldn't draft it just now; try again shortly.";
    }
    const doc: Doc = { ...found.doc, dropped: drafted.dropped };
    for (const s of SECTIONS) if (!doc.kept.includes(s)) doc.sections[s] = drafted.sections[s];
    // Links for what is cited only: each is a Slack call.
    const cited = new Set(SECTIONS.flatMap((s) => doc.sections[s].flatMap((i) => i.cites)));
    for (const e of doc.evidence) {
      if (cited.has(e.id) && !e.url && e.channel && e.ts) e.url = await here.slack.permalink(e.channel, e.ts).catch(() => undefined);
    }
    // Without its link a citation can't be followed: the statement goes.
    const linked = new Set(doc.evidence.filter((e) => e.url).map((e) => e.id));
    for (const s of SECTIONS) {
      const list = doc.sections[s].map((i) => ({ ...i, cites: i.cites.filter((c) => linked.has(c)) })).filter((i) => i.cites.length);
      doc.dropped += doc.sections[s].length - list.length;
      doc.sections[s] = s === "timeline" ? byTime(doc, list) : list;
    }
    const saved = await this.o.db.transaction((tx) =>
      old
        ? this.records.change(tx, old, { doc, state: "draft", requester: here.user })
        : this.records.create(tx, { sessionId: here.sessionId, team: here.team, channel: here.channel, threadTs: here.threadTs, requester: here.user, doc }),
    );
    if (!saved) return CHANGED;
    this.o.log.info({ recordId: saved.id, revision: saved.revision, by: here.user }, "incident record drafted");
    const kept = doc.kept.length && old ? [`_Kept as changed by people: ${doc.kept.join(", ")}._`] : [];
    return [...this.shown(saved), ...kept];
  }

  /**
   * The session's evidence from its threads in public channels: people's and other bots' messages, and the queries the
   * thread's triage cites. Ids already given (in `old`) stay.
   */
  private async gather(here: Here, old: Doc | undefined) {
    const evidence: Evidence[] = old ? old.evidence.map((e) => ({ ...e })) : [];
    const keys = await this.o.db.transaction((tx) => this.sessions.keys(tx, here.sessionId));
    const others = keys
      .map((k) => k.split(":"))
      .filter(([platform, team, channel, ts]) => platform === "slack" && team === here.team && channel && ts && !(channel === here.channel && ts === here.threadTs))
      .map(([, , channel, ts]) => ({ channel: channel!, ts: ts! }))
      .sort((a, b) => Number(b.ts) - Number(a.ts));
    const commands = INCIDENT_TRIGGERS.map((t) => new RegExp(`^@[^\\s]+\\s+(?:${t})[\\s.!?]*$`, "i"));
    const lines: string[] = [];
    let memory: TriageMemory | undefined;
    let root: string | undefined;
    let hidden = 0;
    let unread = 0;
    let read = 0;
    for (const t of [{ channel: here.channel, ts: here.threadTs }, ...others]) {
      const kind = await here.slack.channel(t.channel).then((c) => c.kind, () => undefined);
      if (kind !== "public") {
        if (kind) hidden++;
        else unread++;
        continue;
      }
      if (read >= MAX_THREADS) {
        unread++;
        continue;
      }
      let all;
      try {
        all = await here.slack.thread(t.channel, t.ts);
      } catch (err) {
        if (read === 0) throw err;
        unread++;
        continue;
      }
      read++;
      memory ??= await this.o.memory(all, here.task.botUserId ?? "");
      // My own messages are conclusions, not evidence; commands to me are not events.
      const messages = all.filter((m) => m.userId !== here.task.botUserId && m.ts !== here.task.triggerTs && !commands.some((c) => c.test(m.text)));
      for (const m of fitToBudget(prepare(messages), TRANSCRIPT_CHARS / MAX_THREADS).msgs) {
        root ??= m.text;
        let e = evidence.find((x) => x.channel === t.channel && x.ts === m.ts);
        if (!e) {
          e = { id: nextId(evidence, "M"), label: `${m.who}: ${clean(m.text, 80)}`, channel: t.channel, ts: m.ts };
          evidence.push(e);
        }
        lines.push(line(m).replace(/^#\d+/, e.id));
      }
    }
    if (!lines.length) return undefined;
    const triage = memory && triageEvidence(memory, evidence, lines);
    const doc: Doc = {
      title: old?.kept.includes("title") ? old.title : clean(root ?? "", MAX_TITLE) || "Incident",
      sections: emptySections(),
      evidence,
      kept: old?.kept ?? [],
      hidden,
      unread,
      dropped: 0,
    };
    for (const s of SECTIONS) if (old?.kept.includes(s)) doc.sections[s] = old.sections[s];
    if (old?.causeConfirmedBy) doc.causeConfirmedBy = old.causeConfirmedBy;
    return { doc, sources: { lines, ...(triage && { triage }) } };
  }

  private async publish(here: Here, r: IncidentRecord, revision: number): Promise<string[] | string> {
    if (revision !== r.revision) return `Name the revision you checked: \`writeup show\`, then \`writeup publish ${r.revision}\`.`;
    if (r.state === "published") return `Revision ${r.revision} is published already.`;
    const { onyx, confluence } = this.o;
    if (!onyx || !confluence) return "I can't publish: Confluence or the knowledge base is not configured. The draft stays.";
    if (!SECTIONS.some((s) => r.doc.sections[s].length)) return "The draft says nothing yet: there is nothing to publish.";
    // A channel may have turned private since the draft.
    const cited = new Set(SECTIONS.flatMap((s) => r.doc.sections[s].flatMap((i) => i.cites)));
    const channels = new Set(r.doc.evidence.filter((e) => cited.has(e.id) && e.channel).map((e) => e.channel!));
    for (const c of channels) {
      if ((await here.slack.channel(c)).kind !== "public") return `The draft cites <#${c}>, which is not a public channel now. \`write this up\` again, or remove what cites it.`;
    }
    const users = new Set([here.user, ...(r.doc.causeConfirmedBy ? [r.doc.causeConfirmedBy] : []), ...SECTIONS.flatMap((s) => r.doc.sections[s].flatMap((i) => i.by ?? []))]);
    const names = new Map(await Promise.all([...users].map(async (u) => [u, await here.slack.userName(u)] as const)));
    const name = (u: string) => names.get(u) ?? u;
    if (!(await this.o.db.transaction((tx) => this.records.claim(tx, r)))) return CHANGED;

    let page: Page | undefined = r.page ?? undefined;
    try {
      page = await this.writePage(confluence, r, storageBody(r.doc, name, here.user));
      await onyx.upsert({
        id: kbId(r.id),
        semantic_identifier: page.title,
        sections: [{ text: markdown(r.doc, name), link: page.url! }],
        metadata: { type: "incident_record", origin: "neotags", source_visibility: "public-channel", recorded_by: name(here.user), slack_user: here.user },
        doc_updated_at: new Date().toISOString(),
      });
      await this.o.db.transaction((tx) => this.records.published(tx, r));
    } catch (err) {
      await this.o.db.transaction((tx) => this.records.release(tx, r.id));
      const written = (await this.o.db.transaction((tx) => this.records.get(tx, r.sessionId)))?.page?.url;
      this.o.log.warn({ err, recordId: r.id, revision }, "incident record not published");
      const why = err instanceof WriteRefused ? err.message : err instanceof ConfluenceError ? `Confluence answered ${err.status}.` : "The write failed; it has been logged.";
      return `${why} The record is not fully published${written ? `: <${written}|the page> is written, the knowledge base is not` : ""}. \`writeup publish ${r.revision}\` tries again.`;
    }
    // Adoption and time to a record are read from these and the rows.
    this.o.log.info({ recordId: r.id, revision, by: here.user, sinceThreadSec: Math.round(Date.now() / 1000 - Number(r.threadTs)), sinceDraftSec: Math.round((Date.now() - r.createdAt.getTime()) / 1000) }, "incident record published");
    return `Published revision ${r.revision}: <${page.url}|Confluence page>, and saved to the knowledge base.`;
  }

  /** Creates the record's page, or rewrites it. */
  private async writePage(api: ConfluenceApi, r: IncidentRecord, body: string): Promise<Page> {
    const { space, parent } = this.o.target;
    const save = (page: Page) => this.o.db.transaction((tx) => this.records.setPage(tx, r.id, page));
    // Titles are unique per space; the record's id keeps this one its own.
    const title = `Incident: ${r.doc.title.slice(0, 120)} (${r.id.slice(0, 8)})`;
    if (r.page?.id) {
      await api.updatePage(r.page.id, { title, body });
      const page = { ...r.page, title };
      await save(page);
      return page;
    }
    // The parent is only a number: it must really be in the allowed space.
    const spaceId = (await api.spaceIds([space])).get(space);
    const container = await api.container(parent);
    if (!spaceId || !container || String(container.obj.spaceId) !== spaceId) throw new Error(`the parent ${parent} is not in space ${space}`);
    // An earlier attempt may have created it and lost the answer.
    const pending = r.page?.title;
    const found = pending ? (await api.pagesTitled(spaceId, pending)).find((p) => String(p.parentId) === parent) : undefined;
    if (!found) await save({ title });
    const made = found ?? (await api.createPage({ spaceId, parentId: parent, title, body }));
    const page = { title, id: String(made.id), url: api.pageUrl(made) };
    await save(page);
    if (found) await api.updatePage(page.id, { title, body });
    return page;
  }

  /** Drops a draft. What was never published leaves nothing outside, a page from a failed publication included. */
  private async discard(r: IncidentRecord): Promise<string> {
    if (r.state === "published") return "It is published: there is no draft to discard.";
    if (!(await this.o.db.transaction((tx) => this.records.claim(tx, r)))) return CHANGED;
    const partial = !r.publishedAt && r.page;
    try {
      if (partial) await this.unpublish(r);
    } catch (err) {
      this.o.log.warn({ err, recordId: r.id }, "incident record: page of a failed publication not removed");
      return err instanceof WriteRefused ? `${err.message} The draft stays.` : "I couldn't remove what the failed publication wrote; the draft stays. Try `writeup discard` again.";
    } finally {
      await this.o.db.transaction((tx) => this.records.release(tx, r.id));
    }
    const done = await this.o.db.transaction((tx) => this.records.change(tx, r, { state: "discarded", ...(partial && { dropPage: true }) }));
    if (!done) return CHANGED;
    this.o.log.info({ recordId: r.id, by: r.requester }, "incident record discarded");
    return r.publishedAt ? "Discarded the new revision. The record published before stays as it is." : "Discarded. Nothing of it is outside Slack.";
  }

  private async unpublish(r: IncidentRecord): Promise<void> {
    const { onyx, confluence } = this.o;
    if (!onyx || !confluence) throw new Error("Confluence or the knowledge base is not configured");
    const { title, id } = r.page!;
    let ids = id ? [id] : [];
    if (!id) {
      const spaceId = (await confluence.spaceIds([this.o.target.space])).get(this.o.target.space);
      if (spaceId) ids = (await confluence.pagesTitled(spaceId, title)).filter((p) => String(p.parentId) === this.o.target.parent).map((p) => String(p.id));
    }
    for (const page of ids) await confluence.deletePage(page);
    // Its upsert may have landed with the answer lost.
    await onyx.delete(kbId(r.id)).catch((err: unknown) => {
      if ((err as { status?: number }).status !== 404) throw err;
    });
  }
}

const kbId = (recordId: string) => `neotags-incident-${recordId}`;

const keep = (doc: Doc, what: Section | "title"): Doc["kept"] => [...new Set([...doc.kept, what])];

/** A person's change to a section; a confirmation was of the cause as it was. */
function changed(doc: Doc, section: Section, list: Doc["sections"][Section]): Doc {
  const sections = { ...doc.sections, [section]: section === "timeline" ? byTime(doc, list) : list };
  const { causeConfirmedBy, ...rest } = doc;
  return { ...rest, sections, kept: keep(doc, section), ...(section !== "cause" && causeConfirmedBy && { causeConfirmedBy }) };
}

function nextId(evidence: readonly Evidence[], kind: "M" | "E"): string {
  return `${kind}${1 + Math.max(0, ...evidence.filter((e) => e.id.startsWith(kind)).map((e) => Number(e.id.slice(1))))}`;
}

/**
 * The queries the triage's answer cites that have a link, added to `evidence`, and the answer as the model is shown it,
 * citing our ids. Follow-ups' queries stay out: a question asked elsewhere may shape them.
 */
function triageEvidence(memory: TriageMemory, evidence: Evidence[], lines: string[]): string | undefined {
  const answer = memory.answer;
  if (!answer) return undefined;
  const ledger = new Ledger(() => undefined, { evidence: memory.evidence, ...(memory.folders && { folders: memory.folders }) });
  const ids = new Map<string, string>();
  for (const cited of answer.evidence) {
    const q = ledger.get(cited.id);
    const url = q && q.trust !== "agent" ? evidenceUrl(q, memory.alert.baseUrl, ledger) : undefined;
    if (!q || !url) continue;
    let e = evidence.find((x) => x.url === url);
    if (!e) {
      const range = q.sql?.request_body.query;
      e = { id: nextId(evidence, "E"), label: clean(cited.label, 120), url, ...(range && { window: [range.start_time, range.end_time] as [number, number] }) };
      evidence.push(e);
    }
    ids.set(cited.id, e.id);
    lines.push(`${e.id} [query] ${e.label}`);
  }
  const text = JSON.stringify({ summary: answer.summary, cause: answer.cause, actions: answer.actions }).replace(/\bE(\d{1,3})\b/g, (id) => ids.get(id) ?? "?");
  return redact(text).text;
}

/** Lines joined into messages of at most PIECE_CHARS. */
function pieces(reply: string[] | string): string[] {
  const out: string[] = [];
  for (const l of typeof reply === "string" ? [reply] : reply) {
    if (out.length && out.at(-1)!.length + l.length < PIECE_CHARS) out[out.length - 1] += `\n${l}`;
    else out.push(l);
  }
  return out;
}
