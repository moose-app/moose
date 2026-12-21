// Rendering: turn one op's data into Slack blocks. Field allowlists per design §5: lists show a fixed set of
// fields; customer contact details and ids never appear; free text is masked (maskContacts) and mrkdwn-escaped
// before use, so server-chosen text can neither format the reply nor smuggle a link.
import { maskContacts } from "./mask.js";

/** Escape mrkdwn metacharacters so server/LLM-derived text renders inert (`<url|label>` links cannot form). */
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Mask then escape: the pipeline every free-text field goes through. */
const safeText = (v: unknown): string => esc(maskContacts(typeof v === "string" ? v : v === undefined || v === null ? "" : String(v)));

/** Cap free text so one long description cannot push blocks over Slack's limits. */
const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}…` : s);

const rec = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

const str = (v: unknown): string | undefined => {
  const s = typeof v === "string" ? v : typeof v === "number" ? String(v) : undefined;
  return s && s.trim() ? s : undefined;
};

/** Page data is the array field; every element that is not an object is dropped. */
const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter((x) => rec(x) !== undefined).map((x) => rec(x)!) : []);

/** Only http(s) links without link-syntax metacharacters, and only when a web base is configured. */
const rawUrl = (v: unknown): string | undefined => {
  const s = str(v);
  return s && /^https?:\/\/[^\s|<>]+$/.test(s) ? s : undefined;
};

/** A deep link into the configured web ui; the path segment is encoded so server data cannot shape the url. */
const link = (webBaseUrl: string | undefined, path: string): string | undefined => {
  if (!webBaseUrl || !/^https?:\/\//i.test(webBaseUrl)) return undefined;
  return `<${webBaseUrl.replace(/\/+$/, "")}${path}|Open>`;
};

/** One list row: bullet with a bold title and the allowed detail fields; every value escaped. */
function row(title: string, fields: (string | undefined)[], url?: string): string {
  // String-typed only: an absent field yields `false` from `cond && …`, never a row part.
  const parts = fields.filter((f): f is string => typeof f === "string" && f !== "");
  const head = `• *${esc(title)}*`;
  return url ? `${head} — ${parts.join(" · ")} ${url}` : parts.length ? `${head} — ${parts.join(" · ")}` : head;
}

/** Collect a nested name field (e.g. `team_name`, `assignee_name`, `region` -> string). */
const nameOf = (v: unknown, key: string): string | undefined => str(rec(v)?.[key]);

export interface RenderedResult {
  /** mrkdwn body for the section block. */
  text: string;
  /** Whether the op found anything to show. */
  found: boolean;
}

/** The category name in the answer's language, per the two fields OpsHub returns. */
const categoryName = (t: Record<string, unknown>, lang: "zh" | "en"): string | undefined =>
  str(lang === "zh" ? t.category_chinese_name : t.category_english_name) ?? str(lang === "zh" ? t.category_english_name : t.category_chinese_name);

/** Render `tickets.search` rows: number, title (masked), status, priority, category, team, assignee, sla, dates. */
function renderTickets(items: Record<string, unknown>[], webBaseUrl: string | undefined, lang: "zh" | "en"): string {
  return items
    .map((t) => {
      const number = str(t.number) ?? str(t.ticket_number) ?? "?";
      const sla = str(t.sla_state) ?? str(t.sla_status);
      const fields = [
        str(t.status) && `status ${esc(str(t.status)!)}`,
        str(t.priority) && esc(str(t.priority)!),
        nameOf(t, "team_name") && esc(nameOf(t, "team_name")!),
        nameOf(t, "assignee_name") && esc(nameOf(t, "assignee_name")!),
        categoryName(t, lang) && esc(categoryName(t, lang)!),
        str(t.region) && esc([str(t.region), str(t.zone)].filter(Boolean).join("/")),
        sla !== undefined ? esc(sla) : undefined,
        str(t.created_at) && esc(str(t.created_at)!),
      ].filter((f): f is string => f !== undefined && f !== "");
      return row(`${number} ${maskContacts(str(t.title) ?? "")}`, fields, link(webBaseUrl, `/tickets/${encodeURIComponent(number)}`));
    })
    .join("\n");
}

/** Render one ticket in detail: adds masked description, due date, counts, source thread link. */
function renderTicket(t: Record<string, unknown>, webBaseUrl: string | undefined, lang: "zh" | "en"): string {
  const number = str(t.number) ?? str(t.ticket_number) ?? "?";
  const lines = [renderTickets([t], webBaseUrl, lang)];
  const desc = safeText(t.description);
  if (desc) lines.push(`_${clip(desc, 600)}_`);
  const due = str(t.due_at);
  if (due) lines.push(`Due: ${esc(due)}`);
  const counts = [str(t.field_work_summary) && esc(str(t.field_work_summary)!), rec(t.source_thread) && "source thread linked"].filter(Boolean).join(" · ");
  if (counts) lines.push(counts);
  const url = rawUrl(rec(t.source_thread)?.url);
  if (url) lines.push(`<${url}|Source thread>`);
  return lines.filter(Boolean).join("\n");
}

/** Render `incidents.search` rows. */
function renderIncidents(items: Record<string, unknown>[], webBaseUrl: string | undefined): string {
  return items
    .map((i) => {
      const id = str(i.id) ?? "?";
      const title = maskContacts(str(i.title) ?? [str(i.title_code), Object.entries(rec(i.title_params) ?? {}).map(([k, v]) => `${k}=${str(v)}`).join(", ")].filter(Boolean).join(" "));
      const fields = [
        str(i.status) && esc(str(i.status)!),
        str(i.priority) && esc(str(i.priority)!),
        nameOf(i, "team_name") && esc(nameOf(i, "team_name")!),
        Array.isArray(i.assigned_to) ? `${i.assigned_to.length} assignee(s)` : undefined,
        str(i.firing_targets) !== undefined || str(i.total_targets) !== undefined
          ? `${esc(str(i.firing_targets) ?? "0")}/${esc(str(i.total_targets) ?? str(i.firing_targets) ?? "0")} targets`
          : undefined,
        str(i.region) && esc([str(i.region), str(i.zone)].filter(Boolean).join("/")),
        str(i.created_at) && esc(str(i.created_at)!),
      ].filter((f): f is string => f !== undefined && f !== "");
      return row(`INC ${id}: ${title}`, fields, link(webBaseUrl, `/incidents/${encodeURIComponent(id)}`));
    })
    .join("\n");
}

/** Render one incident in detail: adds masked description, runbook link, linked alerts. */
function renderIncident(i: Record<string, unknown>, webBaseUrl: string | undefined): string {
  const lines = [renderIncidents([i], webBaseUrl)];
  const detail = rec(i.description_params)?.detail;
  const desc = safeText([str(i.description) ?? "", detail ? ` ${str(detail)}` : ""].join("").trim());
  if (desc) lines.push(`_${clip(desc, 600)}_`);
  const runbook = rawUrl(i.runbook_url);
  if (runbook) lines.push(`<${runbook}|Runbook>`);
  const alerts = list(i.alerts).slice(0, 5);
  if (alerts.length) lines.push(alerts.map((a) => `• ${safeText(str(a.title) ?? str(a.summary) ?? str(a.alertname) ?? "alert")}`).join("\n"));
  return lines.filter(Boolean).join("\n");
}

/** Render `alerts.search` rows. Labels shown: alertname, severity, region, zone, instance, cluster, namespace, service. */
const ALERT_LABELS = ["alertname", "severity", "region", "zone", "instance", "cluster", "namespace", "service"];

function renderAlerts(items: Record<string, unknown>[]): string {
  return items
    .map((a) => {
      const labels = rec(a.labels) ?? {};
      const labelParts = ALERT_LABELS.map((k) => (str(labels[k]) ? `${k}=${esc(str(labels[k])!)}` : undefined)).filter((x): x is string => x !== undefined);
      const fields = [
        safeText(str(a.summary) ?? str(a.title) ?? "alert"),
        str(a.severity) && esc(str(a.severity)!),
        str(a.status) && esc(str(a.status)!),
        str(a.source) && esc(str(a.source)!),
        str(a.fired_at) && esc(str(a.fired_at)!),
        ...labelParts.slice(0, 4),
      ].filter((f): f is string => f !== undefined && f !== "");
      return row("Alert", fields, str(a.incident_id) ? `inc ${esc(str(a.incident_id)!)}` : undefined);
    })
    .join("\n");
}

/** Render one alert in detail: adds masked description, runbook, incident pointer. */
function renderAlert(a: Record<string, unknown>): string {
  const lines = [renderAlerts([a])];
  const desc = safeText(a.description);
  if (desc) lines.push(`_${clip(desc, 600)}_`);
  const runbook = rawUrl(a.runbook_url);
  if (runbook) lines.push(`<${runbook}|Runbook>`);
  const inc = str(a.incident_id);
  const incTitle = str(a.incident_title);
  if (inc) lines.push(`Incident: ${esc(inc)}${incTitle ? ` (${safeText(incTitle)})` : ""}`);
  return lines.filter(Boolean).join("\n");
}

/** Render device rows: name, status, serial, model, manufacturer, role, location, oob/oam ips. */
function renderDevices(items: Record<string, unknown>[]): string {
  return items
    .map((d) => {
      const fields = [
        str(d.name) && esc(str(d.name)!),
        str(d.status) && esc(str(d.status)!),
        `SN ${esc(str(d.serial) ?? str(d.sn) ?? "?")}`,
        str(d.model) && esc(str(d.model)!),
        str(d.manufacturer) && esc(str(d.manufacturer)!),
        str(d.role) && esc(str(d.role)!),
        [str(d.region), str(d.zone), str(d.location), str(d.rack), str(d.u_position)].filter((x): x is string => x !== undefined).map((x) => esc(x)).join("/"),
        str(d.oob_ip) && `oob ${esc(str(d.oob_ip)!)}`,
        str(d.oam_ip) && `oam ${esc(str(d.oam_ip)!)}`,
      ].filter((f): f is string => f !== undefined && f !== "");
      return row("Device", fields);
    })
    .join("\n");
}

/** Render one device in detail: interfaces/hardware as counts only. */
function renderDevice(d: Record<string, unknown>): string {
  const lines = [renderDevices([d])];
  const counts = [
    Array.isArray(d.interfaces) ? `${d.interfaces.length} interface(s)` : str(d.interface_count),
    Array.isArray(d.hardwares) ? `${d.hardwares.length} hardware item(s)` : str(d.hardware_count),
  ].filter((x): x is string => x !== undefined);
  if (counts.length) lines.push(counts.join(" · "));
  return lines.filter(Boolean).join("\n");
}

/** Render resource rows: never customer_uid or owner_type. */
function renderResources(items: Record<string, unknown>[]): string {
  return items
    .map((r) => {
      const fields = [
        str(r.name) && esc(str(r.name)!),
        str(r.hostname) && esc(str(r.hostname)!),
        str(r.model) && esc(str(r.model)!),
        `SN ${esc(str(r.sn) ?? "?")}`,
        [str(r.region), str(r.zone)].filter((x): x is string => x !== undefined).map((x) => esc(x)).join("/"),
        str(r.status) && esc(str(r.status)!),
        str(r.location_name) && esc(str(r.location_name)!),
        str(r.u_position) && `U${esc(str(r.u_position)!)}`,
      ].filter((f): f is string => f !== undefined && f !== "");
      return row("Resource", fields);
    })
    .join("\n");
}

/** Render rack rows: name, zone/room, role, device count. */
function renderRacks(items: Record<string, unknown>[]): string {
  return items
    .map((r) => {
      const fields = [
        str(r.name) && esc(str(r.name)!),
        [str(r.region), str(r.zone_name) ?? str(r.zone)].filter((x): x is string => x !== undefined).map((x) => esc(x)).join("/"),
        str(r.location_name) && esc(str(r.location_name)!),
        str(rec(r.role)?.name) && esc(str(rec(r.role)?.name)!),
        str(r.device_count) !== undefined ? `${esc(str(r.device_count)!)} devices` : undefined,
      ].filter((f): f is string => f !== undefined && f !== "");
      return row("Rack", fields);
    })
    .join("\n");
}

/** Render one rack with its devices (name, model, sn, U). */
function renderRack(r: Record<string, unknown>): string {
  const lines = [renderRacks([r])];
  const type = rec(r.type);
  if (str(type?.model)) lines.push(`${esc(str(type?.model)!)} · ${esc(str(type?.u_height) ?? "?")}U`);
  const devices = list(r.devices).slice(0, 20);
  if (devices.length) {
    lines.push(
      devices
        .map((d) => `• ${[str(d.name), str(d.model), `SN ${str(d.sn) ?? "?"}`, str(d.u_position) !== undefined ? `U${d.u_position}` : undefined].filter((x): x is string => x !== undefined).map((x) => esc(x)).join(" · ")}`)
        .join("\n"),
    );
  }
  return lines.filter(Boolean).join("\n");
}

/** Stats/summary replies: show the numbers with no raw object dump; keys come from code-confirmed shapes. */
function renderStats(v: Record<string, unknown>): string {
  return Object.entries(v)
    .filter(([, val]) => typeof val === "number" || typeof val === "string")
    .map(([k, val]) => `• ${esc(k)}: ${esc(String(val))}`)
    .join("\n");
}

/**
 * Render one op's data. `webBaseUrl` builds deep links and `lang` picks the localised category name. Returns
 * `found: false` for empty lists so the caller can say so in the user's language instead of an empty block.
 */
export function renderResult(op: string, data: unknown, webBaseUrl: string | undefined, lang: "zh" | "en"): RenderedResult {
  switch (op) {
    case "tickets.search": {
      const items = list(data);
      return { text: renderTickets(items, webBaseUrl, lang), found: items.length > 0 };
    }
    case "tickets.get": {
      const t = rec(data);
      return t ? { text: renderTicket(t, webBaseUrl, lang), found: true } : { text: "", found: false };
    }
    case "tickets.stats":
    case "incidents.summary":
    case "alerts.stats": {
      const s = rec(data);
      return s ? { text: renderStats(s), found: Object.keys(s).length > 0 } : { text: "", found: false };
    }
    case "incidents.search": {
      const items = list(data);
      return { text: renderIncidents(items, webBaseUrl), found: items.length > 0 };
    }
    case "incidents.get": {
      const i = rec(data);
      return i ? { text: renderIncident(i, webBaseUrl), found: true } : { text: "", found: false };
    }
    case "alerts.search": {
      const items = list(data);
      return { text: renderAlerts(items), found: items.length > 0 };
    }
    case "alerts.get": {
      const a = rec(data);
      return a ? { text: renderAlert(a), found: true } : { text: "", found: false };
    }
    case "devices.bySn": {
      const d = rec(data); // /devices?sn= answers one bare DeviceDetail
      return d ? { text: renderDevice(d), found: true } : { text: "", found: false };
    }
    case "devices.get": {
      const d = rec(data);
      return d ? { text: renderDevice(d), found: true } : { text: "", found: false };
    }
    case "resources.search": {
      const items = list(data);
      return { text: renderResources(items), found: items.length > 0 };
    }
    case "racks.search": {
      const items = list(data);
      return { text: renderRacks(items), found: items.length > 0 };
    }
    case "racks.get": {
      const r = rec(data);
      return r ? { text: renderRack(r), found: true } : { text: "", found: false };
    }
    default:
      return { text: "", found: false };
  }
}

/**
 * The ephemeral footer: what the user must know about where the data comes from and who sees the reply.
 * `label` (opshub.label) names the environment the data is from, keeping that name out of this public repo.
 */
export function contextLine(label?: string): string {
  return `${label ?? "OpsHub"} data is read-only · only you can see this`;
}

/** Escape for callers outside this module (e.g. the plan's missing-param list, also LLM-derived). */
export const escapeMrkdwn = esc;
