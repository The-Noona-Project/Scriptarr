/** @file Durable trivia races, migration, modes, privacy and complete discovery. */
import test from "node:test";
import assert from "node:assert/strict";
import {createStore} from "../../vault/lib/createStore.mjs";
import {createPortalTriviaService} from "../lib/portalTrivia.mjs";

const title = (id, name = `Mystery ${id}`) => ({id, title: name, aliases: [`Alias ${id}`], ingestedChapterCount: 1,
  summary: `${name} follows an apprentice who discovers a moonlit shop where every pastry remembers a forgotten spell, then protects the neighborhood with recipes, courage, and careful friendships.`, libraryTypeSlug: "manga"});
const fixture = async (options = {}) => {
  const vault = createStore({driver: "memory"}); await vault.init();
  const settings = {trivia: {enabled: true, channelId: "12345", modes: ["summary", "cover", "choice"], hintMinutes: [1, 2], roundDurationMinutes: 3, aiMatchingEnabled: false, ...options.settings}};
  const calls = [];
  const service = createPortalTriviaService({config: {ravenBaseUrl: "http://raven", publicBaseUrl: "https://reader.example"}, vaultClient: {...vault, getRavenTitleSummary: undefined},
    readPortalDiscordSettings: async () => settings,
    serviceJson: async (_base, path) => {calls.push(path); return options.library ? options.library(path) : {ok: true, payload: {titles: [1, 2, 3, 4].map(id => title(String(id)))}};}});
  return {vault, settings, service, calls};
};

test("simultaneous correct guesses produce one winner, one score, and retry against current state", async () => {
  const {vault, service} = await fixture();
  const started = await service.startRound({force: true});
  const answer = (await service.getAdminState({includeActiveAnswer: true})).activeRound.answer;
  const results = await Promise.all(["10001", "10002"].map(discordUserId => service.recordGuess({roundId: started.round.id, discordUserId, content: answer, messageId: discordUserId})));
  assert.equal(results.filter(r => r.correct).length, 1);
  const state = (await vault.getSetting("portal.trivia.state")).value;
  assert.equal(state.scoreEvents.length, 1); assert.equal(Object.values(state.totals.all.users).reduce((n, row) => n + row.wins, 0), 1);
});

test("catalogue pagination reaches eligible titles after the first hundred and rejects repeated cursors", async () => {
  const {service, calls} = await fixture({library: path => path.includes("cursor=") ? {ok: true, payload: {titles: [title("last")], pageInfo: {hasMore: false}}}
    : {ok: true, payload: {titles: Array.from({length: 100}, (_, id) => ({...title(String(id)), nsfw: true})), pageInfo: {hasMore: true, nextCursor: "100"}}}});
  const started = await service.startRound({force: true});
  assert.equal(started.ok, true); assert.equal(calls.length, 2);
  assert.equal((await service.getAdminState({includeActiveAnswer: true})).activeRound.title, "Mystery last");
  const repeated = await fixture({library: () => ({ok: true, payload: {titles: [], pageInfo: {hasMore: true, nextCursor: "repeat"}}})});
  await assert.rejects(repeated.service.startRound({force: true}), /pagination/);
});

test("mode rotation survives capped history and choice answers hide their identities", async () => {
  const {service, vault} = await fixture();
  await vault.setSetting("portal.trivia.state", {roundSequence: 122, rounds: Array.from({length: 120}, (_, i) => ({id: String(i), status: "cancelled"}))});
  const started = await service.startRound({force: true});
  assert.equal(started.round.mode, "choice"); assert.equal(started.round.choices.length, 4);
  const publicJson = JSON.stringify(started.round);
  assert.equal(started.round.titleId, ""); assert.ok(!publicJson.includes("correctChoice")); assert.ok(!publicJson.includes("Alias")); assert.ok(!publicJson.includes("/title/"));
  const privateRound = (await vault.getSetting("portal.trivia.state")).value.rounds.at(-1);
  const wrong = privateRound.choices.find(c => c.key !== privateRound.correctChoice).key;
  assert.equal((await service.recordGuess({roundId: privateRound.id, discordUserId: "10001", choice: wrong, messageId: "wrong"})).correct, false);
  const pruned = (await vault.getSetting("portal.trivia.state")).value;
  pruned.guesses = []; await vault.setSetting("portal.trivia.state", pruned);
  assert.equal((await service.recordGuess({roundId: privateRound.id, discordUserId: "10001", choice: privateRound.correctChoice, messageId: "again"})).ignored, true);
});

