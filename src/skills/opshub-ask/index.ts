// opshub-ask (docs/design/016): answer a Slack user's read-only question about OpsHub — tickets, incidents,
// alerts, devices, racks — by calling the admin gateway AS THE ASKING USER (their email -> signed ticket ->
// their gateway session). Everything is delivered as an ephemeral reply: the data is only ever visible to the
// asker, and the asker's own OpsHub permissions decide what they see.
//
// Flow: (1) fail closed without gateway deps or ephemeral delivery; (2) identify the asker by their Slack
// profile email, never by what the message claims; (3) one lookup-plan LLM call over the redacted question;
// (4) ask for missing params; (5) get the user's token once; (6) one main GET; (7) render with field
// allowlists, contact masking and mrkdwn escaping, capped to Slack's block limit.
import { answerLang } from "../../lang.js";
import { redact } from "../../integrations/redact.js";
import { GatewayError } from "../../integrations/admin-gateway.js";
import { DENIAL_KINDS, GatewayDenied, GatewayUnavailable, OpsHubError, OpsHubReadError } from "../../integrations/opshub.js";
import type { SlackIdentity } from "../../integrations/slack.js";
import type { Config } from "../../config/index.js";
import type { RouteContext } from "../../router/routes.js";
import type { CodeSkill, SkillContext } from "../types.js";
import { contextLine, escapeMrkdwn, renderResult } from "./render.js";
import { planLookup, threadIds } from "./plan.js";
import type { Task } from "../../task.js";

const NAME = "opshub-ask";

/** Slack caps one block's text at 3000 chars; render a whole-line cut below that so the post never fails. */
const MAX_BLOCK_CHARS = 3000;

/** Words per failure, per design §2. Only these typed causes produce user-visible detail. */
function deniedText(kind: GatewayDenied["kind"], lang: "zh" | "en"): string {
  if (kind === "auth") {
    return lang === "zh" ? "你的账号还没有开通管理网关权限。" : "Your account is not enabled for the admin gateway.";
  }
  if (kind === "read") {
    return lang === "zh" ? "你的 OpsHub 角色没有这个查询的读取权限。" : "Your OpsHub role doesn't have the read access this lookup needs.";
  }
  if (kind === "route") {
    return lang === "zh" ? "这个查询暂时不可用（网关尚未注册该路由）。" : "That lookup is not available yet (the gateway route is not registered).";
  }
  return lang === "zh" ? "网关凭据校验失败（已记录，请管理员检查网关密钥或时钟偏差）。" : "The gateway rejected our credentials (logged; the operator should check the gateway key or clock skew).";
}

function unavailableText(lang: "zh" | "en"): string {
  return lang === "zh" ? "OpsHub 暂时没有响应，请稍后再试。" : "OpsHub didn't answer in time. Try again in a moment.";
}

/** A mid-line cut must not split a mrkdwn escape (`&…;`) or a link (`<url|label>`): back off to the boundary before it. */
function safeCut(line: string, max: number): string {
  const text = line.slice(0, max);
  const entity = text.lastIndexOf("&");
  if (entity !== -1 && !text.slice(entity).includes(";")) return text.slice(0, entity);
  const link = text.lastIndexOf("<");
  if (link !== -1 && !text.slice(link).includes(">")) return text.slice(0, link);
  return text;
}

/** Keep whole lines up to the block limit and note what was cut, so the ephemeral post cannot fail on length. */
function clipLines(text: string, max: number): string {
  if (text.length <= max) return text;
  const lines = text.split("\n");
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length + 1 > max - 30) break; // headroom for the cut note
    kept.push(line);
    used += line.length + 1;
  }
  // A partially shown line is not "more": count only what is unread, and stay plain when one line fills the block.
  const cut = lines.length - kept.length - (kept.length ? 0 : 1);
  const shown = kept.length ? kept.join("\n") : safeCut(lines[0] ?? "", max - 30);
  return `${shown}\n…${cut > 0 ? ` (+${cut} more)` : ""}`;
}

