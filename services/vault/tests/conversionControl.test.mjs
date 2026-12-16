import assert from "node:assert/strict";
import {test} from "node:test";
import {createConversionJobs, createMemoryConversionRepository} from "../lib/conversionJobs.mjs";
import {conversionPressure, hasConversionTelemetryCoverage} from "../lib/conversionTelemetry.mjs";
import {summarizePublications} from "../lib/conversionPublicationMetrics.mjs";

const capabilities = n => ({format: "webp", profileVersion: 1, selfTestPassed: true, chapterConcurrency: n});
const claim = (workerId, claimId, n = 4) => ({workerId, instanceId: workerId + "-instance", claimId, leaseToken: "T".repeat(40) + claimId, capabilities: capabilities(n)});
const spec = (n = 0) => ({input: {titleId: "title-" + n, chapterId: "chapter-" + n, sourceFingerprint: {sha256: "a".repeat(64), size: 123}, sourcePageCount: 2, archiveName: "chapter.cbz", entries: ["001.png", "002.png"]}});
const artifact = {sha256: "b".repeat(64), manifestSha256: "c".repeat(64), size: 456, pageCount: 2, segmentCount: 2};
const fixture = () => {
  let clock = Date.parse("2026-12-15T00:00:00Z"), serial = 0;
  const repository = createMemoryConversionRepository({now: () => clock}), store = createConversionJobs({repository, managedCapacity: true, now: () => clock, publishChapter: async (_tx, _job, chapter) => chapter});
  const telemetry = async (overrides = {}) => {
    clock++; const roles = (await store.getConversionPool()).control.hostRoles;
    for (const hostId of Object.keys(roles)) await store.recordConversionTelemetry({hostId, bootId: "fixture", sequence: ++serial, sampledAt: new Date(clock).toISOString(), metrics: {cpuPercent: 10, availableMemoryBytes: 16 * 1024 ** 3, ioWaitPercent: 1, workerMemoryRatio: .2, ...overrides[hostId]}});
  };
  return {repository, store, telemetry, advance: n => {clock += n;}, time: () => clock,
    plan: async (capacity, workerLimits, hostRoles = {}) => store.applyConversionPlan({capacity, workerLimits, hostRoles: {core: "storage", ...Object.fromEntries(Object.keys(workerLimits).map(id => [id, "worker"])), ...hostRoles}, requestId: "plan-" + ++serial, expectedRevision: (await store.getConversionPool()).control.revision}),
    action: async body => store.controlConversionWorker({...body, requestId: body.requestId || "action-" + ++serial, expectedRevision: body.expectedRevision ?? (await store.getConversionPool()).control.revision}),
    heartbeat: async (workerId, n = 4) => store.heartbeatConversionWorker({workerId, instanceId: workerId + "-instance", capabilities: capabilities(n)})};
};

test("managed startup waits for a plan and status GETs never seed or alter control state", async () => {
  const f = fixture(); await f.store.createConversionJob(spec());
  assert.equal(await f.store.claimConversionJob(claim("ai", "waiting")), null);
  const before = structuredClone([...f.repository.controls]);
  for (let i = 0; i < 5; i++) assert.equal((await f.store.getConversionPool()).capacity, 0);
  assert.deepEqual([...f.repository.controls], before);
  await f.plan(4, {ai: 2, pc: 2});
  assert.ok(await f.store.claimConversionJob(claim("ai", "started")));
});

test("independent source capacity is explicit, rollback-safe and cannot bypass an active guard", async () => {
  const f = fixture(); await f.plan(6, {ai: 3, pc: 3});
  await f.heartbeat("ai", 3); await f.heartbeat("pc", 3); await f.telemetry();
  assert.equal((await f.store.getConversionPool()).control.downloadCapacity, 2);
  await f.action({action: "admit", capacity: 6, workerLimits: {ai: 3, pc: 3}, downloadCapacity: 4, downloadPerTypeLimit: 4});
  assert.equal((await f.store.getConversionPool()).control.downloadCapacity, 4);
  await assert.rejects(f.action({action: "validate"}), /observation|thirty|30/i);
  const p = f.repository.controls.get("pool"); p.guard = {active: true, reason: "storage-pressure:core", at: new Date(f.time()).toISOString(), healthySince: null};
  f.repository.controls.set("pool", p);
  await assert.rejects(f.action({action: "admit", capacity: 6, workerLimits: {ai: 3, pc: 3}, downloadCapacity: 4}), /safety reduction/i);
  assert.equal((await f.store.getConversionPool()).control.guard.active, true);
});

