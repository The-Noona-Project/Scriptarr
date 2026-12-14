/** @file Durable preview, staff immunity and outage grouping regression coverage. */
import test from "node:test";
import assert from "node:assert/strict";
import {createDiscordModeration} from "../lib/discordModeration.mjs";
const actor = {discordUserId: "20000", guildId: "10000", roleIds: []};
const input = {guildId: "10000", channelId: "40000", messageId: "70000", message: "I will hurt you tonight.", user: {discordUserId: "60000"}};
const fixture = () => {
  let now = Date.parse("2026-12-10T20:00:00Z"), decision = {verdict: "block", confidence: 1, category: "threat", reason: "Synthetic threat.", evidence: "I will hurt you", policyVersion: "context-v2"};
  const target = {discordUserId: "60000", guildId: "10000", roleIds: []}, jobs = new Map();
  const settings = {guildId: "10000", superuserId: "20000", appa: {adminRoleIds: ["30000"], moderation: {enabled: true, mode: "enforce", channelIds: ["40000"], reportChannelId: "50000", strikesBeforeTimeout: 3, timeoutMinutes: 10}}};
  const vault = {async getJob(id) {return structuredClone(jobs.get(id));}, async upsertJob(id, row) {jobs.set(id, structuredClone(row)); return structuredClone(row);}, async listJobs() {return [...jobs.values()].map(row => structuredClone(row));}};
  const options = {vault, config: {}, readSettings: async () => settings, clock: () => now, fetchMember: async () => target, serviceJson: async () => ({ok: true, payload: {decision}})};
  const m = createDiscordModeration(options);
  return {m, jobs, target, settings, options, time: ms => {now += ms;}, decision: d => {decision = {...decision, ...d};}};
};
const version = async (m, id) => (await m.snapshot(id)).job.view.revision;

test("outages group into one health alert, never a member case, then recover in place", async () => {
  const f = fixture(); f.decision({verdict: "review", category: "timeout", confidence: 0});
  const a = await f.m.assess(input), b = await f.m.assess({...input, messageId: "70001"});
  assert.equal(a.caseId, undefined); assert.equal(a.healthCaseId, b.healthCaseId); assert.equal(f.jobs.size, 1);
  const row = (await f.m.snapshot(a.healthCaseId)).job;
  assert.equal(row.payload.discordUserId, undefined); assert.equal(row.view.strikes, 0); assert.deepEqual(row.view.controls, []);
  await assert.rejects(f.m.preview(row.jobId, actor, "confirm", {requestId: "p", expectedRevision: row.view.revision}), {status: 409});
  f.decision({verdict: "allow", category: "safe", confidence: 1});
  await f.m.assess({...input, messageId: "70002"});
  assert.equal((await f.m.snapshot(row.jobId)).job.result.dismissed, true); assert.equal(f.jobs.size, 1);
});

test("fresh staff roles prevent automatic strike or action; explicit preview can approve", async () => {
  const f = fixture(); f.target.roleIds = ["30000"];
  const {caseId} = await f.m.assess(input);
  assert.deepEqual((await f.m.plan(caseId, f.target)).actions, []);
  assert.equal((await f.m.snapshot(caseId)).job.result.confirmed, false);
  await assert.rejects(f.m.claim(caseId, "remove", f.target), {status: 409});
  const expectedRevision = await version(f.m, caseId);
  const {preview} = await f.m.preview(caseId, actor, "confirm", {requestId: "preview", expectedRevision});
  assert.deepEqual(preview.actions, ["remove", "warning-dm"]);
  const opts = {requireRequest: true, requestId: "click", previewId: preview.previewId, expectedRevision};
  const results = await Promise.all([f.m.confirm(caseId, actor, "confirm", opts), f.m.confirm(caseId, actor, "confirm", opts)]);
  assert.equal(results.filter(r => r.replayed).length, 1);
  assert.equal((await f.m.plan(caseId, f.target)).strikes, 1);
  await assert.rejects(f.m.confirm(caseId, actor, "dismiss", opts), {status: 409});
  const restarted = createDiscordModeration({...f.options, vault: {...f.options.vault}});
  assert.equal((await restarted.confirm(caseId, actor, "confirm", opts)).replayed, true);
});

