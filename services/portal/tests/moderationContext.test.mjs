/** @file Conversation context stays local to the moderated thread and forgets old text. */
import test from "node:test";
import assert from "node:assert/strict";
import {createModerationContext} from "../lib/discord/moderationContext.mjs";
import {createModerationRuntime} from "../lib/discord/moderationRuntime.mjs";
const settings = {guildId: "10000", appa: {moderation: {enabled: true, mode: "enforce", channelIds: ["40000"]}}};
const message = (id, content, user = "60000", channelId = "40000") => ({id, content, guildId: "10000", channelId, author: {id: user}, channel: {id: channelId}});

test("context includes other speakers, redacts secrets and excludes future/foreign messages", async () => {
  const read = createModerationContext({getSettings: () => settings, clock: () => 1000000});
  const p = message("70003", "S*");
  p.channel.messages = {async fetch() {return new Map([
    ["a", message("70001", "We are downloading the A titles", "61000")],
    ["b", message("70002", "token=private-value", "60000")],
    ["c", message("70004", "future")], ["d", message("70000", "private elsewhere", "60000", "50000")]
  ]);}};
  const context = await read(p);
  assert.equal(context.length, 2); assert.equal(context[0].speaker, "participant-1");
  assert.equal(context[1].speaker, "current-author"); assert.match(context[1].content, /redacted/);
  assert.equal(JSON.stringify(context).includes("private-value"), false);
  assert.deepEqual(await read(message("70005", "other channel", "60000", "50000")), []);
});

test("cache is bounded and expires, reply targets cannot cross channels", async () => {
  let now = 1000000, fetched = 0;
  const read = createModerationContext({getSettings: () => settings, clock: () => now});
  for (let i = 0; i < 15; i++) await read({...message(String(70000 + i), "a".repeat(1000)), createdTimestamp: now});
  const p = message("80000", "new"); p.reference = {messageId: "1"};
  p.fetchReference = async () => message("60000", "private reply", "60000", "50000");
  assert.equal((await read(p)).length, 8); assert.ok((await read(p)).every(r => r.content.length <= 600));
  now += 300001; p.id = "80001"; p.channel.messages = {async fetch() {fetched++; return new Map();}};
  assert.deepEqual(await read(p), []); assert.equal(fetched, 1);
});

test("review-only inputs reach chat/trivia while generated replies remain withheld", async () => {
  const runtime = createModerationRuntime({getSettings: () => settings, getDiscord: () => null,
    sage: {async moderation() {return {ok: true, payload: {decision: {verdict: "review"}}};}}});
  assert.equal((await runtime.screen(message("70000", "uncertain"))).allowed, true);
  assert.equal((await runtime.screen(message("70000", "uncertain"), "unverified reply")).allowed, false);
});