for (const [capacity, limits] of [[6, {ai: 3, pc: 3}], [7, {ai: 4, pc: 3}], [8, {ai: 4, pc: 4}]]) test(`${capacity} global lanes enforce independent quotas under concurrent claims`, async () => {
  const f = fixture(); await f.plan(capacity, limits);
  assert.equal((await f.store.getConversionPool()).capacity, 4, "A new managed plan cannot skip the safe baseline.");
  for (const worker of Object.keys(limits)) await f.heartbeat(worker);
  await f.telemetry(); await f.action({action: "admit", capacity, workerLimits: limits});
  for (let i = 0; i < 18; i++) await f.store.createConversionJob(spec(i));
  const inputs = Object.keys(limits).flatMap(w => Array.from({length: 9}, (_, i) => claim(w, w + i)));
  const replies = await Promise.all(inputs.map(c => f.store.claimConversionJob(c)));
  assert.equal(replies.filter(Boolean).length, capacity);
  for (const [worker, count] of Object.entries(limits)) assert.equal(replies.filter(r => r?.lease.workerId === worker).length, count);
  const saved = replies.find(Boolean); await f.telemetry(); await f.action({action: "admit", capacity: 4, workerLimits: {ai: 2, pc: 2}});
  assert.equal((await f.store.getConversionPool()).activeJobs, capacity);
  assert.equal(await f.store.claimConversionJob(claim("ai", "extra")), null);
  assert.deepEqual(await f.store.getConversionJob(saved.job.jobId), saved.job);
  const replayIndex = replies.findIndex(Boolean);
  assert.deepEqual(await f.store.claimConversionJob(inputs[replayIndex]), replies[replayIndex]);
  const restarted = createConversionJobs({repository: f.repository, capacity: 1});
  assert.equal((await restarted.getConversionPool()).capacity, 4);
});

test("drain is durable, rejects new claims, allows exact replay, and waits for publication", async () => {
  const f = fixture(); await f.plan(4, {ai: 2, pc: 2});
  const job = await f.store.createConversionJob(spec()), request = claim("pc", "one"), leased = await f.store.claimConversionJob(request);
  await f.store.createConversionJob(spec(1));
  const drain = {action: "drain", workerId: "pc", requestId: "drain-1", expectedRevision: 1};
  const receipt = await f.store.controlConversionWorker(drain);
  await f.heartbeat("pc");
  assert.equal((await f.store.getConversionPool()).workers.find(w => w.workerId === "pc").state, "draining");
  assert.equal(await f.store.claimConversionJob(claim("pc", "new")), null);
  assert.deepEqual(await f.store.claimConversionJob(request), leased);
  assert.deepEqual(await f.store.controlConversionWorker(drain), receipt);
  await assert.rejects(f.action({action: "resume", workerId: "pc", drainId: "stale"}), e => e.status === 409);
  await f.store.submitConversionJob(job.jobId, {...request, epoch: leased.lease.epoch, artifact});
  assert.equal((await f.store.getConversionPool()).workers.find(w => w.workerId === "pc").state, "draining");
  const fence = {epoch: leased.lease.epoch, artifactSha256: artifact.sha256}; await f.store.publishConversionJob(job.jobId, fence);
  assert.equal((await f.store.getConversionPool()).workers.find(w => w.workerId === "pc").state, "draining");
  await f.store.completeConversionJob(job.jobId, {...fence, chapter: {id: "chapter-0", ingestStatus: "ready"}});
  assert.equal((await f.store.getConversionPool()).workers.find(w => w.workerId === "pc").state, "drained");
  await f.action({action: "resume", workerId: "pc", drainId: "drain-1", instanceId: "pc-instance"});
  assert.ok(await f.store.claimConversionJob(claim("pc", "after")));
  assert.equal((await f.store.getConversionTitleWorker("title-0")).workerId, "pc");
});