test("case, policy, role changes and expiry fence previews and web bypasses", async () => {
  for (const change of ["roles", "policy", "expiry", "case"]) {
    const f = fixture(); f.decision({verdict: "review", category: "threat", confidence: 0.5});
    const {caseId} = await f.m.assess(input), expectedRevision = await version(f.m, caseId);
    const {preview} = await f.m.preview(caseId, actor, "confirm", {requestId: "p", expectedRevision});
    assert.equal((await f.m.snapshot(caseId)).job.result.confirmed, false);
    await assert.rejects(f.m.confirm(caseId, actor, "confirm", {requireRequest: true, requestId: "no-preview", expectedRevision}), {status: 409});
    if (change === "roles") f.target.roleIds = ["30000"];
    if (change === "policy") f.settings.appa.moderation.timeoutMinutes = 11;
    if (change === "expiry") f.time(300001);
    if (change === "case") await f.m.confirm(caseId, actor, "dismiss", {requireRequest: true, expectedRevision, requestId: "dismiss"});
    await assert.rejects(f.m.confirm(caseId, actor, "confirm", {requireRequest: true, requestId: "apply", expectedRevision, previewId: preview.previewId}), {status: 409});
  }
});

test("owner protection uses current identity, failed receipts remain truthful and undos are separate", async () => {
  const f = fixture(); f.settings.superuserId = "60000"; const {caseId} = await f.m.assess(input);
  assert.deepEqual((await f.m.plan(caseId, f.target)).actions, []);
  await assert.rejects(f.m.confirm(caseId, {...actor, discordUserId: "80000"}, "dismiss"), {status: 403});
  const expectedRevision = await version(f.m, caseId), {preview} = await f.m.preview(caseId, f.target, "confirm", {requestId: "p", expectedRevision});
  await f.m.confirm(caseId, f.target, "confirm", {requireRequest: true, requestId: "apply", expectedRevision, previewId: preview.previewId});
  await f.m.plan(caseId, f.target); await f.m.claim(caseId, "warning-dm", f.target);
  await f.m.receipt(caseId, "warning-dm", {phase: "failed", reason: "Member DMs are closed."});
  const dismissed = await f.m.confirm(caseId, f.target, "undo-strike", {requireRequest: true, requestId: "undo", expectedRevision: await version(f.m, caseId)});
  assert.match(dismissed.outcome, /failed.*DMs are closed/); assert.equal(dismissed.job.view.strikes, 0);
  await assert.rejects(f.m.confirm(caseId, f.target, "untimeout"), {status: 409});
});

test("a queued staff approval cannot adopt a longer timeout or changed target roles", async () => {
  for (const change of ["policy", "roles"]) {
    const f = fixture(); f.decision({verdict: "review", category: "threat", confidence: 0.5});
    const {caseId} = await f.m.assess(input), expectedRevision = await version(f.m, caseId);
    const {preview} = await f.m.preview(caseId, actor, "timeout", {requestId: "p", expectedRevision});
    assert.equal(preview.timeoutMinutes, 10);
    await f.m.confirm(caseId, actor, "timeout", {requireRequest: true, requestId: "apply", expectedRevision, previewId: preview.previewId});
    if (change === "policy") f.settings.appa.moderation.timeoutMinutes = 60;
    else f.target.roleIds = ["30000"];
    assert.deepEqual((await f.m.plan(caseId, f.target)).actions, []);
    await assert.rejects(f.m.claim(caseId, "timeout", f.target), {status: 409});
    const current = (await f.m.snapshot(caseId)).job;
    assert.match(current.result.executionBlocked, /preview/i); assert.ok(current.view.controls.includes("confirm"));
  }
});

test("a detected source edit remains fenced through restart and can receive a fresh assessment", async () => {
  const f = fixture(), {caseId} = await f.m.assess(input);
  await f.m.plan(caseId, f.target); await f.m.sourceChanged(caseId);
  const restarted = createDiscordModeration({...f.options, vault: {...f.options.vault}});
  assert.deepEqual((await restarted.plan(caseId, f.target)).actions, []);
  assert.deepEqual((await restarted.snapshot(caseId)).job.view.controls, []);
  await assert.rejects(restarted.claim(caseId, "warning-public", f.target), {status: 409});
  const next = await restarted.assess(input); assert.notEqual(next.caseId, caseId);
});

test("superseding a case still permits verified removal of its Appa-owned timeout", async () => {
  const f = fixture(), {caseId} = await f.m.assess(input), expectedRevision = await version(f.m, caseId);
  const {preview} = await f.m.preview(caseId, actor, "timeout", {requestId: "p", expectedRevision});
  await f.m.confirm(caseId, actor, "timeout", {requestId: "apply", requireRequest: true, expectedRevision, previewId: preview.previewId});
  await f.m.claim(caseId, "timeout", f.target); await f.m.receipt(caseId, "timeout", {phase: "accepted", timeoutUntil: Date.parse("2026-12-10T20:10:00Z")});
  await f.m.assess({...input, message: "Edited source"});
  await f.m.confirm(caseId, actor, "untimeout", {requestId: "reverse", requireRequest: true, expectedRevision: await version(f.m, caseId)});
  assert.deepEqual((await f.m.plan(caseId, f.target)).actions, ["untimeout"]);
  assert.equal((await f.m.claim(caseId, "untimeout", f.target)).claimed, true);
});
