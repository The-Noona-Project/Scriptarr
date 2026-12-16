/** @file Whole-title balancing, durable owner reservations and serial chapter publication. */
import test from "node:test";
import assert from "node:assert/strict";
import {createConversionJobs, createMemoryConversionRepository} from "../lib/conversionJobs.mjs";

const limits = {ai: 3, pc: 3};
const heartbeat = workerId => ({workerId, instanceId: `${workerId}-instance`, capabilities: {format: "webp", profileVersion: 1, selfTestPassed: true, chapterConcurrency: 3}});
const owner = n => ({downloadTaskId: `task-${n}`, runId: "run", attemptId: `attempt-${n}`});
const input = (titleId, chapterId) => ({input: {titleId, chapterId, sourceFingerprint: {sha256: "a".repeat(64), size: 123}, sourcePageCount: 1, archiveName: "chapter.cbz", entries: ["001.png"]}});

test("registered workers retain admission and whole-title ownership without explicit worker limits", async () => {
  const repository = createMemoryConversionRepository(), store = createConversionJobs({repository, capacity: 2});
  for (const worker of ["ai", "pc"]) await store.heartbeatConversionWorker(heartbeat(worker));
  const saved = await store.reserveConversionTitle("dynamic-title", {active: true, owner: owner(0)});
  assert.ok(["ai", "pc"].includes(saved.workerId));
  const job = await store.createConversionJob(input("dynamic-title", "one"));
  const request = workerId => ({...heartbeat(workerId), claimId: "dynamic", leaseToken: "T".repeat(40)});
  assert.equal(await store.claimConversionJob(request(saved.workerId === "ai" ? "pc" : "ai")), null);
  assert.equal((await store.claimConversionJob(request(saved.workerId))).job.jobId, job.jobId);
});

test("manual claim-time placement excludes a drained worker even when it is least loaded", async () => {
  const store = createConversionJobs({repository: createMemoryConversionRepository(), capacity: 6, workerLimits: limits});
  for (const worker of ["ai", "pc"]) await store.heartbeatConversionWorker(heartbeat(worker));
  const request = claimId => ({...heartbeat("ai"), claimId, leaseToken: "T".repeat(40)});
  await store.createConversionJob(input("active-ai", "one")); assert.ok(await store.claimConversionJob(request("active")));
  await store.controlConversionWorker({action: "drain", workerId: "pc", requestId: "drain-pc", expectedRevision: 0});
  const next = await store.createConversionJob(input("manual-title", "one"));
  assert.equal((await store.claimConversionJob(request("manual"))).job.jobId, next.jobId);
  assert.equal((await store.getConversionTitleWorker("manual-title")).workerId, "ai");
});

test("an explicit handoff contributes load only to the current worker before another reservation", async () => {
  const store = createConversionJobs({repository: createMemoryConversionRepository(), capacity: 6, workerLimits: limits});
  for (const worker of ["ai", "pc"]) await store.heartbeatConversionWorker(heartbeat(worker));
  assert.equal((await store.reserveConversionTitle("moved", {active: true, owner: owner(0)})).workerId, "ai");
  await store.createConversionJob(input("moved", "one"));
  await store.reassignConversionTitleWorker("moved", {expectedWorkerId: "ai", workerId: "pc", requestId: "move-to-pc", reason: "owner-request"});
  assert.equal((await store.reserveConversionTitle("next", {active: true, owner: owner(1)})).workerId, "ai");
});

