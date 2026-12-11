/** @file Moderation staff card and fail-open human / fail-closed AI boundaries. */
import test from "node:test";
import assert from "node:assert/strict";
import {moderationCard, moderationPreview, moderationActionOutcome} from "../lib/discord/moderationCards.mjs";
import {createModerationRuntime} from "../lib/discord/moderationRuntime.mjs";
const id = "appa_case_" + "a".repeat(40), revision = "a".repeat(12);
const settings = {guildId: "10000", appa: {moderation: {enabled: true, mode: "enforce", reportChannelId: "50000", channelIds: ["40000"]}}};
test("unavailable and dismissed cards never offer penalties; previews fit Discord identifiers", () => {
  const job = {jobId: id, payload: {}, result: {dismissed: true, decision: {reason: "Local checks unavailable."}}, view: {health: true, revision, controls: []}};
  const card = moderationCard(job, settings);
  assert.equal(card.components.flatMap(r => r.components).some(b => /confirm|timeout|strike/.test(b.custom_id)), false);
  assert.match(JSON.stringify(card), /No deletion, warning, or timeout recorded/);
  const preview = moderationPreview(id, {action: "confirm", previewId: "pv_" + "a".repeat(24), actions: ["remove", "warning-dm", "timeout"], timeoutMinutes: 10, strikes: 3});
  assert.match(preview.content, /10 minutes/);
  for (const b of preview.components[0].components) assert.ok(b.custom_id.length <= 100);
});
test("receipts distinguish permission errors, closed DMs and uncertain actions", () => {
  const text = moderationActionOutcome({payload: {direction: "input"}, result: {mode: "enforce", actions: {remove: {phase: "failed", reason: "Missing permission"}, "warning-dm": {phase: "failed", reason: "DMs closed"}, timeout: {phase: "ambiguous"}}}}, "confirm");
  assert.match(text, /failed.*Missing permission/); assert.match(text, /failed.*DMs closed/); assert.match(text, /awaiting reconciliation/); assert.equal(text.includes("confirmed"), false);
});
test("broker outage preserves human input while withholding unverified AI replies", async () => {
  const runtime = createModerationRuntime({sage: {async moderation() {throw Error("offline");}}, getSettings: () => settings, getDiscord: () => null});
  const message = {guildId: "10000", channelId: "40000", id: "70000", content: "hello", author: {id: "60000"}};
  assert.equal((await runtime.screen(message)).allowed, true);
  assert.equal((await runtime.screen(message, "unchecked generated reply")).allowed, false);
});
test("edited source is fenced before automatic planning or sending", async () => {
  const calls = [], job = {jobId: id, createdAt: "2026-12-10T00:00:00Z", payload: {guildId: "10000", channelId: "40000", messageId: "70000"}, result: {actions: {report: {phase: "accepted"}}}};
  const guild = {id: "10000", roles: {everyone: {}}, channels: {async fetch() {return {messages: {async fetch() {return {editedTimestamp: Date.parse("2026-12-10T01:00:00Z")};}}};}}};
  const channel = {guild, permissionsFor: () => ({has: () => false})};
  const runtime = createModerationRuntime({getSettings: () => settings, getDiscord: () => ({client: {isReady: () => true, channels: {async fetch() {return channel;}}, guilds: {async fetch() {return guild;}}}}), sage: {async moderation(action) {calls.push(action); return {ok: true, payload: action === "pending" ? {cases: [job]} : {job}};}}});
  await runtime.reconcile(); assert.equal(calls.includes("plan"), false); assert.equal(calls.includes("claim"), false);
});

test("a source edit during removal stops the remaining warning and timeout actions", async () => {
  let reads = 0, effects = 0;
  const job = {jobId: id, createdAt: "2026-12-10T00:00:00Z", payload: {guildId: "10000", channelId: "40000", messageId: "70000", discordUserId: "60000"}, result: {actions: {report: {phase: "accepted"}}}};
  const member = {id: "60000", roles: {cache: new Map()}, moderatable: true, async timeout() {effects++; return {};}};
  const channel = {permissionsFor: () => ({has: () => false}), messages: {async fetch() {return {editedTimestamp: reads++ ? Date.parse("2026-12-10T01:00:00Z") : 0};}}};
  const guild = {id: "10000", roles: {everyone: {}}, channels: {async fetch() {return channel;}}, members: {async fetch() {return member;}}}; channel.guild = guild;
  const runtime = createModerationRuntime({getSettings: () => settings, getDiscord: () => ({client: {isReady: () => true, channels: {async fetch() {return channel;}}, guilds: {async fetch() {return guild;}}}, async sendChannelMessage() {effects++; return {};}}), sage: {async moderation(action) {return {ok: true, payload: action === "pending" ? {cases: [job]} : action === "claim" ? {claimed: true} : action === "plan" ? {job, actions: ["remove", "warning-public", "timeout"], timeoutMinutes: 10} : {job}};}}});
  await runtime.reconcile(); assert.equal(effects, 0);
});
