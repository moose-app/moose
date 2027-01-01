// Preloaded into a spawned bot (test/write-controls-server.test.ts): no call reaches Slack, each is printed.
import { WebClient } from "@slack/web-api";

let posts = 0;
WebClient.prototype.apiCall = async function (method, args) {
  console.log(`SLACK ${JSON.stringify({ method, args })}`);
  if (method === "conversations.replies") return { ok: true, messages: [{ ts: "1.0", user: "UAAA", text: "please onboard the cluster" }] };
  if (method === "conversations.info") return { ok: true, channel: { id: "C1", name: "ops", is_channel: true } };
  if (method === "chat.postMessage") return { ok: true, channel: args.channel, ts: `9.${++posts}` };
  return { ok: true, team_id: "T", user_id: "UBOT", bot_id: "BBOT", permalink: "https://slack.test/p/1", user: { name: "ann" } };
};