test("stale/conflicting operations cannot clear drains or increase actual process capacity", async () => {
  const f = fixture(); await f.plan(4, {ai: 2, pc: 2}); await f.plan(6, {ai: 3, pc: 3});
  await f.heartbeat("ai", 2); await f.heartbeat("pc", 3); await f.telemetry();
  await assert.rejects(f.action({action: "admit", capacity: 6, workerLimits: {ai: 3, pc: 3}}), /not ready/);
  await f.heartbeat("ai", 3);
  await f.telemetry(); await f.action({action: "admit", capacity: 6, workerLimits: {ai: 3, pc: 3}, downloadPerTypeLimit: 3});
  const before = (await f.store.getConversionPool()).control;
  await f.action({action: "drain", workerId: "pc", requestId: "owned-drain"});
  await assert.rejects(f.action({action: "admit", capacity: 6, workerLimits: {ai: 3, pc: 3}, expectedRevision: before.revision}), e => e.status === 409);
  await assert.rejects(f.action({action: "drain", workerId: "ai", requestId: "owned-drain"}), e => e.status === 409);
  assert.equal((await f.store.getConversionPool()).control.drains.pc.id, "owned-drain");
});

test("sustained host pressure rolls back admissions, retains drains, and requires healthy owner acknowledgement", async () => {
  const f = fixture(), roles = {pc: "desktop", ai: "worker", core: "storage"};
  await f.plan(4, {ai: 2, pc: 2}, roles); await f.plan(6, {ai: 3, pc: 3}, roles);
  await f.heartbeat("ai", 3); await f.heartbeat("pc", 3);
  const sample = async cpu => {await f.telemetry({pc: {cpuPercent: cpu}}); return f.store.evaluateConversionSafety();};
  await sample(10);
  await f.telemetry(); await f.action({action: "admit", capacity: 6, workerLimits: {ai: 3, pc: 3}, downloadPerTypeLimit: 3});
  await f.action({action: "drain", workerId: "ai", requestId: "maintenance-keep"});
  for (let i = 0; i <= 10; i++) { f.advance(30000); await sample(80); }
  const p = (await f.store.getConversionPool()).control;
  assert.equal(p.capacity, 4); assert.deepEqual(p.workerLimits, {ai: 2, pc: 2}); assert.equal(p.downloadPerTypeLimit, 2);
  assert.equal(p.guard.reason, "host-cpu-pressure:pc"); assert.equal(p.drains.ai.id, "maintenance-keep");
  await assert.rejects(f.action({action: "admit", capacity: 6, workerLimits: {ai: 3, pc: 3}}), /safety/);
  await assert.rejects(f.action({action: "acknowledge"}), /Ten healthy/);
  for (let i = 0; i < 34; i++) { f.advance(30000); await sample(10); }
  await f.action({action: "acknowledge"});
  assert.equal((await f.store.getConversionPool()).capacity, 4, "Acknowledgement never ramps up automatically.");
  for (let i = 0; i < 11; i++) {f.advance(30000); await sample(90);}
  assert(Date.parse((await f.store.getConversionPool()).control.guard.at) > Date.parse(p.guard.at), "A new pressure incident gets its own occurrence time.");
});

test("telemetry rejects replay and content fields; missing telemetry withholds additional admission", async () => {
  const f = fixture(); await f.plan(4, {ai: 2, pc: 2}, {pc: "desktop"});
  const body = {hostId: "pc", bootId: "boot", sequence: 1, sampledAt: new Date(f.time()).toISOString(), metrics: {cpuPercent: 20, availableMemoryBytes: 16 * 1024 ** 3, workerMemoryRatio: .3}};
  await f.store.recordConversionTelemetry(body);
  await assert.rejects(f.store.recordConversionTelemetry(body), e => e.status === 409);
  f.advance(1000);
  await assert.rejects(f.store.recordConversionTelemetry({...body, sequence: 2, sampledAt: new Date(f.time()).toISOString(), metrics: {windowTitle: "private"}}), e => e.status === 400);
  await f.plan(6, {ai: 3, pc: 3}, {pc: "desktop"}); await f.heartbeat("ai", 3); await f.heartbeat("pc", 3);
  await f.telemetry(); await f.action({action: "admit", capacity: 6, workerLimits: {ai: 3, pc: 3}});
  f.advance(91000); await f.store.evaluateConversionSafety();
  assert.equal((await f.store.getConversionPool()).capacity, 4);
  assert.match((await f.store.getConversionPool()).control.guard.reason, /^telemetry-unavailable:/);
});

