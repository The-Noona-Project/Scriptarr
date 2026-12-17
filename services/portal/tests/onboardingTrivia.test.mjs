/** @file Simulated join boundaries and Discord delivery fault injection. */
import test from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import {createOnboardingRuntime} from "../lib/discord/onboardingRuntime.mjs";
import {createTriviaCards, triviaCard} from "../lib/discord/triviaCards.mjs";
import {createTriviaArtwork} from "../lib/discord/triviaArtwork.mjs";
import {createRoleManager} from "../lib/discord/roleManager.mjs";
import {createCommunity} from "../lib/discord/community.mjs";

const ok = payload => ({ok: true, payload});
const joinFixture = () => {
  const settings = {guildId: "12345", onboarding: {autoReaderRoleEnabled: true, readerRoleId: "readers", readerRoleEnabledAt: "2026-12-01T00:00:00Z", channelId: "welcome"}, notifications: {notificationRoleChannelId: "roles"}};
  const receipts = new Map(), roles = new Set(), messages = new Map(); let adds = 0, sends = 0, failAck = false, failRole = false;
  const guild = {id: "12345", name: "Readers", members: {fetchMe: async () => ({permissions: {has: () => true}, roles: {highest: {position: 10}}}), fetch: async () => member},
    roles: {fetch: async () => ({id: "readers", position: 4, managed: false})}, channels: {fetch: async () => channel}};
  const member = {guild, joinedAt: new Date("2026-12-02T00:00:00Z"), pending: false, user: {id: "10001", username: "Reader"}, roles: {cache: roles, add: async id => {adds++; if (failRole) throw Object.assign(new Error("permission"), {code: 50013}); roles.add(id);}}};
  const channel = {id: "welcome", messages: {fetch: async () => messages}, send: async payload => {sends++; assert.equal(payload.enforceNonce, true); assert.ok(payload.nonce.length <= 25); const m = {id: "50001", nonce: payload.nonce, author: {id: "bot"}}; messages.set(m.id, m); return m;}};
  const sage = {onboarding: async body => {const key = body.discordUserId + body.joinedAt; const previous = receipts.get(key) || (settings.onboarding.autoReaderRoleEnabled ? {key, roleId: "readers"} : {key, roleId: "", roleRequired: false, roleHandled: true});
    if (body.patch?.messageId && failAck) {failAck = false; return {ok: false};}
    const next = {...previous, ...body.patch}; receipts.set(key, next); return ok(next);}};
  const runtime = createOnboardingRuntime({sage, discord: {client: {user: {id: "bot"}}}, getSettings: () => settings, publicBaseUrl: "https://reader.example"});
  return {settings, receipts, member, roles, runtime, counts: () => ({adds, sends}), failAck: () => {failAck = true;}, roleFailure: value => {failRole = value;}};
};

test("onboarding skips old members, bots, wrong guilds and screening, then welcomes once", async () => {
  const f = joinFixture();
  await f.runtime.member({...f.member, joinedAt: new Date("2026-11-01")});
  await f.runtime.member({...f.member, user: {...f.member.user, bot: true}});
  await f.runtime.member({...f.member, guild: {...f.member.guild, id: "other"}});
  await f.runtime.member({...f.member, pending: true}); assert.deepEqual(f.counts(), {adds: 0, sends: 0});
  await Promise.all([f.runtime.member(f.member), f.runtime.member(f.member)]); assert.deepEqual(f.counts(), {adds: 1, sends: 1});
  f.roles.delete("readers"); await f.runtime.member(f.member); assert.deepEqual(f.counts(), {adds: 1, sends: 1});
});

test("onboarding retries a definitive role failure and reconciles an interrupted welcome receipt", async () => {
  const f = joinFixture(); f.roleFailure(true);
  await assert.rejects(f.runtime.member(f.member), /permission/); f.roleFailure(false); f.failAck();
  await assert.rejects(f.runtime.member(f.member), /receipt/);
  await f.runtime.member(f.member); assert.deepEqual(f.counts(), {adds: 2, sends: 1});
});