test("concurrent new titles balance independently of polling order and preserve assignments on restart", async () => {
  const repository = createMemoryConversionRepository(), store = createConversionJobs({repository, capacity: 6, workerLimits: limits});
  for (const worker of Object.keys(limits)) await store.heartbeatConversionWorker(heartbeat(worker));
  const rows = await Promise.all(Array.from({length: 6}, (_, n) => store.reserveConversionTitle(`title-${n}`, {active: true, owner: owner(n)})));
  assert.deepEqual(rows.map(x => x.workerId).sort(), ["ai", "ai", "ai", "pc", "pc", "pc"]);
  const restarted = createConversionJobs({repository, capacity: 4, workerLimits: limits});
  assert.deepEqual(await restarted.reserveConversionTitle("title-0", {active: true, owner: owner(0)}), rows[0]);
  await restarted.reserveConversionTitle("title-0", {active: false, owner: owner(0)});
  assert.deepEqual(await restarted.getConversionTitleWorker("title-0"), rows[0], "Release never deletes sticky history");
});

test("terminal load is reconciled and stale owner cannot release a newer reservation", async () => {
  const tasks = new Map(Array.from({length: 4}, (_, n) => [`task-${n}`, {status: "running", details: {bulkRunId: "run", bulkRetryAttempt: {attemptId: `attempt-${n}`}}}]));
  const repository = createMemoryConversionRepository({getDownloadState: id => tasks.get(id)});
  const store = createConversionJobs({repository, capacity: 6, workerLimits: limits});
  for (const worker of Object.keys(limits)) await store.heartbeatConversionWorker(heartbeat(worker));
  await assert.rejects(store.reserveConversionTitle("bad", {active: true, owner: owner(99)}), {status: 409});
  const first = await store.reserveConversionTitle("title-0", {active: true, owner: owner(0)});
  tasks.get("task-0").status = "completed";
  await store.reserveConversionTitle("title-1", {active: true, owner: owner(1)});
  assert.equal(repository.controls.get("title-admissions").titles["title-0"], undefined);
  await store.reserveConversionTitle("title-0", {active: true, owner: owner(2)});
  await store.reserveConversionTitle("title-0", {active: false, owner: owner(0)});
  assert.equal(repository.controls.get("title-admissions").titles["title-0"].owner.downloadTaskId, "task-2");
  assert.deepEqual(await store.getConversionTitleWorker("title-0"), first);
});

test("second chapter waits for the first chapter's accepted publication, while another title uses a lane", async () => {
  const repository = createMemoryConversionRepository();
  const store = createConversionJobs({repository, capacity: 3, workerLimits: {ai: 3}, publishChapter: async (_tx, _job, chapter) => chapter});
  const request = id => ({...heartbeat("ai"), claimId: id, leaseToken: "T".repeat(40)});
  const first = await store.createConversionJob(input("same-title", "one"));
  const lease = await store.claimConversionJob(request("first"));
  await store.createConversionJob(input("same-title", "two"));
  assert.equal(await store.claimConversionJob(request("blocked")), null);
  const artifact = {sha256: "b".repeat(64), manifestSha256: "c".repeat(64), size: 456, pageCount: 1, segmentCount: 1};
  await store.submitConversionJob(first.jobId, {...request("first"), epoch: lease.lease.epoch, artifact});
  assert.equal(await store.claimConversionJob(request("still-blocked")), null);
  const other = await store.createConversionJob(input("other-title", "other"));
  assert.equal((await store.claimConversionJob(request("other"))).job.jobId, other.jobId);
  const publication = {epoch: lease.lease.epoch, artifactSha256: artifact.sha256};
  await store.publishConversionJob(first.jobId, publication);
  assert.equal(await store.claimConversionJob(request("publishing")), null);
  const chapter = {id: "one", pageCount: 1, sourcePageCount: 1, expectedPageCount: 1, available: true, ingestStatus: "ready", ingestRevision: "webp-0123456789abcdef", ingestedPageCount: 1, expectedSegmentCount: 1, ingestedSegmentCount: 1, segmentsReady: true, ingestManifestPath: "/downloads/manifest.json", ingestedAt: new Date().toISOString()};
  await store.completeConversionJob(first.jobId, {...publication, chapter});
  assert.equal((await store.claimConversionJob(request("second"))).job.spec.input.chapterId, "two");
});
