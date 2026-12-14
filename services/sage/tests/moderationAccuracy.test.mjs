/** @file Grounding, staff approval, Helper access and measured rollout regressions. */
import test from "node:test";
import assert from "node:assert/strict";
import {createDiscordModeration} from "../lib/discordModeration.mjs";
import {createModerationRollout} from "../lib/moderationRollout.mjs";
import {isDiscordModerator, isDiscordAiStaff, discordModerationPolicy} from "@scriptarr/access";
const target = {guildId: "10000", discordUserId: "60000", roleIds: []}, helper = {guildId: "10000", discordUserId: "80000", roleIds: ["31000"]};
const input = (id = "70000") => ({guildId: "10000", channelId: "40000", messageId: id, message: "I will hurt you tonight.", user: {discordUserId: "60000"}});
const fixture = () => {
  const now = Date.parse("2026-12-14T12:00:00Z"), jobs = new Map();
  const settings = {guildId: "10000", superuserId: "20000", appa: {adminRoleIds: ["30000"], moderation: {enabled: true, mode: "enforce", staffRoleIds: ["31000"], channelIds: ["40000"], timeoutMinutes: 10}}};
  const vault = {async getJob(id) {return structuredClone(jobs.get(id));}, async upsertJob(id, row) {jobs.set(id, structuredClone(row)); return structuredClone(row);}, async listJobs(filters) {return [...jobs.values()].filter(j => !filters.kind || j.kind === filters.kind);}};
  let decision = {verdict: "block", category: "threat", confidence: 1, evidence: "I will hurt you", policyVersion: "context-v2"};
  const options = {vault, config: {}, readSettings: async () => settings, clock: () => now, fetchMember: async () => target,
    serviceJson: async () => ({ok: true, payload: {decision, assessment: {policyVersion: "context-v2", model: "fixture", state: "ready"}}})};
  return {jobs, settings, vault, options, m: createDiscordModeration(options), decision: d => {decision = {...decision, ...d};}, now};
};
const seedGate = f => {
  f.jobs.set("appa_moderation_benchmark_context_v2", {result: {passed: true, model: "fixture", policyVersion: "context-v2", benignCount: 100, falseBenign: 0, clearCount: 50, clearDetected: 50, contextualCount: 50, falseContextual: 0, degradedCount: 0, datasetSha256: "a".repeat(64)}});
  f.jobs.set("appa_moderation_observation_context_v2", {result: {model: "fixture", policyVersion: "context-v2", assessedMessages: 100, falsePositives: 0, seen: [], startedAt: new Date(f.now - 86400001).toISOString()}});
};

test("Mod and Helper authorization does not grant unrelated AI administrator access", () => {
  const f = fixture(); assert.equal(isDiscordModerator(helper, f.settings), true); assert.equal(isDiscordAiStaff(helper, f.settings), false);
  assert.equal(isDiscordModerator({...helper, roleIds: []}, f.settings), false);
  assert.equal(isDiscordModerator({...helper, guildId: "wrong"}, f.settings), false);
  assert.equal(discordModerationPolicy({}).moderation.approvalPolicy, "staff");
});

test("staff mode and legacy automatic confirmations cannot dispatch penalties", async () => {
  const f = fixture(), {caseId} = await f.m.assess(input());
  assert.deepEqual((await f.m.plan(caseId, target)).actions, []);
  const row = f.jobs.get(caseId); row.result.confirmed = true; row.result.confirmationSource = "automatic";
  assert.deepEqual((await f.m.plan(caseId, target)).actions, []);
  await assert.rejects(f.m.claim(caseId, "remove", target), {status: 409});
});

test("Helpers approve exact previews; lost roles, stale cards and duplicate feedback are fenced", async () => {
  const f = fixture(), {caseId} = await f.m.assess(input()), revision = (await f.m.snapshot(caseId)).job.view.revision;
  const {preview} = await f.m.preview(caseId, helper, "confirm", {requestId: "p", expectedRevision: revision});
  await assert.rejects(f.m.confirm(caseId, {...helper, roleIds: []}, "confirm", {requestId: "a", expectedRevision: revision, previewId: preview.previewId}), {status: 403});
  await f.m.confirm(caseId, helper, "confirm", {requestId: "a", expectedRevision: revision, previewId: preview.previewId});
  assert.deepEqual((await f.m.plan(caseId, target)).actions, ["remove", "warning-dm"]);
  const current = (await f.m.snapshot(caseId)).job.view.revision, opts = {requestId: "feedback", expectedRevision: current, requireRequest: true};
  await assert.rejects(f.m.confirm(caseId, helper, "false-positive", {...opts, expectedRevision: revision}), {status: 409});
  const replies = await Promise.all([f.m.confirm(caseId, helper, "false-positive", opts), f.m.confirm(caseId, helper, "false-positive", opts)]);
  assert.equal(replies.filter(r => r.replayed).length, 1);
  const row = (await f.m.snapshot(caseId)).job; assert.equal(row.view.strikes, 0); assert.equal(row.result.feedback.classification, "false-positive");
  assert.equal((await f.m.rollout()).falsePositives, 1); assert.deepEqual((await f.m.plan(caseId, target)).actions, []);
});

test("ordinary ambiguity produces no case; another speaker's evidence cannot establish a violation", async () => {
  const f = fixture(); f.decision({verdict: "review", category: "ambiguous", evidence: ""});
  assert.equal((await f.m.assess({...input(), message: "S*"})).caseId, undefined);
  f.decision({verdict: "block", category: "threat", evidence: "I will hurt you"});
  const r = await f.m.assess({...input("70001"), message: "How do I report that?", context: [{content: "I will hurt you", speaker: "other"}]});
  assert.equal(r.caseId, undefined); assert.equal(r.degraded, true);
  assert.equal([...f.jobs.values()].filter(j => j.kind === "discord-moderation").every(j => j.payload.caseType === "health"), true);
});

test("limited automation requires benchmark, time, message count and no false positives", async () => {
  const f = fixture(); f.settings.appa.moderation.approvalPolicy = "limited-auto";
  const {caseId} = await f.m.assess(input()); assert.deepEqual((await f.m.plan(caseId, target)).actions, []);
  seedGate(f); assert.deepEqual((await f.m.plan(caseId, target)).actions, ["remove", "warning-dm"]);
  await assert.rejects(f.m.claim(caseId, "timeout", target), {status: 409});
  await assert.rejects(f.m.claim(caseId, "warning-public", target), {status: 409});
  f.jobs.get("appa_moderation_benchmark_context_v2").result.falseBenign = 1;
  await assert.rejects(f.m.claim(caseId, "remove", target), {status: 409});
  seedGate(f); f.jobs.get("appa_moderation_observation_context_v2").result.startedAt = new Date(f.now).toISOString();
  assert.deepEqual((await f.m.plan(caseId, target)).actions, []);
  seedGate(f); f.jobs.get("appa_moderation_observation_context_v2").result.assessedMessages = 99;
  assert.deepEqual((await f.m.plan(caseId, target)).actions, []);
});

test("observation replays are idempotent and model changes reset the observation window", async () => {
  const f = fixture(), r = createModerationRollout({vault: f.vault, clock: () => f.now});
  const a = {model: "fixture", policyVersion: "context-v2"};
  await Promise.all([r.observe("same", a), r.observe("same", a)]); assert.equal((await r.status()).assessedMessages, 1);
  await r.observe("new", {...a, model: "changed"}); assert.equal((await r.status()).assessedMessages, 1);
  assert.equal((await r.status()).model, "changed"); assert.equal((await r.status()).eligible, false);
});
