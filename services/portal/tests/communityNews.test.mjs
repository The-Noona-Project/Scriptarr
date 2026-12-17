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

function staffFixture() {
  const settings = {guildId: "guild", superuserId: "owner", notifications: {announcementStaffChannelId: "staff"},
    appa: {adminMentionChannelIds: ["staff"]}};
  const guild = {id: "guild", channels: {fetch: async () => ({id: "staff", permissionsFor: () => ({has: () => false})})},
    roles: {fetch: async () => new Map()}, members: {fetch: async () => ({id: "owner", roles: {cache: new Map()}})}};
  const notes = Array.from({length: 6}, (_, index) => "Reading update " + index + ".");
  const claim = {guildId: "guild", channelId: "staff", messageId: "12345", phase: "edit", editable: true,
    notes, combined: [notes.slice(0, 2).join(" "), notes.slice(2, 4).join(" "), notes.slice(4).join(" ")], reason: "Staff review"};
  const actions = [];
  let payload;
  const context = {getSettings: () => settings, canContinue: () => true,
    discord: {client: {guilds: {fetch: async () => guild}}, fetchChannelMessage: async () => ({
      edit: async body => {payload = body;return {id: claim.messageId};}})},
    sage: {listAnnouncements: async () => ({ok: true, payload: {items: [{kind: "staff", id: "item", version: 2}]}}),
      announcementAction: async (action, input) => {actions.push([action, input]);return {ok: true, payload: claim};}}};
  const interact = async (customId, extra = {}) => {
    let result;
    const answer = async body => {result = body;};
    const interaction = {user: {id: "owner"}, guild, channelId: "staff", message: {id: "12345"}, customId,
      deferReply: async () => {}, deferUpdate: async () => {}, editReply: answer, reply: answer, showModal: answer,
      isButton: () => true, ...extra};
    await handleNewsInteraction(interaction, context);
    return result;
  };
  return {claim, context, interact, actions, payload: () => payload};
}

test("a refreshed staff card shows all six highlights and both approval options", async () => {
  const t = staffFixture();
  await deliverNews(t.context);
  const card = t.payload();
  for (const note of t.claim.notes) assert.ok(card.embeds[0].description.includes(note));
  assert.deepEqual(card.components[1].components.map(b => b.label), ["Approve 1 post", "Approve 2 posts", "Maintenance only"]);
  assert.deepEqual(card.allowedMentions.parse, []);
  const first = await t.interact(card.components[0].components[0].custom_id);
  const ephemeral = {message: {id: "ephemeral"}};
  const second = await t.interact(first.components[0].components.find(b => b.label === "Next").custom_id, ephemeral);
  assert.ok(second.content.includes(t.claim.notes[5]));
  const modal = await t.interact(second.components[0].components.find(b => b.label === "Edit this group").custom_id, ephemeral);
  assert.equal(modal.components[0].components[0].value, t.claim.notes.slice(3).join("\n"));
  await t.interact(modal.custom_id, {...ephemeral, isButton: () => false, fields: {getTextInputValue: () => "Corrected wording"}});
  const [, edit] = t.actions.at(-1);
  assert.equal(edit.page, 1);
  assert.equal(edit.messageId, "12345");
  assert.deepEqual(edit.notes, ["Corrected wording"]);
});

test("review errors distinguish stale versions, validation and unconfirmed responses without leaking details", async () => {
  const t = staffFixture();
  for (const [error, expected] of [["This review has changed.", /draft changed/],
    ["Use one to three highlights.", /one to three/], ["internal secret", /confirm/]]) {
    t.context.sage.announcementAction = async () => ({ok: false, payload: {error}});
    const result = await t.interact("news:item:2:approve");
    assert.match(result.content, expected);
    assert.doesNotMatch(result.content, /secret/);
  }
});