test("Unicode aliases, cooldowns, expiry and 48 legacy XP survive migration", async () => {
  const {service, vault} = await fixture({library: () => ({ok: true, payload: {titles: [{...title("one"), aliases: ["王のパン屋"]}]}})});
  await vault.setSetting("portal.trivia.state", {rounds: Array.from({length: 48}, (_, id) => ({id: `old${id}`, status: "cancelled"})), guesses: Array.from({length: 19}, (_, id) => ({id: String(id)})), scoreEvents: [1, 2, 3].map(id => ({id: String(id), discordUserId: "legacy", xp: 16, streak: 1, createdAt: "2026-05-07T00:00:00Z"}))});
  const started = await service.startRound({force: true, mode: "summary"});
  await service.recordGuess({roundId: started.round.id, discordUserId: "10001", content: "wrong", messageId: "first"});
  assert.equal((await service.recordGuess({roundId: started.round.id, discordUserId: "10001", content: "王のパン屋", messageId: "cooldown"})).ignored, true);
  assert.equal((await service.recordGuess({roundId: started.round.id, discordUserId: "10002", content: "王のパン屋", messageId: "win"})).correct, true);
  assert.equal((await service.leaderboard("all")).rows.find(r => r.discordUserId === "legacy").xp, 48);
  let state = (await vault.getSetting("portal.trivia.state")).value; assert.equal(state.guesses.length, 21); assert.equal(state.rounds.length, 49);
  const next = await service.startRound({force: true});
  state = (await vault.getSetting("portal.trivia.state")).value;
  state.rounds.at(-1).expiresAt = new Date(Date.now() - 1000).toISOString(); await vault.setSetting("portal.trivia.state", state);
  assert.equal((await service.recordGuess({roundId: next.round.id, discordUserId: "10003", content: "王のパン屋"})).ignored, true);
  assert.equal((await service.timeoutRound(next.round.id)).timedOut, true);
  assert.equal((await service.timeoutRound(next.round.id)).timedOut, false);
});


test("public trivia excludes mature tags, adult boolean flags and 18+ labels", async () => {
  const blocked = [{nsfw: true}, {adultContent: true}, {mature: true}, {tags: ["Mature"]}, {tags: ["18+"]}, {tags: ["Ecchi"]}];
  const {service} = await fixture({library: () => ({ok: true, payload: {titles: [...blocked.map((flags, i) => ({...title(String(i)), ...flags})), title("safe", "Safe Story")]}})});
  const started = await service.startRound({force: true}); assert.equal(started.ok, true);
  assert.equal((await service.getAdminState({includeActiveAnswer: true})).activeRound.answer, "Safe Story");
});


test("leaderboard outbox preserves period rows and receipts independently of capped acknowledgement history", async () => {
  const {vault, service} = await fixture();
  await vault.setSetting("portal.trivia.state", {scoreEvents: [1, 2, 3].map(id => ({id: String(id), discordUserId: "legacy", xp: 16, streak: 1, createdAt: "2026-05-07T00:00:00Z"})),
    deliveries: Object.fromEntries(Array.from({length: 600}, (_, id) => ["old" + id, {kind: "leaderboard", acknowledged: true, messageId: String(id)}]))});
  const key = "scheduled:all:fixture", claimed = await service.delivery(key, {kind: "leaderboard", windowName: "all", channelId: "12345"});
  assert.equal(claimed.leaderboard.rows[0].xp, 48);
  await assert.rejects(service.delivery(key, {acknowledged: true}), /accepted leaderboard/);
  const started = await service.startRound({force: true});
  const answer = (await service.getAdminState({includeActiveAnswer: true})).activeRound.answer;
  await service.recordGuess({roundId: started.round.id, discordUserId: "new", content: answer, messageId: "win"});
  const pending = (await service.getState()).leaderboardDeliveries; assert.equal(pending.length, 1); assert.equal(pending[0].leaderboard.rows[0].xp, 48);
  await service.delivery(key, {messageId: "45678"}); await service.acknowledgeLeaderboard(key); await service.delivery(key, {acknowledged: true});
  assert.equal((await service.getState()).leaderboardDeliveries.length, 0);
  assert.equal(Object.keys((await vault.getSetting("portal.trivia.state")).value.deliveries).length, 601);
});
