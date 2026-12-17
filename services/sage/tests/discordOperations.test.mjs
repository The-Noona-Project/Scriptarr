/** @file Regressions for authoritative, private, model-independent Discord operations. */
import test from "node:test";
import assert from "node:assert/strict";
import {createDiscordOperations} from "../lib/discordOperations.mjs";
import {createNoonaChatService} from "../lib/noonaChatService.mjs";
import {createAppaChatService} from "../lib/appaChatService.mjs";
import {discordChatFallback, cleanDiscordChatReply} from "../lib/discordChatFallback.mjs";
import {createNoonaChatRoute} from "../lib/noonaChatRoute.mjs";

const settings = {guildId: "guild", superuserId: "owner", appa: {adminRoleIds: ["admin", "mod"], adminMentionChannelIds: ["staff"], moderation: {staffRoleIds: ["mod", "helper"]}}};
const payload = (role = "helper", message = "are you able to tell me what is currently downloading?") => ({message, guildId: "guild", channelId: "staff",
  user: {discordUserId: "reader", roleIds: [role]}, operationalAccess: {memberVerified: true, staffChannelVerified: true}});
const fixture = (options = {}) => {
  let now = Date.parse("2026-12-16T16:00:00Z"), fail = false;
  const calls = [], writes = [];
  const task = {taskId: "t", titleId: "title", titleName: "Example", status: "running", updatedAt: new Date(now).toISOString(), requestType: "Manga",
    details: {pipeline: {phase: "converting", workerId: "pc"}, ingestCompletedChapters: 8, ingestTotalChapters: 20}};
  const vaultClient = {
    ravenIngest: async (method, path) => {calls.push([method, path]); if (fail) throw Error("offline"); return {status: 200, payload: {workers: [{workerId: "pc", displayName: "PAXTOPIA", ready: true, activeJobs: 2, capacity: 2, configuredCapacity: 3}], control: {downloadCapacity: 2, guard: {active: true, reason: "storage-pressure:core"}}}};},
    listJobs: async () => {calls.push(["GET", "jobs"]); if (fail) throw Error("offline"); return [{jobId: "run", status: "running"}];},
    getSetting: async () => {if (fail) throw Error("offline"); return {value: {activeTitleDownloads: 4}};},
    getUserByDiscordId: async () => ({permissions: ["use_noona_chat"]}),
    upsertDiscordUser: async value => writes.push(value), setSetting: async value => writes.push(value)
  };
  const serviceJson = async (_base, path, request = {}) => {
    calls.push([request.method || "GET", path]);
    if (fail) throw Error("offline");
    if (path === "/v1/downloads/tasks") return {ok: true, payload: [task], status: 200};
    if (path.includes("bulk-runs/")) return {ok: true, status: 200, payload: {runId: "run", status: "running", filters: {titlePrefix: "B"}, counts: {completedTitleTaskCount: 230, queuedCount: 507, failedTitleTaskCount: 0, missingTitleTaskCount: 0, skippedAdultContentCount: 21}}};
    throw Error("Unexpected route: " + path);
  };
  const dependencies = {config: {ravenBaseUrl: "raven"}, vaultClient, serviceJson, clock: () => now, ...options};
  const operations = createDiscordOperations(dependencies);
  return {operations, dependencies, calls, writes, task, advance: n => {now += n;}, fail: () => {fail = true;}};
};

test("both personas answer the exact question from the same authoritative snapshot without model calls or writes", async () => {
  const f = fixture(), input = payload();
  const common = {...f.dependencies, operations: f.operations, readPortalDiscordSettings: async () => settings};
  const noona = createNoonaChatService(common), appa = createAppaChatService(common);
  const [a, b] = await Promise.all([noona.handlePortalMention(input), appa.handlePortalAdminMention(input)]);
  assert.equal(a.ok, true); assert.equal(b.ok, true);
  assert.deepEqual(a.operationalReport, b.operationalReport);
  assert.match(a.reply, /Example/); assert.match(a.reply, /PAXTOPIA/); assert.match(a.reply, /8\/20 chapters/);
  assert.match(a.reply, /230\/507 completed/); assert.match(a.reply, /21 adult-policy skips/);
  assert.match(a.reply, /2 effective \/ 4 requested/); assert.match(a.reply, /storage-pressure/);
  assert.match(a.reply, /ETA measuring/);
  assert.equal(f.calls.filter(([, path]) => path === "/v1/downloads/tasks").length, 1);
  assert.equal(f.calls.every(([method, path]) => method === "GET" && !/library|api\/chat/.test(path)), true);
  assert.deepEqual(f.writes, []);
  assert.equal(a.memory, undefined); assert.equal(a.readContext, undefined);
});

