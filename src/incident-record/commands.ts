import type { Logger } from "pino";
import { DatabaseUnavailable } from "../db/tx.js";
import { resolveRequesterIdentity, slackText, type SlackReader } from "../integrations/slack.js";
import type { OnyxClient } from "../integrations/onyx.js";
import { redact } from "../integrations/redact.js";
import type { LlmClient } from "../llm/client.js";
import { ConfluenceError, type ConfluenceApi } from "../outbox/confluence.js";
import { attach } from "../sessions/attach.js";
import { Withdrawn } from "../sessions/cause.js";
import { PgSessions } from "../sessions/pg.js";
import { fitToBudget, line, prepare } from "../skills/kb-collect/prepare.js";
import type { Transactor } from "../store/index.js";
import { sessionKey } from "../store/sessions.js";
import type { Task } from "../task.js";
import type { TriageMemory } from "../triage/followup.js";
import { isObserved, Ledger } from "../triage/ledger.js";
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

const NO_LINK = "I couldn't get the link to that evidence from Slack; try again shortly.";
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
      this.o.log.error({ err: errorText(err) }, "incident record command failed");
      return ["I can't reach the database right now; try again shortly."];
    }
  }

  private async dispatch(task: Task, slack: SlackReader): Promise<string[] | string> {
    if (!task.thread || !task.triggerTs || task.dm) return INCIDENT_USAGE;
    if (task.viaApp) return "That has to be typed by you in Slack, not posted by an app.";
    const who = await resolveRequesterIdentity(slack, task.actor.id, this.o.emailDomains);
    if (!who.ok && who.reason !== "email_missing") {
      return who.reason === "lookup_failed" || who.reason === "lookup_unavailable"
        ? "I couldn't ask Slack about your account; try again shortly."
        : "Only company members can write up incidents: not guests, external or app accounts.";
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
    if (verb !== "discard") {
      const [gone] = await this.notPublic(record.doc, slack);
      if (gone) return `The draft holds content of <#${gone}>, which is not a public channel now. \`write this up\` again to drop it.`;
    }
    if (verb === "show") return this.shown(record);
    if (verb === "evidence") return this.evidence(record.doc);
    if (record.requester !== here.user) return `Only <@${record.requester}>, who asked for this draft, may change it. \`write this up\` makes a new revision that is yours.`;
    const section = SECTIONS.find((s) => s === words[2]?.toLowerCase());
    const n = Number(words[3]);
    // Mentions go out as names, not Slack ids.
    const rest = async (skip: number) => {
      let text = task.text.trim().replace(new RegExp(`^(?:\\S+\\s+){${skip}}`), "");
      for (const [mention, id] of [...text.matchAll(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g)]) text = text.replace(mention, `@${await slack.userName(id!)}`);
      return slackText(text);
    };
    switch (verb) {
      case "edit":
        if (words[2]?.toLowerCase() === "title" && words.length > 3) return this.retitle(record, await rest(3));
        return section && words.length > 4 && record.doc.sections[section][n - 1] ? this.write(here, record, section, await rest(4), n - 1) : INCIDENT_USAGE;
      case "add":
        return section && words.length > 3 ? this.write(here, record, section, await rest(3)) : INCIDENT_USAGE;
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
    return [...slackLines(r.doc), this.status(r)];
  }

  private status(r: IncidentRecord): string {
    const publish = `\`writeup publish ${r.revision}\``;
    if (r.state === "published") return `Published, revision ${r.revision}${r.page?.url ? `: <${r.page.url}|page>` : ""}. \`write this up\` or an edit starts a new revision.`;
    if (ahead(r)) return `Draft, revision ${r.revision}. ${shows(r)} ${publish} finishes it.`;
    if (r.page && !r.publishedAt) return `Draft, revision ${r.revision}. A failed publication may have left a page: ${publish} finishes it, \`writeup discard\` removes it.`;
    return `Draft, revision ${r.revision}. Nothing of it is written outside Slack until <@${r.requester}> sends ${publish}; \`writeup discard\` drops it.`;
  }

  /** The channels of the record's evidence that are not public any more. */
  private async notPublic(doc: Doc, slack: SlackReader): Promise<string[]> {
    const out: string[] = [];
    for (const c of new Set(doc.evidence.flatMap((e) => e.channel ?? []))) {
      if ((await slack.channel(c)).kind !== "public") out.push(c);
    }
    return out;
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
    if (!cites.length) {
      if (section === "timeline") return "A timeline event needs its evidence: add an id in brackets, e.g. `[M2]`; see `writeup evidence`.";
      const ts = here.task.triggerTs!;
      const own = { id: nextId(evidence, "M"), label: `a statement of its author: ${clean(body, 80)}`, channel: here.channel, ts };
      evidence.push(own);
      cites.push(own.id);
    }
    try {
      for (const e of evidence) if (cites.includes(e.id) && !e.url && e.channel && e.ts) e.url = await here.slack.permalink(e.channel, e.ts);
    } catch (err) {
      this.o.log.warn({ err: errorText(err) }, "incident record: no link to the evidence");
      return NO_LINK;
    }
    const list = [...record.doc.sections[section]];
    list[at ?? list.length] = { text: body, cites, by: here.user };
    return this.save(record, changed({ ...record.doc, evidence }, section, list));
  }

  private async draft(here: Here): Promise<string[] | string> {
    const old = await this.o.db.transaction((tx) => this.records.get(tx, here.sessionId));
    if (old?.publishing) return CHANGED;
    const earlier = old && old.state !== "discarded" ? old.doc : undefined;
    const found = await this.gather(here, earlier && without(earlier, new Set(await this.notPublic(earlier, here.slack))));
    if (!found) return "There is nothing in this thread to write up yet.";
    let drafted;
    try {
      // Only what this run was shown may be cited.
      drafted = await draftSections(this.o.llm, found.sources, new Set(found.sources.lines.map((l) => l.slice(0, l.indexOf(" ")))));
    } catch (err) {
      this.o.log.warn({ err: errorText(err) }, "incident record: not drafted");
      return old && old.state !== "discarded" ? "I couldn't draft it just now. The earlier draft is unchanged." : "I couldn't draft it just now; try again shortly.";
    }
    const doc: Doc = { ...found.doc, dropped: drafted.dropped };
    for (const s of SECTIONS) if (!doc.kept.includes(s)) doc.sections[s] = drafted.sections[s];
    // Links for what is cited only: each is a Slack call.
    const cited = new Set(SECTIONS.flatMap((s) => doc.sections[s].flatMap((i) => i.cites)));
    for (const e of doc.evidence) {
      if (!cited.has(e.id) || e.url || !e.channel || !e.ts) continue;
      try {
        e.url = await here.slack.permalink(e.channel, e.ts);
      } catch (err) {
        this.o.log.warn({ err: errorText(err) }, "incident record: no link to the evidence");
        return NO_LINK;
      }
    }
    // Without its link a citation can't be followed: the statement goes.
    const linked = new Set(doc.evidence.filter((e) => e.url).map((e) => e.id));
    for (const s of SECTIONS) {
      const list = doc.sections[s].map((i) => ({ ...i, cites: i.cites.filter((c) => linked.has(c)) })).filter((i) => i.cites.length);
      doc.dropped += doc.sections[s].length - list.length;
      doc.sections[s] = s === "timeline" ? byTime(doc, list) : list;
    }
    const saved = await this.o.db.transaction(async (tx) => {
      // Merged or unmerged since: the record would be kept where the thread no longer looks.
      const key = sessionKey.slack(here.team, here.channel, here.threadTs);
      if ((await this.sessions.hold(tx, here.sessionId)) !== here.sessionId || (await this.sessions.find(tx, key)) !== here.sessionId) return undefined;
      return old
        ? this.records.change(tx, old, { doc, state: "draft", requester: here.user })
        : this.records.create(tx, { sessionId: here.sessionId, team: here.team, channel: here.channel, threadTs: here.threadTs, requester: here.user, doc });
    });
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
    // Commands and questions to me are not events; the message that opens a thread may be both.
    const botUserId = here.task.botUserId;
    const mention = botUserId && `@${await here.slack.userName(botUserId)}`;
    const lines: string[] = [];
    let memory: { of: TriageMemory; channel: string } | undefined;
    let root: string | undefined;
    let hidden = 0;
    let unread = 0;
    let leftOut = 0;
    let longThreads = 0;
    const threads: { channel: string; messages: Awaited<ReturnType<SlackReader["thread"]>> }[] = [];
    for (const t of [{ channel: here.channel, ts: here.threadTs }, ...others]) {
      const kind = await here.slack.channel(t.channel).then(
        (c) => c.kind,
        () => undefined,
      );
      if (kind !== "public") {
        if (kind) hidden++;
        else unread++;
        continue;
      }
      if (threads.length >= MAX_THREADS) {
        unread++;
        continue;
      }
      let all;
      try {
        all = await here.slack.thread(t.channel, t.ts);
      } catch (err) {
        if (!threads.length) throw err;
        unread++;
        continue;
      }
      if (all.truncated) longThreads++;
      const found = memory ? undefined : await this.o.memory(all, botUserId ?? "");
      if (found) memory = { of: found, channel: t.channel };
      // My own messages are conclusions, not evidence.
      const messages = all.filter((m) => (!botUserId || m.userId !== botUserId) && m.ts !== here.task.triggerTs && (m.ts === t.ts || !mention || !m.text.includes(mention)));
      threads.push({ channel: t.channel, messages });
    }
    for (const t of threads) {
      const fitted = fitToBudget(prepare(t.messages), TRANSCRIPT_CHARS / threads.length);
      leftOut += fitted.budgetDropped;
      for (const m of fitted.msgs) {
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
    const triage = memory && triageEvidence(memory.of, memory.channel, evidence, lines);
    const doc: Doc = {
      title: old?.kept.includes("title") ? old.title : clean(root ?? "", MAX_TITLE) || "Incident",
      sections: emptySections(),
      evidence,
      kept: old?.kept ?? [],
      hidden,
      unread,
      dropped: 0,
      leftOut,
      longThreads,
    };
    for (const s of SECTIONS) if (old?.kept.includes(s)) doc.sections[s] = old.sections[s];
    if (old?.causeConfirmedBy) doc.causeConfirmedBy = old.causeConfirmedBy;
    return { doc, sources: { lines, ...(triage && { triage }) } };
  }

  private async publish(here: Here, seen: IncidentRecord, revision: number): Promise<string[] | string> {
    if (revision !== seen.revision) return `Name the revision you checked: \`writeup show\`, then \`writeup publish ${seen.revision}\`.`;
    if (seen.state === "published") return `Revision ${seen.revision} is published already.`;
    const { onyx, confluence } = this.o;
    if (!onyx || !confluence) return "I can't publish: Confluence or the knowledge base is not configured. The draft stays.";
    if (!SECTIONS.some((s) => seen.doc.sections[s].length)) return "The draft says nothing yet: there is nothing to publish.";
    const users = new Set([here.user, ...(seen.doc.causeConfirmedBy ? [seen.doc.causeConfirmedBy] : []), ...SECTIONS.flatMap((s) => seen.doc.sections[s].flatMap((i) => i.by ?? []))]);
    const names = new Map(await Promise.all([...users].map(async (u) => [u, await here.slack.userName(u)] as const)));
    const name = (u: string) => names.get(u) ?? u;
    const r = await this.o.db.transaction((tx) => this.records.claim(tx, seen));
    if (!r) return CHANGED;

    let page: Page | undefined;
    try {
      page = await this.writePage(confluence, r, storageBody(r.doc, name, here.user));
      await drop(onyx, oldKbId(r.id));
      await onyx.upsert({
        id: kbId(r.id),
        semantic_identifier: page.title,
        sections: [{ text: markdown(r.doc, name), link: page.url! }],
        metadata: { type: "incident_record", origin: "moose", source_visibility: "public-channel", recorded_by: name(here.user), slack_user: here.user },
        doc_updated_at: new Date().toISOString(),
      });
      await this.o.db.transaction((tx) => this.records.published(tx, r));
    } catch (err) {
      await this.o.db.transaction((tx) => this.records.release(tx, r.id));
      const now = await this.o.db.transaction((tx) => this.records.get(tx, r.sessionId));
      this.o.log.warn({ err: errorText(err), recordId: r.id, revision }, "incident record not published");
      const why =
        err instanceof WriteRefused
          ? err.message
          : err instanceof Withdrawn
            ? "Cancelled."
            : err instanceof ConfluenceError
              ? `Confluence answered ${err.status}.`
              : "The write failed; it has been logged.";
      const left = page ? `: <${page.url}|the page> shows revision ${revision}, the knowledge base does not` : now?.page?.id && now.page.revision === revision ? ": the page may already show it" : "";
      return `${why} The record is not fully published${left}. \`writeup publish ${revision}\` tries again.`;
    }
    // Adoption and time to a record are read from these and the rows.
    this.o.log.info(
      { recordId: r.id, revision, by: here.user, sinceThreadSec: Math.round(Date.now() / 1000 - Number(r.threadTs)), sinceDraftSec: Math.round((Date.now() - r.createdAt.getTime()) / 1000) },
      "incident record published",
    );
    return `Published revision ${revision}: <${page.url}|Confluence page>, and saved to the knowledge base.`;
  }

  /** Creates the record's page, or rewrites it; creates it again when it is gone. */
  private async writePage(api: ConfluenceApi, r: IncidentRecord, body: string): Promise<Page> {
    const { space, parent } = this.o.target;
    const save = (page: Page | null) => this.o.db.transaction((tx) => this.records.setPage(tx, r.id, page));
    // Titles are unique per space; the record's id keeps this one its own.
    const title = `Incident: ${clean(r.doc.title, 120)} (${r.id.slice(0, 8)})`;
    if (r.page?.id) {
      const next = { ...r.page, title, revision: r.revision };
      // Recorded first: the write can land and its answer be lost.
      await save(next);
      try {
        await api.updatePage(r.page.id, { title, body });
        return next;
      } catch (err) {
        if (notWritten(err)) await save(r.page);
        if (!(err instanceof ConfluenceError && err.status === 404)) throw err;
      }
    }
    // The parent is only a number: it must really be in the allowed space.
    const spaceId = (await api.spaceIds([space])).get(space);
    const container = await api.container(parent);
    if (!spaceId || !container || String(container.obj.spaceId) !== spaceId) throw new Error(`the parent ${parent} is not in space ${space}`);
    // An earlier attempt may have created it and lost the answer.
    const pending = r.page?.title;
    const found = pending ? (await api.pagesTitled(spaceId, pending)).find((p) => String(p.parentId) === parent) : undefined;
    if (!found) await save({ title });
    let made = found;
    try {
      made ??= await api.createPage({ spaceId, parentId: parent, title, body });
    } catch (err) {
      // Nothing was created, so there is nothing to look for or remove.
      if (notWritten(err)) await save(null);
      throw err;
    }
    const page = { title, id: String(made.id), url: api.pageUrl(made), revision: r.revision };
    await save(page);
    if (found) await api.updatePage(page.id, { title, body });
    return page;
  }

  /** Drops a draft. What was never published leaves nothing outside, a page from a failed publication included. */
  private async discard(seen: IncidentRecord): Promise<string> {
    if (seen.state === "published") return "It is published: there is no draft to discard.";
    const r = await this.o.db.transaction((tx) => this.records.claim(tx, seen));
    if (!r) return CHANGED;
    // The page holds what the knowledge base does not: dropping the draft would leave it published.
    if (ahead(r)) {
      await this.o.db.transaction((tx) => this.records.release(tx, r.id));
      return `I can't discard it. ${shows(r)} \`writeup publish ${r.revision}\` finishes it.`;
    }
    const partial = !r.publishedAt && r.page;
    try {
      if (partial) await this.unpublish(r);
    } catch (err) {
      this.o.log.warn({ err: errorText(err), recordId: r.id }, "incident record: page of a failed publication not removed");
      return err instanceof WriteRefused
        ? `${err.message} The draft stays.`
        : err instanceof Withdrawn
          ? "Cancelled. The draft stays."
          : "I couldn't remove what the failed publication wrote; the draft stays. Try `writeup discard` again.";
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
    // The page is gone: a later publish must not rewrite it, whatever happens below.
    await this.o.db.transaction((tx) => this.records.setPage(tx, r.id, { title }));
    // Its upsert may have landed with the answer lost.
    for (const doc of [kbId(r.id), oldKbId(r.id)]) await drop(onyx, doc);
  }
}

const kbId = (recordId: string) => `moose-incident-${recordId}`;
// Entries published before the rename: only ever removed.
const oldKbId = (recordId: string) => `neotags-incident-${recordId}`;

/** Removes a knowledge base entry; one that is not there is fine. */
async function drop(onyx: { delete(id: string): Promise<unknown> }, id: string): Promise<void> {
  await onyx.delete(id).catch((err: unknown) => {
    if ((err as { status?: number }).status !== 404) throw err;
  });
}

const errorText = (err: unknown) => redact(err instanceof Error ? err.message : String(err)).text;

/** A write that Confluence certainly did not take. */
const notWritten = (err: unknown) => err instanceof WriteRefused || err instanceof Withdrawn || (err instanceof ConfluenceError && err.status < 500);

/** Whether a published record's page may show a revision that was not published. */
const ahead = (r: IncidentRecord) => r.publishedRevision !== null && r.page?.revision !== undefined && r.page.revision !== r.publishedRevision;
const shows = (r: IncidentRecord) => `The page${r.page?.url ? ` (<${r.page.url}|link>)` : ""} may already show revision ${r.page!.revision}, which is not published in full.`;

/** `doc` without what was read in `channels`, and the statements that cite it. */
function without(doc: Doc, channels: ReadonlySet<string>): Doc {
  if (!channels.size) return doc;
  const evidence = doc.evidence.filter((e) => !e.channel || !channels.has(e.channel));
  const ids = new Set(evidence.map((e) => e.id));
  const sections = emptySections();
  for (const s of SECTIONS) sections[s] = doc.sections[s].filter((i) => i.cites.every((c) => ids.has(c)));
  const { causeConfirmedBy, ...rest } = doc;
  return { ...rest, evidence, sections, ...(causeConfirmedBy && sections.cause.length === doc.sections.cause.length && { causeConfirmedBy }) };
}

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
function triageEvidence(memory: TriageMemory, channel: string, evidence: Evidence[], lines: string[]): string | undefined {
  const answer = memory.answer;
  if (!answer) return undefined;
  const ledger = new Ledger(() => undefined, { evidence: memory.evidence, ...(memory.folders && { folders: memory.folders }) });
  const ids = new Map<string, string>();
  for (const cited of answer.evidence) {
    const q = ledger.get(cited.id);
    const url = q && isObserved(q) ? evidenceUrl(q, memory.alert.baseUrl, ledger) : undefined;
    if (!q || !url) continue;
    let e = evidence.find((x) => x.url === url);
    if (!e) {
      const range = q.sql?.request_body.query;
      e = { id: nextId(evidence, "E"), label: clean(cited.label, 120), url, channel, ...(range && { window: [range.start_time, range.end_time] as [number, number] }) };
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
