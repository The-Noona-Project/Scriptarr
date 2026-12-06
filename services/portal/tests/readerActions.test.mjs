/** @file Persistent reader controls and follow DM delivery regressions. */
import test from "node:test";
import assert from "node:assert/strict";
import {createReaderActions} from "../lib/discord/readerActions.mjs";
import {notificationRolePanel, reconcileNotificationRoles} from "../lib/discord/notificationRoles.mjs";
import {createFollowChapterDelivery} from "../lib/followChapterDelivery.mjs";
import {buildReleaseCard} from "../lib/releaseCard.mjs";

const ok = payload => ({ok: true, payload});
test("persistent public controls bind the actor; private controls reject another owner and untrusted messages", async () => {
  const calls = [], settings = {guildId: "guild", notifications: {readerActionsEnabled: true}};
  const sage = {async upsertDiscordUser(body) {return ok(body);}, async readerAction(body) {calls.push(body); return ok({followed: true});}};
  const discord = {client: {user: {id: "bot"}, guilds: {async fetch() {return {members: {async fetch() {return {};}}};}}}};
  const actions = createReaderActions({sage, getSettings: () => settings, getDiscord: () => discord, roleManager: {checkAccess: () => ({allowed: true})}});
  const replies = [], interaction = {id: "123", user: {id: "1"}, guildId: "guild", message: {author: {id: "bot"}}, customId: "reader:follow:title",
    async deferReply() {this.deferred = true;}, async editReply(body) {replies.push(body);}};
  assert.equal(await actions.component(interaction), true); assert.equal(calls[0].discordUserId, "1");
  assert.match(replies[0].components[0].components[0].custom_id, /:1$/);
  await assert.rejects(actions.component({...interaction, customId: "reader:unfollow:title:2"}), /another reader/);
  await assert.rejects(actions.component({...interaction, message: {author: {id: "other"}}}), /original reader/);
  assert.equal(calls.length, 1);
  const dmInputs = [];
  sage.readerNotificationAction = async body => {dmInputs.push(body); return {ok: false, status: 409};};
  await actions.component({...interaction, guildId: null, customId: "reader-dm:reader_dm_earlier"});
  assert.equal(dmInputs[0].discordUserId, "1"); assert.equal(dmInputs[0].notificationId, "reader_dm_earlier");
  assert.match(replies.at(-1).content, /earlier follow.*Open title/);
});

test("only registered release reactions reach the shared reader state; removals are explicit input events", async () => {
  const inputs = [], settings = {guildId: "guild", notifications: {readerActionsEnabled: true}}; let found = false;
  const sage = {async upsertDiscordUser() {return ok({});}, async releaseMessage() {return {ok: found, payload: {titleId: "title"}};},
    async readerReaction(body) {inputs.push(body); return ok({});}};
  const discord = {client: {user: {id: "bot"}, guilds: {async fetch() {return {members: {async fetch() {return {};}}};}}}};
  const actions = createReaderActions({sage, getSettings: () => settings, getDiscord: () => discord, roleManager: {checkAccess: () => ({allowed: true})}});
  const reaction = {emoji: {name: "🔖"}, message: {id: "100", channelId: "10", guildId: "guild", author: {id: "bot"}}};
  assert.equal(await actions.reaction(reaction, {id: "1"}), false); found = true;
  await actions.reaction(reaction, {id: "1"}); await actions.reaction(reaction, {id: "1"}, true);
  assert.deepEqual(inputs.map(i => i.removed), [false, true]); assert.equal(inputs[0].titleId, "title");
});

test("private Follow again rechecks current subscription access while recipient Unfollow remains available", async () => {
  let allowed = false, writes = 0; const settings = {guildId: "10", notifications: {readerActionsEnabled: true}};
  const sage = {async upsertDiscordUser() {return ok({});}, async readerAction() {writes++; return ok({});}};
  const discord = {client: {user: {id: "bot"}, guilds: {async fetch() {return {members: {async fetch() {return {};}}};}}}};
  const handler = createReaderActions({sage, getSettings: () => settings, getDiscord: () => discord,
    roleManager: {checkAccess(_subject, command) {assert.equal(command, "subscribe"); return {allowed, message: "Subscription access removed."};}}});
  const click = {id: "100", customId: "reader:follow:title:1", user: {id: "1"}, guildId: null, message: {author: {id: "bot"}},
    async deferReply() {this.deferred = true;}, async editReply() {}};
  await assert.rejects(handler.component(click), /access removed/); assert.equal(writes, 0);
  await handler.component({...click, customId: "reader:unfollow:title:1"}); assert.equal(writes, 1);
  allowed = true; await handler.component(click); assert.equal(writes, 2);
});

