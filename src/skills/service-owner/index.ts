import type { Ownership, Service } from "../../catalog/schema.js";
import { answerLang, type AnswerLang } from "../../lang.js";
import type { Task } from "../../task.js";
import type { CodeSkill, SkillContext } from "../types.js";
import { ownerSubject } from "./questions.js";

const NAME = "service-owner";
/** Services answered for in one message, and repositories or clusters listed for each. */
const MAX_SERVICES = 5;
const MAX_ITEMS = 10;
/** Slack advises at most 4000 characters a message. */
const MAX_REPLY = 3500;

const TEXT = {
  en: {
    team: "Team", oncall: "On-call", channels: "Channels", repos: "Repositories", runtime: "Runs in", owners: "Owners",
    unknown: (name: string) => `\`${name}\` is not in the service catalog. Until it is, the default owner answers for it:`,
    matched: (names: string) => `I matched ${names} in your question; any other name in it is not in the service catalog. To check one, ask \`who owns <name>\`.`,
    shortened: "(shortened: ask about one service by name)",
    which: "I don't see a service from the catalog in your question. Ask with its name, e.g. `who owns payment-api`. For anything the catalog doesn't cover, the default owner is:",
    more: (n: number) => `and ${n} more`,
  },
  zh: {
    team: "团队", oncall: "On-call", channels: "频道", repos: "仓库", runtime: "运行位置", owners: "负责人",
    unknown: (name: string) => `服务目录里没有 \`${name}\`。登记之前由默认负责人处理：`,
    matched: (names: string) => `我从问题中匹配到 ${names}；其中的其他名称不在服务目录里。要查某一个，请问 \`<服务名> 归谁\`。`,
    shortened: "（内容已缩短：请按服务名单独查询）",
    which: "你的问题里没有服务目录中的服务。请带上服务名再问，例如 `payment-api 归谁`。目录没有覆盖的，由默认负责人处理：",
    more: (n: number) => `还有 ${n} 项`,
  },
} satisfies Record<AnswerLang, unknown>;

// The catalog is written by people: escaped, so that no field can produce a <!channel> or <@user> ping.
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const linkText = (s: string) => esc(s).replace(/\|/g, "¦");

function list(items: string[], lang: AnswerLang): string {
  const more = items.length - MAX_ITEMS;
  return items.slice(0, MAX_ITEMS).join(", ") + (more > 0 ? ` (${TEXT[lang].more(more)})` : "");
}

/** Whole lines only, so no link or code span is cut open. */
function capped(text: string, lang: AnswerLang): string {
  if (text.length <= MAX_REPLY) return text;
  const note = TEXT[lang].shortened;
  let out = "";
  for (const line of text.split("\n")) if (out.length + line.length + 1 + note.length <= MAX_REPLY) out += `${line}\n`;
  return out + note;
}

/** People and groups by name, never as a mention: a question about a service must not page its on-call. */
function ownerLines(o: Ownership, lang: AnswerLang): string[] {
  const t = TEXT[lang];
  return [
    `• ${t.team}: ${esc(o.team)}`,
    `• ${t.oncall}: ${o.oncall.url ? `<${o.oncall.url.replace(/&/g, "&amp;")}|${linkText(o.oncall.name)}>` : esc(o.oncall.name)}`,
    `• ${t.channels}: ${list(o.channels.map((c) => `<#${c}>`), lang)}`,
    ...(o.owners.length ? [`• ${t.owners}: ${list(o.owners.map((w) => esc(w.name)), lang)}`] : []),
  ];
}

function serviceLines(s: Service, lang: AnswerLang): string[] {
  const t = TEXT[lang];
  const repos = s.repos.map((r) => `\`${esc(r.project)}\`${r.paths.includes("**") ? "" : ` (${r.paths.map((p) => `\`${esc(p)}\``).join(", ")})`}`);
  const runtime = s.runtime.map((r) => `\`${esc(r.cluster)}\` / ${r.namespaces.map((n) => `\`${esc(n)}\``).join(", ")}`);
  return [
    `*${s.name}*`,
    ...ownerLines(s, lang),
    ...(repos.length ? [`• ${t.repos}: ${list(repos, lang)}`] : []),
    ...(runtime.length ? [`• ${t.runtime}: ${list(runtime, lang)}`] : []),
  ];
}

/** "who owns payment-api": answered from the service catalog by code alone, so an owner is never made up. */
export function createServiceOwner(): CodeSkill {
  return {
    name: NAME,
    description:
      "Say who owns a named service: its team, on-call, Slack channels, repositories and where it runs, from the service catalog (e.g. 'who owns payment-api?', 'who is on call for billing?', 'which repo is payment-api in?'). Only for ownership and contact questions about a service, not for how it works or its health.",

    async run(task: Task, ctx: SkillContext) {
      const { catalog } = ctx;
      if (!catalog) return ctx.notifier.reply(task.reply, "The service catalog is not configured for me yet.");
      const lang = answerLang(task.text);
      const subject = ownerSubject(task.text);
      // Not one of the fixed questions: the catalog's service names that the text has as whole words.
      const names = subject
        ? [subject]
        : [...new Set((task.text.toLowerCase().match(/[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?/g) ?? []).filter((w) => catalog.has(w)))].slice(0, MAX_SERVICES);
      if (!names.length) return ctx.notifier.reply(task.reply, [TEXT[lang].which, ...ownerLines(catalog.unnamed(), lang)].join("\n"));
      const parts = names.map((name) => {
        const r = catalog.byService(name);
        return (r.matched ? serviceLines(r.service, lang) : [TEXT[lang].unknown(name), ...ownerLines(r.owner, lang)]).join("\n");
      });
      // Words picked out of free text: say which, since a name the catalog lacks is dropped silently otherwise.
      if (!subject) {
        catalog.unnamed();
        parts.unshift(TEXT[lang].matched(names.map((n) => `\`${n}\``).join(", ")));
      }
      await ctx.notifier.reply(task.reply, capped(parts.join("\n\n"), lang));
    },
  };
}
