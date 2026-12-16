import test from "node:test";
import assert from "node:assert/strict";
import {deliverNews, handleNewsInteraction} from "../lib/discord/communityNews.mjs";

test("a lost send response is reconciled, and a lost acknowledgement only retries the receipt", async () => {
  let sends = 0, approved = false;
  const phases = ["send", "reconcile", "ack"], actions = [];
  const guild = {id: "guild", channels: {fetch: async () => ({})}};
  const context = {
    canContinue: () => true, getBrandName: () => "Pax-Kun", publicBaseUrl: "https://pax-kun.com",
    getSettings: () => ({guildId: guild.id, notifications: {updateChannelId: "news"}}),
    sage: {
      listAnnouncements: async () => ({ok: true, payload: {items: [{kind: "post", id: "id", version: 1}]}}),
      announcementAction: async (action, data) => {
        actions.push(action);
        if (action === "claim") return {ok: true, payload: {claim: "lease", nonce: "stable", channelId: "news",
          guildId: guild.id, phase: phases.shift(), messageId: phases.length ? undefined : "sent", notes: ["Easier reading."]}};
        if (action === "ack" && !approved) {approved = true; throw new Error("lost acknowledgement");}
        if (action === "failed") assert.equal(data.rejected, false);
        if (action === "record" || action === "ack") assert.equal(data.messageId, "sent");
        return {ok: true};
      }
    },
    discord: {client: {guilds: {fetch: async () => guild}},
      sendChannelMessage: async (id, body) => {
        sends++;
        assert.equal(body.enforceNonce, true);
        assert.deepEqual(body.allowedMentions.parse, []);
        throw new Error("transport");
      },
      reconcileChannelMessage: async () => ({id: "sent"})}
  };
  await deliverNews(context);
  await deliverNews(context);
  await deliverNews(context);
  assert.equal(sends, 1);
  assert.deepEqual(actions, ["claim", "failed", "claim", "record", "ack", "failed", "claim", "ack"]);
});

test("a staff button in an unverified channel cannot publish or edit", async () => {
  let calls = 0, response;
  await handleNewsInteraction({customId: "news:id:1:approve", deferReply: async () => {}, deferred: true,
    editReply: async body => {response = body;}}, {getSettings: () => ({}), sage: {announcementAction: () => calls++}});
  assert.equal(calls, 0);
  assert.match(response.content, /staff access/);
});