test("cards expose linked metadata and exactly one allowlisted role ping with restart-safe main controls", () => {
  const card = buildReleaseCard({kind: "title", titleId: "title", titleName: "A title", summary: "Source summary @everyone", author: "Azu",
    libraryTypeSlug: "manga", libraryTypeLabel: "Manga", tags: ["Comedy"], titleUrl: "https://pax-kun.com/title/manga/title",
    readerUrl: "https://pax-kun.com/reader/manga/title/c1", sourceUrl: "https://weebcentral.com/series/ID/TITLE", notificationRoleId: "42", readerActionsEnabled: true});
  assert.deepEqual(card.allowedMentions, {parse: [], roles: ["42"]}); assert.match(card.content, /^<@&42>/);
  assert.doesNotMatch(card.content, /@everyone/); assert.equal(card.embeds[0].description, undefined);
  for (const name of ["Library", "Author", "Tags"]) assert.match(card.embeds[0].fields.find(f => f.name === name).value, /\]\(https:/);
  assert.equal(card.embeds[0].fields.some(f => f.name === "Source"), false);
  assert.equal(card.components[0].components.length, 3); assert.equal(card.components[0].components[2].custom_id, "reader:follow:title");
  const panel = notificationRolePanel(); assert.equal(panel.components[0].components.length, 5);
  assert.deepEqual(panel.components[0].components.map(b => b.custom_id), ["reader-role:manga", "reader-role:manhwa", "reader-role:manhua", "reader-role:oel", "reader-role:trivia"]);
});

test("DM receipts survive broker failure and process restart; old unknown sends reconcile without reposting", async () => {
  let phase = "pending", receipt, failReceipt = true, failAck = true, sends = 0;
  const event = {id: "reader_dm_test", discordUserId: "1", titleId: "title", titleName: "Title", chapters: [{id: "c2", label: "Chapter 2"}],
    titleUrl: "https://pax-kun.com/title/manga/title", readerUrl: "https://pax-kun.com/reader/manga/title/c2"};
  const sage = {async prepareFollowNotifications() {return ok({});}, async listFollowNotifications() {return ok({notifications: phase === "acknowledged" ? [] : [event]});},
    async followDelivery(_id, action, value) {
      if (action === "begin") {if (phase === "pending") phase = "sending"; return ok({phase, nonce: "stable", attemptedAt: "2026-01-01T00:00:00Z", ...receipt});}
      if (action === "delivery") {if (failReceipt) {failReceipt = false; return {ok: false};} receipt = value; phase = "sent"; return ok({phase, ...receipt});}
      if (action === "blocked") {phase = "blocked"; return ok({});}
    }, async acknowledgeFollowNotification() {if (failAck) {failAck = false; return {ok: false};} phase = "acknowledged"; return ok({});}};
  const discord = {async sendDirectMessage(_user, payload) {sends++; assert.equal(payload.enforceNonce, true); assert.equal(payload.components[0].components.at(-1).custom_id, "reader-dm:reader_dm_test"); return {id: "100", channelId: "10"};},
    async reconcileDirectMessage() {return {id: "100", channelId: "10"};}};
  const options = {sage, discord, getBrandName: () => "Pax-Kun"}, delivery = createFollowChapterDelivery(options);
  await delivery.poll(() => true); await delivery.poll(() => true); await createFollowChapterDelivery(options).poll(() => true);
  assert.equal(sends, 1); assert.equal(phase, "acknowledged");
  phase = "ambiguous"; receipt = undefined; await createFollowChapterDelivery(options).poll(() => true); assert.equal(sends, 1); assert.equal(phase, "acknowledged");
});

test("closed DMs become an actionable blocked receipt; preparation failures never fall back to old task-based spam", async () => {
  let blocked = 0;
  const sage = {async prepareFollowNotifications() {return ok({});}, async listFollowNotifications() {return ok({notifications: [{id: "reader_dm_test", discordUserId: "1", titleId: "title"}]});},
    async followDelivery(_id, action) {if (action === "blocked") blocked++; return ok({phase: "sending"});}};
  const delivery = createFollowChapterDelivery({sage, getBrandName: () => "Pax-Kun", discord: {async sendDirectMessage() {throw Object.assign(Error("closed"), {code: 50007});}}});
  assert.equal(await delivery.poll(() => true), true); assert.equal(blocked, 1);
  sage.prepareFollowNotifications = async () => {throw Error("offline");}; assert.equal(await delivery.poll(() => true), true);
  sage.prepareFollowNotifications = async () => ok({disabled: true}); assert.equal(await delivery.poll(() => true), true);
});