test("published-page throughput counts one durable completion and late timings cannot change fences or timestamps", async () => {
  const f = fixture(); await f.plan(4, {ai: 2, pc: 2});
  const job = await f.store.createConversionJob(spec()), request = claim("ai", "metrics"), leased = await f.store.claimConversionJob(request);
  const proof = {...request, epoch: leased.lease.epoch};
  f.advance(1000); await f.store.submitConversionJob(job.jobId, {...proof, artifact});
  assert.equal((await f.store.getConversionPool()).throughput.pages, 0);
  const fence = {epoch: leased.lease.epoch, artifactSha256: artifact.sha256}, completion = {...fence, chapter: {id: "chapter-0", ingestStatus: "ready"}};
  await f.store.publishConversionJob(job.jobId, fence); f.advance(2000);
  const completed = await f.store.completeConversionJob(job.jobId, completion);
  await f.store.completeConversionJob(job.jobId, completion);
  f.advance(1000);
  const timed = await f.store.recordConversionTimings(job.jobId, {...proof, timingsMs: {artifactUpload: 600, encoding: 900}});
  assert.equal(timed.finishedAt, completed.job.finishedAt); assert.deepEqual(timed.lease, completed.job.lease); assert.equal(timed.updatedAt, completed.job.updatedAt);
  await f.store.recordConversionTimings(job.jobId, {...proof, timingsMs: {artifactUpload: 600}});
  const metrics = (await f.store.getConversionPool()).throughput;
  assert.equal(metrics.pages, 2); assert.equal(metrics.chapters, 1); assert.equal(metrics.workers.ai.timingsMs.artifactUpload, 600); assert.equal(metrics.workers.ai.publicationWaitMs, 2000);
  await assert.rejects(f.store.recordConversionTimings(job.jobId, {...proof, epoch: proof.epoch + 1, timingsMs: {encoding: 1}}), e => e.status === 409);
  f.advance(1800001); assert.equal((await f.store.getConversionPool()).throughput.pages, 0);
});

test("partial telemetry cannot mask unavailable host metrics or authorize an increase", async () => {
  const f = fixture(); await f.plan(4, {ai: 2, pc: 2}, {pc: "desktop"}); await f.plan(6, {ai: 3, pc: 3}, {pc: "desktop"}); await f.heartbeat("ai"); await f.heartbeat("pc");
  await assert.rejects(f.store.recordConversionTelemetry({hostId: "pc", bootId: "boot", sequence: 1, sampledAt: new Date(f.time()).toISOString(), metrics: {diskBusyPercent: 5}}), e => e.status === 400);
  await assert.rejects(f.action({action: "admit", capacity: 6, workerLimits: {ai: 3, pc: 3}}), /telemetry/);
});

test("invalid limits are client errors and owner actions cannot release a maintenance drain onto the old process", async () => {
  const f = fixture(); await f.plan(4, {ai: 2, pc: 2}); await f.heartbeat("pc", 2);
  await assert.rejects(f.action({action: "admit", capacity: 9, workerLimits: {ai: 5, pc: 4}}), e => e.status === 400);
  const drain = await f.action({action: "drain", workerId: "pc", reason: "maintenance", targetFingerprint: "f".repeat(64)});
  await assert.rejects(f.action({action: "resume", workerId: "pc", drainId: drain.drains.pc.id}), /replacement/);
  await assert.rejects(f.action({action: "resume", workerId: "pc", drainId: drain.drains.pc.id, instanceId: "pc-instance"}), /replacement/);
});

