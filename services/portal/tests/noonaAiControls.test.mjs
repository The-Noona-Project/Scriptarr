import test from "node:test";
import assert from "node:assert/strict";
import {createNoonaMentionHandler} from "../lib/discord/noonaMentionChat.mjs";
import {createRoleManager} from "../lib/discord/roleManager.mjs";
import {moderationMedia, createModerationRuntime} from "../lib/discord/moderationRuntime.mjs";
import {handleNoonaCard, sendNoonaCards} from "../lib/discord/noonaCards.mjs";

test("Noona handles unmentioned active-channel conversation with fresh reader roles", async () => {
  let body;
  const settings = {guildId: "10000", noonaChat: {enabled: true, activeChannelIds: ["20000"]}};
  const replies = [], handler = createNoonaMentionHandler({getSettings: () => settings, getBotUserId: () => "30000",
    sage: {async noonaChat(p) {body = p; return {ok: true, payload: {reply: "Hello!"}};}}});
  const message = {id: "40000", guildId: "10000", channelId: "20000", content: "hello", author: {id: "50000"},
    guild: {members: {async fetch() {return {roles: {cache: new Map([["60000", {}]])}};}}},
    channel: {async send(p) {replies.push(p); return {async edit() {}};}}, async reply(p) {replies.push(p); return {async edit() {}};}};
  assert.equal(await handler(message), true); assert.deepEqual(body.user.roleIds, ["60000"]);
  assert.equal(await handler({...message, channelId: "70000"}), false);
  assert.equal(await handler({...message, author: {id: "50000", bot: true}}), false);
});
test("staff roles grant admin commands but never owner downloadall", () => {
  const manager = createRoleManager({getSettings: () => ({guildId: "10000", superuserId: "owner", appa: {adminRoleIds: ["staff"]}})});
  const i = {guildId: "10000", user: {id: "reader"}, member: {roles: ["staff"]}};
  assert.equal(manager.checkAccess(i, "ingest", {}).allowed, true);
  assert.equal(manager.checkAccess({...i, member: {roles: []}}, "ingest", {}).allowed, false);
  assert.equal(manager.checkAccess(i, "downloadall", {access: {ownerOnly: true, dmOnly: true}}).allowed, false);
});
test("moderation never fetches arbitrary media URLs", async () => {
  const r = await moderationMedia({attachments: new Map([["a", {url: "http://127.0.0.1/secrets", contentType: "image/png"}]])});
  assert.deepEqual(r.images, []); assert.equal(r.unsupportedMedia, true);
});
test("expired or other-user recommendation controls cannot expose private details", async () => {
  let reply;
  assert.equal(await handleNoonaCard({interaction: {customId: "noona:why:expired", user: {id: "other"}, async deferReply() {}, async editReply(p) {reply = p;}}, settings: {}, sage: {}}), true);
  assert.match(reply.content, /expired/);
});

test("Appa never exposes even trivia controls to nonstaff", () => {
  const manager = createRoleManager({staffOnly: true, getSettings: () => ({guildId: "10000", superuserId: "owner", appa: {adminRoleIds: ["staff"]}})});
  assert.equal(manager.checkAccess({guildId: "10000", user: {id: "reader"}, member: {roles: []}}, "trivia", {}).allowed, false);
});

test("recommendation cards hide private reasons and withhold unverified artwork", async () => {
  const sent = [], message = {id: "123456", guildId: "10000", channelId: "20000", author: {id: "30000"}, channel: {async send(p) {sent.push(p);}}};
  await sendNoonaCards({message, publicBaseUrl: "https://pax-kun.com", recommendations: {cards: [{id: "book", type: "manga", title: "A Book", summary: "A safe story.", readerTarget: {chapterId: "c1"}}], privateReasons: [{reason: "PRIVATE READING SIGNAL"}]},
    sage: {async getNoonaArtwork() {return {buffer: Buffer.from("fixture"), contentType: "image/png"};}, async moderation() {return {ok: true, payload: {decision: {verdict: "review"}}};}}});
  assert.equal(sent[0].files, undefined);
  assert.equal(JSON.stringify(sent).includes("PRIVATE READING SIGNAL"), false);
  assert.equal(sent[0].components[0].components[1].url, "https://pax-kun.com/reader/manga/book/c1");
});

test("a lost accepted-warning acknowledgment retries the receipt, never the Discord send", async () => {
  let sends = 0, receipts = 0;
  const job = {jobId: "fixture-case", payload: {guildId: "guild", channelId: "chat", messageId: "message", discordUserId: "reader"}, result: {confirmationSource: "staff", actions: {report: {phase: "accepted"}}}};
  const guild = {id: "guild", roles: {everyone: {id: "everyone"}}, members: {async fetch() {return {id: "reader", roles: {cache: new Map()}};}}};
  const channel = {guild, messages: {async fetch() {return {}; }}, permissionsFor: () => ({has: () => false})}; guild.channels = {async fetch() {return channel;}};
  const discord = {client: {isReady: () => true, guilds: {async fetch() {return guild;}}, channels: {async fetch() {return channel;}}},
    async sendChannelMessage() {sends++; return {id: "accepted-message", channelId: "chat"};}};
  const sage = {async moderation(action, body) {
    if (action === "receipt") {receipts++; if (receipts === 1) throw Error("lost ACK"); assert.equal(body.messageId, "accepted-message");}
    return {ok: true, payload: action === "pending" ? {cases: [job]} : action === "snapshot" ? {job} : action === "plan" ? {job, actions: ["warning-public"]} : action === "claim" ? {claimed: true} : {}};
  }};
  const runtime = createModerationRuntime({sage, getDiscord: () => discord, getSettings: () => ({guildId: "guild", appa: {moderation: {enabled: true, mode: "enforce", channelIds: ["chat"], reportChannelId: "staff"}}})});
  await runtime.reconcile(); assert.equal(sends, 1); assert.equal(receipts, 2);
});

test("Sage-authorized users without configured Discord roles can view fresh private notes", async () => {
  const sent = [], user = {id: "reader", username: "Reader"}; let reply;
  await sendNoonaCards({message: {author: user, guildId: "guild", channel: {async send(p) {sent.push(p);}}}, privateNotes: ["outdated note"]});
  const interaction = {customId: sent[0].components[0].components[0].custom_id, user, guildId: "guild", channelId: "chat", message: {author: {id: "bot"}},
    guild: {members: {async fetch() {return {roles: {cache: new Map()}};}}}, async deferReply() {}, async editReply(p) {reply = p;}};
  await handleNoonaCard({interaction, discord: {client: {user: {id: "bot"}}}, settings: {noonaChat: {readerRoleIds: []}},
    sage: {async noonaAccess() {return {ok: true, payload: {allowed: true}};}, async noonaChat() {return {ok: true, payload: {privateNotes: ["current note"]}};}}});
  assert.equal(reply.content, "current note");
});