test("concurrent panel provisioning and interrupted receipt reuse permission-free roles and the original message", async () => {
  const roles = new Map(), channels = new Map(), messages = new Map(); let roleCreates = 0, channelCreates = 0, sends = 0, failReceipt = true;
  const settings = {guildId: "10", notifications: {releaseChannelId: "11"}};
  const record = {settings: {notificationRoleIdsByLibraryType: {}}, setup: {}};
  const sage = {async notificationRoleSetup(patch) {
    if (patch?.notificationRoleMessageId && failReceipt) {failReceipt = false; return {ok: false};}
    if (patch) for (const [key, value] of Object.entries(patch)) {
      if (key === "panelAttemptedAt") record.setup[key] = value; else record.settings[key] = structuredClone(value);
    }
    return ok(structuredClone(record));
  }};
  const permissions = {cache: new Map([["readers", {id: "readers", type: 0, allow: {bitfield: 1024n}, deny: {bitfield: 2048n}}]])};
  channels.set("11", {id: "11", parentId: "general", permissionOverwrites: permissions});
  const guild = {members: {async fetchMe() {return {roles: {highest: {position: 10}}};}},
    roles: {async fetch() {return roles;}, async create(input) {roleCreates++; assert.equal(input.permissions, 0n);
      const role = {id: String(100 + roleCreates), name: input.name, permissions: {bitfield: 0n}, position: 1}; roles.set(role.id, role); return role;}},
    channels: {async fetch() {return channels;}, async create(input) {channelCreates++; assert.equal(input.parent, "general"); assert.equal(input.permissionOverwrites[0].allow, 1024n);
      const channel = {id: "30", name: "get-roles", parentId: "general", permissionOverwrites: permissions, messages: {async fetch(id) {return typeof id === "object" ? messages : messages.get(id);}},
        async send(payload) {sends++; assert.equal(payload.enforceNonce, true); assert.ok(payload.nonce.length <= 25);
          const message = {id: "99", content: payload.content, author: {id: "bot"}, async edit() {}}; messages.set(message.id, message); return message;}};
      channels.set(channel.id, channel); return channel;}}};
  const client = {user: {id: "bot"}, guilds: {async fetch() {return guild;}}};
  const options = {client, sage, settings}; await assert.rejects(reconcileNotificationRoles(options), /could not be saved/);
  const [a, b] = await Promise.all([reconcileNotificationRoles(options), reconcileNotificationRoles(options)]);
  assert.equal(a.notificationRoleMessageId, "99"); assert.equal(b.notificationRoleMessageId, "99");
  assert.equal(roleCreates, 5); assert.equal(channelCreates, 1); assert.equal(sends, 1);
  channels.get("30").permissionOverwrites = {cache: new Map()};
  await assert.rejects(reconcileNotificationRoles(options), /visibility must match/); assert.equal(sends, 1);
  channels.get("30").permissionOverwrites = permissions;
  roles.get("101").permissions.bitfield = 8n;
  await assert.rejects(reconcileNotificationRoles(options), /not safely manageable/); assert.equal(sends, 1);
});

test("role toggles retry the same desired membership; Clear all preserves access roles", async () => {
  const owned = new Set(["readers"]), intents = new Map(), names = {manga: "Manga", manhwa: "Manhwa", manhua: "Manhua", oel: "OEL"};
  const settings = {guildId: "10", notifications: {notificationRoleChannelId: "11", notificationRoleMessageId: "12",
    notificationRoleIdsByLibraryType: Object.fromEntries(Object.keys(names).map(k => [k, k]))}};
  const member = {roles: {cache: {has: id => owned.has(id)}, async add(id) {owned.add(id);}, async remove(id) {owned.delete(id);}}};
  const guild = {members: {async fetch() {return member;}, async fetchMe() {return {roles: {highest: {position: 10}}};}},
    channels: {async fetch() {return {permissionsFor: () => ({has: () => true})};}},
    roles: {async fetch(id) {return {name: `~${names[id]}~`, position: 1, permissions: {bitfield: 0n}};}}};
  const sage = {async notificationRoleIntent(body) {
    if (!intents.has(body.requestId)) intents.set(body.requestId, {roleId: body.type, desired: body.desired});
    return ok(intents.get(body.requestId));
  }};
  const handler = createReaderActions({sage, getSettings: () => settings, getDiscord: () => ({client: {user: {id: "bot"}, guilds: {fetch: async () => guild}}})});
  const click = {id: "100", customId: "reader-role:manga", user: {id: "1"}, guildId: "10", channelId: "11", message: {id: "12", author: {id: "bot"}},
    async deferReply() {this.deferred = true;}, async editReply() {}};
  await handler.component(click); await handler.component(click); assert.equal(owned.has("manga"), true);
  await handler.component({...click, id: "101"}); assert.equal(owned.has("manga"), false);
  for (const key of Object.keys(names)) owned.add(key);
  await handler.component({...click, id: "102", customId: "reader-role:clear"}); assert.deepEqual([...owned], ["readers"]);
  await assert.rejects(handler.component({...click, message: {id: "old", author: {id: "bot"}}}), /no longer current/);
  sage.notificationRoleIntent = async () => ok({roleId: "readers", desired: false});
  await assert.rejects(handler.component({...click, id: "103"}), /settings changed/); assert.equal(owned.has("readers"), true);
});