for (const role of ["admin", "mod", "helper"]) test(`${role} may read without changing account role`, async () => {
  const f = fixture(); assert.equal((await f.operations.handle(payload(role), settings)).ok, true); assert.deepEqual(f.writes, []);
});

test("owner works without a role; unknown members, wrong guild, absent verification, and public channels fail closed", async () => {
  const f = fixture();
  const owner = payload("none"); owner.user.discordUserId = "owner";
  assert.equal((await f.operations.handle(owner, settings)).ok, true);
  for (const p of [payload("reader"), {...payload(), guildId: "other"}, {...payload(), operationalAccess: {}}]) {
    assert.equal((await f.operations.handle(p, settings)).status, 403);
  }
  const p = {...payload(), channelId: "public"};
  const denied = await f.operations.handle(p, settings);
  assert.equal(denied.operationalReport, undefined); assert.match(denied.reply, /staff channel/);
});

test("verified DMs work and follow-ups remain scoped, expiring and role checked", async () => {
  const f = fixture(), p = {...payload(), channelId: "dm", operationalAccess: {memberVerified: true, isDirectMessage: true}};
  await f.operations.handle(p, settings);
  assert.equal((await f.operations.handle({...p, message: "and now?"}, settings)).operational, true);
  assert.equal(await f.operations.handle({...p, message: "and now?", channelId: "other"}, settings), null);
  assert.equal((await f.operations.handle({...p, message: "and now?", user: {...p.user, roleIds: []}}, settings)).status, 403);
  assert.equal(await f.operations.handle({...p, message: "and now?"}, settings), null);
  await f.operations.handle(p, settings); f.advance(300001);
  assert.equal(await f.operations.handle({...p, message: "and now?"}, settings), null);
});

test("partial failures are marked stale then unavailable, never a fabricated empty queue", async () => {
  const f = fixture(); await f.operations.handle(payload(), settings); f.advance(5001); f.fail();
  const stale = await f.operations.handle(payload(), settings);
  assert.equal(stale.operationalReport.sources.tasks.state, "stale"); assert.match(stale.reply, /Example/);
  f.advance(60001); const absent = await f.operations.handle(payload(), settings);
  assert.equal(absent.operationalReport.counts, null); assert.match(absent.reply, /can’t confirm whether the queue is empty/);
  assert.doesNotMatch(absent.reply, /No active title/);
});

test("empty successful results are explicitly distinguished from failures", async () => {
  const f = fixture();
  const operations = createDiscordOperations({...f.dependencies, vaultClient: {...f.dependencies.vaultClient,
    ravenIngest: async () => ({status: 200, payload: {workers: []}})}, serviceJson: async () => ({ok: true, status: 200, payload: []})});
  const result = await operations.handle(payload(), settings);
  assert.equal(result.operationalReport.counts.downloading, 0); assert.match(result.reply, /No active title work/);
});

test("a hung read respects the overall deadline and repeated failed requests do not claim success", async () => {
  const f = fixture({deadlineMs: 15});
  const operations = createDiscordOperations({...f.dependencies, serviceJson: () => new Promise(() => {})});
  const started = Date.now(), result = await operations.handle(payload(), settings);
  assert.ok(Date.now() - started < 1000); assert.equal(result.operationalReport.sources.tasks.state, "unavailable");
});

test("requests for mutations stay read-only and never become AI proposals", async () => {
  const f = fixture(); const result = await f.operations.handle(payload("mod", "resume the downloads and retry failures"), settings);
  assert.match(result.reply, /Read-only report/); assert.equal(f.calls.every(([method]) => method === "GET"), true);
});