const cardFixture = async () => {
  const round = {id: "trivia_123", titleId: "", title: "", status: "open", mode: "cover", channelId: "10000", prompt: "A clue", startedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 180000).toISOString(), hintsPosted: [], delivery: {}};
  const buffer = await sharp({create: {width: 600, height: 900, channels: 3, background: "red"}}).jpeg().toBuffer();
  let sends = 0, edits = 0, failReceipt = false, failArt = false, message;
  const sage = {getTriviaArtwork: async () => {if (failArt) throw new Error("art fault"); return {buffer};},
    updateTriviaRound: async (_id, patch) => {
      if (patch.delivery?.messageId && failReceipt) {failReceipt = false; return {ok: false};}
      if (patch.cancel) round.status = "cancelled";
      Object.assign(round, {...patch, delivery: {...round.delivery, ...patch.delivery}}); return ok({round: structuredClone(round)});
    }};
  const discord = {fetchChannelMessage: async () => message, reconcileChannelMessage: async () => message,
    sendChannelMessage: async (_id, payload) => {sends++; assert.equal(payload.enforceNonce, true); assert.ok(payload.nonce.length <= 25); message = {id: "20000", edit: async p => {edits++; assert.equal(p.allowedMentions.parse.length, 0);}}; return message;}};
  return {round, sage, discord, counts: () => ({sends, edits}), failReceipt: () => {failReceipt = true;}, failArt: () => {failArt = true;}};
};

test("cover cards strip metadata, hide answers, recover receipts, edit hints and reuse the message after restart", async () => {
  const f = await cardFixture(), sync = createTriviaCards(f); f.failReceipt();
  await assert.rejects(sync(structuredClone(f.round), {alertRoleId: "30000"}), /receipt/);
  await createTriviaCards(f)(structuredClone(f.round), {alertRoleId: "30000"}); assert.equal(f.counts().sends, 1);
  f.round.hintsPosted = [1]; await createTriviaCards(f)(structuredClone(f.round), {alertRoleId: "30000"}); assert.equal(f.counts().sends, 1);
  const payload = triviaCard({...f.round, title: "SECRET", titleId: "SECRET-ID", moonTitleUrl: "https://secret", choices: []});
  assert.doesNotMatch(JSON.stringify(payload), /SECRET|https:\/\/secret/);
  f.failArt(); await createTriviaCards(f)(structuredClone(f.round), {}); assert.equal(f.round.status, "cancelled");
});

const gamePolicy = {
  channels: {summary: "10000000000000001", cover: "10000000000000002", choice: "10000000000000003"},
  roles: {summary: "20000000000000001", cover: "20000000000000002", choice: "20000000000000003"}
};
const legacy = {alertRoleId: "30000000000000001"};

for (const mode of ["summary", "cover", "choice"]) test(mode + " uses only its #roles opt-in on the opening send", async () => {
  const f = await cardFixture(), sent = [], edits = [];
  const community = createCommunity({getClient: () => ({guilds: {fetch: async () => ({members: {list: async () => new Map()}})}}),
    sage: {community: async op => ok(op === "config" ? {enabled: true, policy: gamePolicy} : {jobs: []})}});
  await community.start();
  try {
    Object.assign(f.round, {mode, channelId: gamePolicy.channels[mode], choices: [{key:"1",label:"Test"}]});
    const message = {id: "message", edit: async payload => edits.push(payload)};
    f.discord.sendChannelMessage = async (channel, payload) => {sent.push({channel, payload}); return message;};
    f.discord.fetchChannelMessage = async () => message;
    const deps = {...f, getSettings: () => community.games({trivia: legacy})};
    const sync = () => createTriviaCards(deps)(structuredClone(f.round), legacy);
    await sync();
    f.round.hintsPosted = [1]; await sync();
    f.round.status = "timeout"; await sync();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].channel, gamePolicy.channels[mode]);
    assert.equal(sent[0].payload.content, "<@&" + gamePolicy.roles[mode] + ">");
    assert.deepEqual(sent[0].payload.allowedMentions, {parse: [], roles: [gamePolicy.roles[mode]]});
    assert.equal(edits.length, 3);
    for (const edit of edits) {
      assert.equal(Object.hasOwn(edit, "content"), false);
      assert.deepEqual(edit.allowedMentions, {parse: []});
    }
  } finally { community.stop(); }
});