test("encoded metadata links remain within Discord field limits", () => {
  const card = buildReleaseCard({kind: "title", titleName: "Title", author: "王".repeat(120), tags: Array.from({length: 15}, (_, i) => "王".repeat(30) + i),
    libraryTypeSlug: "manga", titleUrl: "https://pax-kun.com/title/manga/" + "x".repeat(1200), sourceUrl: "https://weebcentral.com/" + "x".repeat(2000)});
  for (const field of card.embeds[0].fields) assert.ok(field.value.length <= 1024, field.name);
  assert.equal(card.embeds[0].fields.find(f => f.name === "Author").value, "王".repeat(120));
});

test("role toggles use current server membership when member gateway updates are unavailable", async () => {
  const serverRoles = new Set(["readers"]), intents = new Map(); let cached;
  const member = () => {const snapshot = new Set(serverRoles); return {roles: {cache: {has: id => snapshot.has(id)},
    async add(id) {serverRoles.add(id);}, async remove(id) {serverRoles.delete(id);}}};};
  const guild = {members: {async fetch(options) {if (options?.force) return member(); return cached ||= member();}, async fetchMe() {return {roles: {highest: {position: 10}}};}},
    channels: {async fetch() {return {permissionsFor: () => ({has: () => true})};}},
    roles: {async fetch() {return {name: "~Manga~", position: 1, permissions: {bitfield: 0n}};}}};
  const settings = {guildId: "10", notifications: {notificationRoleChannelId: "11", notificationRoleMessageId: "12", notificationRoleIdsByLibraryType: {manga: "manga"}}};
  const handler = createReaderActions({getSettings: () => settings, getDiscord: () => ({client: {user: {id: "bot"}, guilds: {fetch: async () => guild}}}),
    sage: {async notificationRoleIntent(body) {if (!intents.has(body.requestId)) intents.set(body.requestId, {roleId: "manga", desired: body.desired}); return ok(intents.get(body.requestId));}}});
  const click = {id: "100", customId: "reader-role:manga", user: {id: "1"}, guildId: "10", channelId: "11", message: {id: "12", author: {id: "bot"}},
    async deferReply() {this.deferred = true;}, async editReply() {}};
  await handler.component(click); assert.equal(serverRoles.has("manga"), true);
  await handler.component({...click, id: "101"}); assert.deepEqual([...serverRoles], ["readers"]);
});

test("private Follow again rejects a permission revoked after the member was cached", async () => {
  let allowed = true, cached, writes = 0;
  const guild = {members: {async fetch(options) {return options?.force ? {allowed} : cached ||= {allowed};}}};
  const handler = createReaderActions({getSettings: () => ({guildId: "10", notifications: {readerActionsEnabled: true}}),
    getDiscord: () => ({client: {user: {id: "bot"}, guilds: {fetch: async () => guild}}}),
    sage: {async upsertDiscordUser() {return ok({});}, async readerAction() {writes++; return ok({});}},
    roleManager: {checkAccess(subject) {return {allowed: subject.member.allowed, message: "Subscription permission revoked."};}}});
  const click = {id: "100", customId: "reader:follow:title", user: {id: "1"}, guildId: "10", message: {author: {id: "bot"}},
    async deferReply() {this.deferred = true;}, async editReply() {}};
  await handler.component(click); allowed = false;
  await assert.rejects(handler.component({...click, id: "101", guildId: null, customId: "reader:follow:title:1"}), /permission revoked/);
  assert.equal(writes, 1);
});