test("a download-only increase cannot replace healthy recovery limits before its observation window", async () => {
  const f = fixture(); await f.plan(4, {ai: 2, pc: 2});
  await f.telemetry(); await f.action({action: "admit", capacity: 4, workerLimits: {ai: 2, pc: 2}, downloadPerTypeLimit: 3});
  await assert.rejects(f.action({action: "validate"}), /Thirty observed healthy minutes/);
  assert.equal((await f.store.getConversionPool()).control.lastHealthy.downloadPerTypeLimit, 2);
});

test("every pressure threshold uses real window coverage and repeated reader deadlines reduce admission immediately", () => {
  const time = Date.parse("2026-12-15T01:00:00Z"), policy = {hostRoles: {pc: "desktop", ai: "worker", core: "storage"}, configuredAt: "2026-12-15T00:00:00Z", readerBaselineMs: 100};
  const healthy = () => Object.fromEntries(Object.keys(policy.hostRoles).map(host => {const history = Array.from({length: 11}, (_, i) => ({sampledAt: new Date(time - (10 - i) * 30000).toISOString(), metrics: {cpuPercent: 10, availableMemoryBytes: 16 * 1024 ** 3, workerMemoryRatio: .2, ioWaitPercent: 1, readerP95Ms: 100, readerTimeouts: 0}})); return [host, {receivedAt: new Date(time).toISOString(), history, metrics: history.at(-1).metrics}];}));
  assert.deepEqual(conversionPressure(policy, healthy(), time), {});
  for (const [host, key, value, reason] of [["pc", "cpuPercent", 70, "host-cpu-pressure:pc"], ["ai", "cpuPercent", 80, "host-cpu-pressure:ai"], ["pc", "availableMemoryBytes", 7 * 1024 ** 3, "host-memory-pressure:pc"], ["ai", "workerMemoryRatio", .9, "worker-memory-pressure:ai"], ["core", "ioWaitPercent", 20, "storage-pressure:core"], ["core", "readerP95Ms", 400, "reader-latency-pressure:core"]]) {
    const hosts = healthy(); for (const point of hosts[host].history) point.metrics[key] = value;
    assert.equal(conversionPressure(policy, hosts, time).reason, reason);
  }
  const repeated = healthy(); repeated.core.metrics.readerTimeouts = 2;
  assert.equal(conversionPressure(policy, repeated, time).reason, "reader-timeout-pressure:core");
  const sparse = healthy(); sparse.pc.history = sparse.pc.history.filter((_, i) => i % 5 === 0); for (const point of sparse.pc.history) point.metrics.cpuPercent = 90;
  assert.deepEqual(conversionPressure(policy, sparse, time), {});
  assert.equal(hasConversionTelemetryCoverage(policy, sparse, time, 300000), false);
  assert.equal(hasConversionTelemetryCoverage(policy, healthy(), time, 300000), true);
});

test("control replay ignores map key order and initial throughput discloses its shorter observation window", async () => {
  const f = fixture(), body = {capacity: 4, workerLimits: {ai: 2, pc: 2}, hostRoles: {core: "storage", ai: "worker", pc: "desktop"}, requestId: "reordered", expectedRevision: 0};
  const receipt = await f.store.applyConversionPlan(body);
  assert.deepEqual(await f.store.applyConversionPlan({...body, workerLimits: {pc: 2, ai: 2}}), receipt);
  const rows = [0, 1].map(() => ({workerId: "ai", pages: 2, segments: 2, queueWaitMs: 10, publicationWaitMs: 20, timingsMs: {}}));
  assert.equal(summarizePublications(rows, 30000, "1970-01-01T00:00:00Z").pagesPerMinute, null);
  const warming = summarizePublications(rows, 60000, "1970-01-01T00:00:00Z");
  assert.equal(warming.coverageComplete, false); assert.equal(warming.windowMinutes, 1); assert.equal(warming.pagesPerMinute, 4);
  assert.equal(summarizePublications(rows, 1800000, "1970-01-01T00:00:00Z").coverageComplete, true);
});