test("unverified and mismatched game routes never fall back to Trivia", async () => {
  const route = {channel: gamePolicy.channels.summary, role: gamePolicy.roles.summary};
  for (const gameAlerts of [{}, {summary: {...route, channel:"wrong"}}, {summary: {...route, role:""}},
    {summary: route, cover: {...route, channel:"other"}}, {summary: {...route, role:legacy.alertRoleId}}]) {
    const f = await cardFixture();
    Object.assign(f.round, {mode:"summary", channelId:route.channel});
    let sent;
    f.discord.sendChannelMessage = async (_, payload) => {sent = payload; return {id:"1", edit:async()=>{}};};
    await createTriviaCards(f)(structuredClone(f.round), {...legacy, gameAlerts});
    assert.equal(sent.content, "");
    assert.deepEqual(sent.allowedMentions, {roles: [], parse: []});
  }
});

test("a broken cover in a dedicated channel cannot ping summary subscribers", async () => {
  const f = await cardFixture(); f.failArt();
  await createTriviaCards(f)(structuredClone(f.round), {...legacy, gameAlerts:{}});
  assert.equal(f.round.status, "cancelled");
  assert.equal(f.counts().sends, 0);
});

test("cover failure before sending falls back to a summary without claiming a cover send", async () => {
  const f = await cardFixture(); f.failArt();
  await createTriviaCards(f)(structuredClone(f.round), {}); assert.equal(f.round.mode, "summary"); assert.equal(f.counts().sends, 1);
});

test("fallback bot start/stop requires owner or configured trivia admin, while status stays open", () => {
  const manager = createRoleManager({getSettings: () => ({guildId: "guild", superuserId: "owner", trivia: {adminRoleId: "admin"}, commands: {trivia: {roleId: "alerts"}}})});
  const interaction = (id, command, roles = []) => ({guildId: "guild", user: {id}, member: {roles: {cache: new Set(roles)}}, options: {getSubcommand: () => command}});
  assert.equal(manager.checkAccess(interaction("reader", "start"), "trivia").allowed, false);
  assert.equal(manager.checkAccess(interaction("reader", "status"), "trivia").allowed, true);
  assert.equal(manager.checkAccess(interaction("dev", "stop", ["admin"]), "trivia").allowed, true);
  assert.equal(manager.checkAccess(interaction("owner", "start"), "trivia").allowed, true);
});


test("trivia transforms preserve proportions, bound dimensions and remove identifying metadata", async () => {
  const buffer = await sharp({create: {width: 1200, height: 1800, channels: 3, background: "blue"}}).withMetadata({exif: {IFD0: {ImageDescription: "Secret title"}}}).jpeg().toBuffer();
  const resolve = createTriviaArtwork({getTriviaArtwork: async () => ({buffer})});
  const art = await resolve({id: "test"}), full = await sharp(art.full).metadata();
  assert.equal(full.width, 400); assert.equal(full.height, 600); assert.equal(full.exif, undefined);
  for (const clue of art.clues) {const metadata = await sharp(clue).metadata(); assert.equal(metadata.width, 240); assert.equal(metadata.height, 360); assert.equal(metadata.exif, undefined);}
  await assert.rejects(createTriviaArtwork({getTriviaArtwork: async () => ({buffer})})({id: "changed", artwork: {hash: "wrong", recipe: art.recipe}}), /cannot be restored/);
});


test("welcome-only screening completion greets once without granting roles or welcoming ordinary updates", async () => {
  const f = joinFixture(); f.settings.onboarding.autoReaderRoleEnabled = false;
  await f.runtime.member({...f.member, pending: true});
  await f.runtime.member(f.member, true); assert.deepEqual(f.counts(), {adds: 0, sends: 0});
  await f.runtime.member(f.member, true, true); await f.runtime.member(f.member, true, true);
  assert.deepEqual(f.counts(), {adds: 0, sends: 1});
});