export function createOpshubAsk(cfg: Pick<Config, "opshub">): CodeSkill {
  const { allowedUsers, allowedChannels } = cfg.opshub;

  return {
    name: NAME,
    description:
      "Answer a read-only question about OpsHub as the asking user: tickets, incidents, alerts, devices, racks and their lookups. Data comes back as an ephemeral reply only the asker sees, fetched with the asker's own OpsHub permissions. Not for creating or changing anything.",

    /** The asker must be allowed (config.opshub.allowedUsers) and in an allowed context (DM or allowedChannels). */
    available(c: RouteContext): boolean {
      const userOk = allowedUsers.length === 0 || allowedUsers.includes(c.user);
      const channelOk = c.dm || allowedChannels.length === 0 || allowedChannels.includes(c.channel);
      return userOk && channelOk;
    },

    async run(task: Task, ctx: SkillContext) {
      const ephemeral = (text: string, blocks?: unknown[]): Promise<void> =>
        ctx.notifier.ephemeral!(task.reply, task.actor.id, text, blocks);

      const deps = ctx.opshub;
      // Fail closed: no gateway wiring or no ephemeral delivery means no data, and no public post either.
      if (!deps || !ctx.notifier.ephemeral) {
        ctx.log.warn({ taskId: task.id }, "opshub-ask not wired (no deps or no ephemeral delivery)");
        return;
      }

      const lang = answerLang(task.text);

      // (2) The asker is their Slack profile, never the message text: a guest/bot/deleted account or a
      // profile without a domain-approved email cannot be identified, so they get nothing.
      let identity: SlackIdentity;
      try {
        identity = await ctx.slack.userIdentity(task.actor.id);
      } catch (err) {
        ctx.log.warn({ taskId: task.id, err: (err as Error).message }, "slack identity lookup failed");
        return ephemeral(lang === "zh" ? "无法读取你的 Slack 资料（邮箱），暂时无法代你查询。" : "I couldn't read your Slack profile (email), so I can't look things up as you.");
      }
      const email = identity.email?.toLowerCase();
      if (identity.bot || identity.deleted || identity.guest || identity.stranger || !email) {
        return ephemeral(
          lang === "zh"
            ? "无法确认你的身份：机器人、访客或没有邮箱的账号不能使用 OpsHub 查询。"
            : "I can't identify you: bots, guests and accounts without an email can't use OpsHub lookups.",
        );
      }
      // The domain list is compared after the `@`, so `example.test` admits a@example.test but not a@notexample.test.
      if (deps.emailDomains.length > 0 && !deps.emailDomains.some((d) => email.endsWith(d.toLowerCase().startsWith("@") ? d.toLowerCase() : `@${d.toLowerCase()}`))) {
        return ephemeral(
          lang === "zh"
            ? "你的账号邮箱不在允许使用的邮箱域内，无法代你查询。"
            : "Your account's email is not in an allowed email domain, so I can't look things up as you.",
        );
      }

      // (3) Plan: one JSON call over the redacted question plus OpsHub ids found in the thread.
      const question = redact(task.text).text.trim();
      let ids: string[] = [];
      if (task.thread?.ts || task.triggerTs) {
        try {
          const messages = await ctx.slack.thread(task.reply.channel, task.thread?.ts ?? task.triggerTs ?? "");
          ids = threadIds(messages);
        } catch {
          // Thread history is a nice-to-have; the question alone still plans.
        }
      }
      let plan;
      try {
        plan = await planLookup(ctx.llm, ids.length ? `${question}\n\nOpsHub ids from this thread: ${ids.join(", ")}` : question);
      } catch (err) {
        ctx.log.warn({ taskId: task.id, err: (err as Error).message }, "opshub-ask plan failed");
        return ephemeral(lang === "zh" ? "我没法把这个问题变成一次 OpsHub 查询，请换个说法。" : "I couldn't turn that into an OpsHub lookup. Try rephrasing.");
      }
      if (plan.op === "none") {
        return ephemeral(
          lang === "zh"
            ? "我可以帮你查 OpsHub 的工单、事件、告警和设备信息。比如：“WO-123456 的工单状态？”、“上周有哪些 P0 事件？”、“SN XX1234 是什么设备？”"
            : "I can look up OpsHub tickets, incidents, alerts and devices. E.g. 'what's the status of WO-123456?', 'which P0 incidents fired last week?', 'what device is SN XX1234?'",
        );
      }

      // (4) A required param the question didn't name: ask for it instead of querying with a guess.
      // The names are model-chosen, so they are escaped like any other untrusted text.
      if (plan.missing.length > 0) {
        const missing = plan.missing.map(escapeMrkdwn).join(lang === "zh" ? "、" : ", ");
        return ephemeral(
          lang === "zh" ? `还差这些信息才能查询：${missing}。请补充后重问。` : `I need a bit more before I can look that up: ${missing}. Add it and ask again.`,
        );
      }

      // (5)-(7) The user's own gateway token, one main read, then render.
      let token: string;
      try {
        token = await deps.gatewayToken(email);
      } catch (err) {
        if (err instanceof GatewayError) {
          const kind = typeof err.code === "number" ? DENIAL_KINDS[err.code] : undefined;
          if (kind === "signature") ctx.log.error({ taskId: task.id, step: err.step, code: err.code }, "gateway rejected our credentials");
          else ctx.log.warn({ taskId: task.id, step: err.step, code: err.code }, "gateway login failed");
          return ephemeral(kind ? deniedText(kind, lang) : unavailableText(lang));
        }
        ctx.log.warn({ taskId: task.id, err: (err as Error).message }, "gateway login failed");
        return ephemeral(unavailableText(lang));
      }
      try {
        const data = await deps.reader.read(plan.op, plan.params, token);
        const rendered = renderResult(plan.op, data, deps.webBaseUrl, lang);
        if (!rendered.found) {
          return ephemeral(lang === "zh" ? "没有查到符合条件的数据。" : "Nothing matched in OpsHub.");
        }
        const text = clipLines(rendered.text, MAX_BLOCK_CHARS);
        await ephemeral(text, [
          { type: "section", text: { type: "mrkdwn", text } },
          { type: "context", elements: [{ type: "mrkdwn", text: contextLine(deps.label) }] },
        ]);
        ctx.log.info({ taskId: task.id, op: plan.op }, "opshub lookup answered");
      } catch (err) {
        if (err instanceof GatewayDenied) {
          if (err.kind === "signature") {
            ctx.log.error({ taskId: task.id, op: plan.op, code: err.code }, "gateway rejected our credentials");
          } else if (err.kind === "route") {
            ctx.log.warn({ taskId: task.id, op: plan.op, code: err.code }, "gateway route not registered");
          }
          return ephemeral(deniedText(err.kind, lang));
        }
        if (err instanceof GatewayUnavailable) {
          ctx.log.warn({ taskId: task.id, op: plan.op, err: err.message }, "gateway unavailable");
          return ephemeral(unavailableText(lang));
        }
        if (err instanceof OpsHubError) {
          ctx.log.warn({ taskId: task.id, op: plan.op, status: err.status, code: err.code }, "opshub read failed");
          return ephemeral(
            lang === "zh"
              ? `OpsHub 查询失败（HTTP ${err.status}${err.code !== undefined ? `，code ${err.code}` : ""}）。`
              : `The OpsHub lookup failed (HTTP ${err.status}${err.code !== undefined ? `, code ${err.code}` : ""}).`,
          );
        }
        if (err instanceof OpsHubReadError) {
          // Params failed validation after the plan: treat as a rephrase, not an error page.
          ctx.log.warn({ taskId: task.id, op: plan.op, err: err.message }, "opshub plan params rejected");
          return ephemeral(lang === "zh" ? "这个查询的参数不对，请换个说法重试。" : "Those lookup parameters didn't fit. Try rephrasing.");
        }
        throw err;
      }
    },
  };
}
