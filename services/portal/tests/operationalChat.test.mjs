import test from "node:test";
import assert from "node:assert/strict";
import {createOperationalChatHandler} from "../lib/discord/operationalChat.mjs";
import {createNoonaMentionHandler} from "../lib/discord/noonaMentionChat.mjs";
import {createAppaMentionHandler} from "../lib/discord/appaMentionChat.mjs";

const fixture = ({dm = false, publicChannel = false, role = "helper", fetchFails = false, directGrant = false, privateThread = false} = {}) => {
  const settings = {guildId: "guild", superuserId: "owner", noonaChat: {enabled: true, allowedChannelIds: ["public"]},
    appa: {enabled: true, adminMentionChannelIds: ["staff"], adminRoleIds: ["admin"], moderation: {staffRoleIds: ["mod", "helper"]}}};
  const calls = [], replies = [], members = [], permissions = {has: () => publicChannel};
  let currentRole = role;
  const channel = {id: "staff", isThread: () => false, permissionsFor: r => r.id === "helper" ? {has: () => true} : permissions,
    permissionOverwrites: {cache: new Map(directGrant ? [["user", {id: "outsider", type: 1, allow: {has: () => true}}]] : [])}};
  const guild = {id: "guild", roles: {fetch: async () => new Map([["guild", {id: "guild"}], ["helper", {id: "helper"}]])},
    channels: {fetch: async () => channel}, members: {fetch: async input => {
      members.push(input); if (fetchFails) throw Error("offline");
      return {id: input.user, user: {bot: false}, roles: {cache: new Set(input.user === "outsider" ? [] : [currentRole])}};
    }}};
  const thread = {...channel, id: "thread", parentId: "staff", type: 12, isThread: () => true,
    members: {fetch: async () => new Map([["outsider", {id: "outsider"}]])}};
  if (privateThread) guild.channels.fetch = async id => id === "thread" ? thread : channel;
  const message = {id: "m", guildId: dm ? null : "guild", guild, channelId: dm ? "dm" : privateThread ? "thread" : "staff", channel: privateThread ? thread : channel,
    author: {id: "user", username: "Helper"}, content: "what is currently downloading?", inGuild: () => !dm,
    client: {guilds: {fetch: async id => {assert.equal(id, "guild"); return guild;}}}, reply: async p => {replies.push(p); return p;}};
  const sage = {noonaChat: async p => {calls.push(p); return {ok: true, payload: {operational: true, reply: "Verified report: Example converting."}};},
    appaChat: async p => {calls.push(p); return {ok: true, payload: {operational: true, reply: "Verified report: Example converting."}};}};
  return {settings, message, sage, calls, replies, members, revoke: () => {currentRole = "reader";}};
};

for (const persona of ["Noona", "Appa"]) test(`${persona} verifies Helper membership, privacy and access again before delivery`, async () => {
  const f = fixture(), handler = createOperationalChatHandler({getSettings: () => f.settings, sage: f.sage, persona});
  assert.equal(await handler(f.message), true); assert.equal(f.calls.length, 1); assert.equal(f.members.length, 2);
  assert.equal(f.members.every(x => x.force === true), true);
  assert.equal(f.calls[0].operationalAccess.staffChannelVerified, true); assert.match(f.replies[0].content, /Verified report/);
});

test("public channels receive direction only, with no operational query", async () => {
  const f = fixture({publicChannel: true}), handler = createOperationalChatHandler({getSettings: () => f.settings, sage: f.sage});
  await handler(f.message); assert.equal(f.calls.length, 0); assert.match(f.replies[0].content, /approved staff channel/);
});

for (const options of [{role: "reader"}, {fetchFails: true}, {directGrant: true}, {privateThread: true}]) test(`unsafe delivery fails closed: ${JSON.stringify(options)}`, async () => {
  const f = fixture(options), handler = createOperationalChatHandler({getSettings: () => f.settings, sage: f.sage});
  await handler(f.message); assert.equal(f.calls.length, 0); assert.doesNotMatch(f.replies[0].content, /Verified report/);
});

test("DM membership is resolved from the configured guild, not old roles", async () => {
  const f = fixture({dm: true}), handler = createOperationalChatHandler({getSettings: () => f.settings, sage: f.sage});
  await handler(f.message); assert.equal(f.calls[0].operationalAccess.isDirectMessage, true);
  f.revoke(); await handler(f.message); assert.equal(f.calls.length, 1); assert.doesNotMatch(f.replies[1].content, /Verified report/);
});

test("a role revoked during collection prevents delivery", async () => {
  const f = fixture(); f.sage.noonaChat = async () => {f.revoke(); return {ok: true, payload: {operational: true, reply: "Sensitive"}};};
  await createOperationalChatHandler({getSettings: () => f.settings, sage: f.sage})(f.message);
  assert.doesNotMatch(f.replies[0].content, /Sensitive/);
});

test("follow-ups work only in the same verified conversation and never consume downloadall commands", async () => {
  const f = fixture(), handler = createOperationalChatHandler({getSettings: () => f.settings, sage: f.sage});
  assert.equal(await handler(f.message, "and now?"), false);
  await handler(f.message);
  assert.equal(await handler(f.message, "and now?"), true);
  assert.equal(await handler({...f.message, channelId: "other"}, "and now?"), false);
  assert.equal(await handler(f.message, "downloadall continue runid:run"), false);
});

test("Noona operational mentions bypass the AI queue and public review hooks", async () => {
  const f = fixture(); f.message.content = "<@noona> are you able to tell me what is currently downloading?";
  const handler = createNoonaMentionHandler({getSettings: () => f.settings, getBotUserId: () => "noona", sage: f.sage,
    aiQueue: {run: () => {throw Error("Must not queue AI");}}, onReviewCandidate: () => {throw Error("Must not review private reports");}});
  assert.equal(await handler(f.message), true); assert.equal(f.calls.length, 1);
});

test("Appa operational mentions admit Helpers without broadening the admin action gate", async () => {
  const f = fixture(); f.message.content = "<@appa> what is downloading?";
  const handler = createAppaMentionHandler({getSettings: () => f.settings, getBotUserId: () => "appa", sage: f.sage,
    roleManager: {checkAccess: () => {throw Error("Operational reads must use their own capability");}}});
  assert.equal(await handler(f.message), true); assert.equal(f.calls.length, 1);
});

test("Appa still yields co-mentions to Noona", async () => {
  const f = fixture(); f.message.content = "<@noona> <@appa> what is downloading?";
  const handler = createAppaMentionHandler({getSettings: () => f.settings, getBotUserId: () => "appa", getPeerBotUserIds: () => ["noona"], sage: f.sage});
  assert.equal(await handler(f.message), false); assert.equal(f.calls.length, 0);
});

test("DM adapters reject guild events, so a Noona mention cannot also trigger both DM callbacks", async () => {
  const f = fixture();
  for (const persona of ["Noona", "Appa"]) {
    const dm = createOperationalChatHandler({getSettings: () => f.settings, sage: f.sage, persona, directMessagesOnly: true});
    assert.equal(await dm(f.message), false);
    assert.equal(await dm({...f.message, guildId: null, inGuild: () => true}), false);
  }
  assert.equal(f.calls.length, 0); assert.equal(f.replies.length, 0);
  const direct = fixture({dm: true});
  const dm = createOperationalChatHandler({getSettings: () => direct.settings, sage: direct.sage, directMessagesOnly: true});
  assert.equal(await dm(direct.message), true); assert.equal(direct.calls.length, 1);
});