test("failure breakdown counts every task and admits only matching worker evidence, never raw errors", async () => {
  const f = fixture();
  const tasks = Array.from({length: 17}, (_, i) => ({taskId: "d"+i, titleName: "Book "+i, status: "failed",
    failureCode: "source_lookup_failed", message: "Raven VPN binary probe timed out; secret diagnostic"}));
  const conversion = {...f.task, status: "failed", failureCode: "source_lookup_failed", startedAt: "2026-12-16T15:50:00Z"};
  tasks.push(conversion, {...tasks[0], taskId:"retry", status:"queued", bulkRetryAttempt:{cumulativeAttempt:2}});
  const job = {spec: {owner: {downloadTaskId:"t", titleId:"title"}}, status:"failed", finishedAt:"2026-12-16T15:59:00Z",
    error: {code:"artifact_upload_failed", message:"Worker artifact_upload failed (Rejected, HTTP 502) private text"}};
  const ops = createDiscordOperations({...f.dependencies,
    serviceJson: async (base, path, opt) => path.endsWith("/tasks") ? {ok:true, payload:tasks} : f.dependencies.serviceJson(base,path,opt),
    vaultClient: {...f.dependencies.vaultClient, ravenIngest: async (method,path) =>
      path.startsWith("/jobs?") ? {status:200,payload:[job]} : f.dependencies.vaultClient.ravenIngest(method,path)}});
  const report = await ops.getSnapshot();
  assert.equal(report.counts.unresolvedFailures,18);
  assert.equal(report.failures.length,18);
  assert.deepEqual(report.failureGroups.map(g => g.count),[17,1]);
  assert.match(report.failureGroups[0].reason,/VPN/);
  assert.match(report.failureGroups[1].reason,/HTTP 502/);
  assert.deepEqual(report.retries,{queued:1,running:0});
  assert.doesNotMatch(JSON.stringify(report),/secret diagnostic|private text|source_lookup_failed/);
  for (const change of [() => {job.finishedAt = "2026-12-15T15:59:00Z";},
    () => {job.spec.owner.attemptId = "previous";}, () => {job.spec.owner.downloadTaskId = "other";}]) {
    change(); f.advance(5001);
    assert.doesNotMatch(JSON.stringify(await ops.getSnapshot()),/HTTP 502/);
  }
});

test("reports discard secrets, source URLs, leases and paths", async () => {
  const f = fixture(); f.task.titleName = "Example @everyone https://private.test/x";
  f.task.details.leaseToken = "never-display"; f.task.details.path = "/data/private";
  const result = await f.operations.handle(payload(), settings);
  assert.doesNotMatch(JSON.stringify(result), /never-display|private\.test|\/data\/private|@everyone/);
});

test("superseded local failures do not override durable bulk outcome counts", async () => {
  const f = fixture();
  const task = f.task;
  const operations = createDiscordOperations({...f.dependencies, serviceJson: async (base, path, options) => path.endsWith("/tasks")
    ? {ok: true, status: 200, payload: [{...task, taskId: "old", status: "failed", updatedAt: "2026-12-15T00:00:00Z"}, task]}
    : f.dependencies.serviceJson(base, path, options)});
  assert.equal((await operations.handle(payload(), settings)).operationalReport.counts.unresolvedFailures, 0);
});

test("Appa general chat fails closed without configured authorization and cannot promote a user", async () => {
  const f = fixture(), appa = createAppaChatService({...f.dependencies, readPortalDiscordSettings: async () => ({guildId: "guild"})});
  assert.equal((await appa.handlePortalAdminMention(payload("helper", "hello"))).status, 403);
  assert.deepEqual(f.writes, []);
});

test("fallback distinguishes disabled, readiness, generation timeout and generation failure", () => {
  for (const [payload, reason] of [[{disabled: true}, "disabled"], [{error: "LocalAI probe failed."}, "readiness-failed"],
    [{error: "generation timed out"}, "generation-timeout"], [{error: "malformed output"}, "generation-failed"]]) {
    const result = discordChatFallback({payload}, "Appa"); assert.equal(result.reason, reason);
    assert.doesNotMatch(result.reply, /LocalAI is unavailable|malformed output/);
  }
});

test("generated presentation cleanup removes prefixes and character notes without altering chapter facts", () => {
  assert.equal(cleanDiscordChatReply("Noona: Noona: Example has 42 ready chapters. (26 characters)"), "Example has 42 ready chapters.");
  assert.equal(cleanDiscordChatReply("Appa: Ready. Let me know if you have any questions."), "Ready.");
});

test("the actual Noona route answers operations without classifier calls or tuning-counter writes", async () => {
  const f = fixture(); let result;
  const route = createNoonaChatRoute({operations: f.operations, readSettings: async () => settings,
    chat: {handlePortalMention: () => {throw Error("No model chat");}}, moderation: {assess: () => {throw Error("No assessment or counters");}}});
  const res = {status(code) {assert.equal(code, 200); return this;}, json(value) {result = value;}};
  await route({body: payload()}, res); assert.equal(result.operational, true); assert.deepEqual(f.writes, []);
});

test("ordinary generated chat retains input and output moderation", async () => {
  const f = fixture(), directions = [];
  const route = createNoonaChatRoute({operations: f.operations, readSettings: async () => settings,
    chat: {handlePortalMention: async () => ({ok: true, reply: "Hello!"})},
    moderation: {assess: async p => {directions.push(p.direction || "input"); return {decision: {verdict: "allow"}};}}});
  await route({body: payload("helper", "hello")}, {status() {return this;}, json() {}});
  assert.deepEqual(directions, ["input", "output"]);
});