test("pressure at validated higher capacity still has the prior healthy admission limits available", async () => {
  const f = fixture(), roles = {pc: "desktop"}; await f.plan(4, {ai: 2, pc: 2}, roles); await f.plan(6, {ai: 3, pc: 3}, roles); await f.heartbeat("ai", 3); await f.heartbeat("pc", 3);
  let sequence = 0;
  const sample = async cpu => f.telemetry({pc: {cpuPercent: cpu}});
  await sample(10); await f.telemetry(); await f.action({action: "admit", capacity: 6, workerLimits: {ai: 3, pc: 3}, downloadPerTypeLimit: 3});
  for (let i = 0; i < 60; i++) {f.advance(30000); await sample(10); await f.store.evaluateConversionSafety();}
  await f.action({action: "validate"});
  assert.equal((await f.store.getConversionPool()).control.previousHealthy.capacity, 4);
  for (let i = 0; i < 11; i++) {f.advance(30000); await sample(90); await f.store.evaluateConversionSafety();}
  const policy = (await f.store.getConversionPool()).control;
  assert.equal(policy.capacity, 4); assert.equal(policy.lastHealthy.capacity, 6); assert.equal(policy.guard.active, true); assert.equal(policy.downloadPerTypeLimit, 2);
});

test("host pressure selects a healthy fallback that lowers the affected worker, even after another worker's increase", async () => {
  const f = fixture(), roles = {pc: "desktop"}; await f.plan(4, {ai: 2, pc: 2}, roles); await f.plan(6, {ai: 3, pc: 3}, roles);
  let sequence = 0;
  const sample = async cpu => f.telemetry({pc: {cpuPercent: cpu}});
  await sample(10);
  for (const [capacity, limits] of [[6, {ai: 3, pc: 3}], [7, {ai: 4, pc: 3}]]) {
    if (capacity === 7) await f.plan(capacity, limits, roles);
    for (const [id, n] of Object.entries(limits)) await f.heartbeat(id, n);
    await f.telemetry(); await f.action({action: "admit", capacity, workerLimits: limits, downloadPerTypeLimit: 3});
    for (let i = 0; i < 60; i++) {f.advance(30000); await sample(10); await f.store.evaluateConversionSafety();}
    await f.action({action: "validate"});
  }
  assert.equal((await f.store.getConversionPool()).control.previousHealthy.capacity, 6);
  for (let i = 0; i < 11; i++) {f.advance(30000); await sample(90); await f.store.evaluateConversionSafety();}
  const policy = (await f.store.getConversionPool()).control;
  assert.equal(policy.capacity, 4); assert.equal(policy.workerLimits.pc, 2); assert.equal(policy.baselineHealthy.capacity, 4);
});


test("control receipts remain replayable beyond two thousand operations", async () => {
  const f = fixture(); await f.plan(4, {ai: 2, pc: 2});
  for (let i = 0; i < 2000; i++) f.repository.controlReceipts.set("old-" + i, {fingerprint: "retained", result: {revision: i}});
  const body = {action: "drain", workerId: "pc", requestId: "after-retention", expectedRevision: 1};
  const accepted = await f.store.controlConversionWorker(body);
  await f.action({action: "resume", workerId: "pc", drainId: body.requestId});
  assert.deepEqual(await f.store.controlConversionWorker(body), accepted);
  assert.equal(f.repository.controlReceipts.size, 2003);
});

test("incomplete telemetry assignments and stale processes cannot authorize global-only increases", async () => {
  const f = fixture();
  await assert.rejects(f.store.applyConversionPlan({capacity: 6, workerLimits: {ai: 3, pc: 3}, hostRoles: {}, requestId: "invalid-plan", expectedRevision: 0}), /Telemetry must cover/);
  await f.plan(6, {ai: 3, pc: 3}); await f.heartbeat("ai", 3); await f.heartbeat("pc", 3); await f.telemetry();
  await f.action({action: "admit", capacity: 4, workerLimits: {ai: 3, pc: 3}});
  f.advance(91000); await f.telemetry();
  await assert.rejects(f.action({action: "admit", capacity: 6, workerLimits: {ai: 3, pc: 3}}), /not ready/);
  assert.equal((await f.store.getConversionPool()).capacity, 4);
});
