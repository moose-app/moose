// Preloaded into a spawned bot (test/write-controls-server.test.ts): no call reaches Slack, each is printed.
import { WebClient } from "@slack/web-api";

let posts = 0;
let since;
WebClient.prototype.apiCall = async function (method, args) {
  console.log(`SLACK ${JSON.stringify({ method, args })}`);
  if (method === "conversations.replies") return { ok: true, messages: [{ ts: "1.0", user: "UAAA", text: "please onboard the cluster" }] };
  // CLATE: known 6 s after it was first asked; CHUNG: never.
  if (method === "conversations.info" && args.channel === "CHUNG") return new Promise(() => {});
  if (method === "conversations.info" && args.channel === "CLATE") await new Promise((r) => setTimeout(r, (since ??= Date.now()) + 6_000 - Date.now()));
  if (method === "conversations.info") return { ok: true, channel: { id: "C1", name: "ops", is_channel: true } };
  if (method === "chat.postMessage") return { ok: true, channel: args.channel, ts: `9.${++posts}` };
  return { ok: true, team_id: "T", user_id: "UBOT", bot_id: "BBOT", permalink: "https://slack.test/p/1", user: { name: "ann" } };
};
