/** @file Isolated MySQL proof for handoff atomicity, balancing and durable title rates. */
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import mysql from "mysql2/promise";
import {createStore} from "../../lib/createStore.mjs";

const parsed = new URL(process.env.SCRIPTARR_TEST_MYSQL_URL), database = "vault_pipeline_" + randomUUID().replaceAll("-", "");
const admin = mysql.createPool(parsed.href), config = {driver: "mysql", conversionCapacity: 6, conversionWorkerLimits: {ai: 3, pc: 3},
  mysql: {host: parsed.hostname, port: Number(parsed.port || 3306), user: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password), database}};
const first = createStore(config), second = createStore(config); let inspector;
try {
  await admin.query("CREATE DATABASE ??", [database]); inspector = mysql.createPool(config.mysql);
  await first.init(); await second.init();
  const owner = n => ({downloadTaskId: `task-${n}`, runId: "", attemptId: "initial"});
  const checkpoint = (n, sequence, phase) => ({sequence, task: {taskId: `task-${n}`, titleName: `Title ${n}`, titleUrl: `https://fixture.invalid/series/${n}`, requestedBy: "scriptarr", requestType: "manga", status: "running",
    details: {checkpointSequence: sequence, pipeline: {version: 1, taskId: `task-${n}`, attemptId: "initial", phase}}},
    job: {jobId: `task-${n}`, kind: "download", ownerService: "scriptarr-raven", status: "running"},
    jobTask: {jobId: `task-${n}`, taskId: `child-${n}`, status: "running"}});
  for (let n = 0; n < 6; n++) await first.checkpointOwnedDownload(checkpoint(n, 1, "downloading"));
  for (const workerId of ["ai", "pc"]) await first.heartbeatConversionWorker({workerId, instanceId: `${workerId}-instance`, capabilities: {format: "webp", profileVersion: 1, chapterConcurrency: 3, selfTestPassed: true}});
  const assignments = await Promise.all(Array.from({length: 6}, (_, n) => (n % 2 ? first : second).reserveConversionTitle(`title-${n}`, {active: true, owner: owner(n)})));
  assert.deepEqual(assignments.map(row => row.workerId).sort(), ["ai", "ai", "ai", "pc", "pc", "pc"]);
  await inspector.query("CREATE TRIGGER fail_pipeline BEFORE UPDATE ON raven_download_tasks FOR EACH ROW BEGIN IF NEW.task_id='task-0' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='isolated handoff rollback'; END IF; END");
  const body = checkpoint(0, 2, "awaiting-conversion");
  await assert.rejects(first.checkpointOwnedDownload(body), /isolated handoff rollback/);
  assert.equal((await second.listRavenDownloadTasks({taskId: "task-0"}))[0].details.pipeline.phase, "downloading");
  await inspector.query("DROP TRIGGER fail_pipeline");
  const receipt = await first.checkpointOwnedDownload(body);
  assert.deepEqual(await second.checkpointOwnedDownload(body), receipt, "Lost acknowledgement repairs across broker processes");
  assert.deepEqual(await second.reserveConversionTitle("title-0", {active: true, owner: owner(0)}), assignments[0]);
  for (let n = 0; n < 6; n++) {
    await first.upsertRavenTitle({id: `title-${n}`, title: `Title ${n}`, libraryTypeSlug: "manga", mediaType: "manga"});
    await first.createConversionJob({input: {titleId: `title-${n}`, chapterId: "one", sourceFingerprint: {sha256: "a".repeat(64), size: 123}, sourcePageCount: 1, archiveName: "chapter.cbz", entries: ["001.png"]}});
  }
  const requests = ["ai", "pc"].flatMap(workerId => Array.from({length: 8}, (_, n) => ({workerId, instanceId: `${workerId}-instance`, claimId: `lane-${n}`, leaseToken: "T".repeat(40) + n, capabilities: {format: "webp", profileVersion: 1, selfTestPassed: true, chapterConcurrency: 3}})));
  const replies = await Promise.all(requests.map(request => second.claimConversionJob(request)));
  assert.equal(replies.filter(Boolean).length, 6);
  for (const workerId of ["ai", "pc"]) assert.equal(replies.filter(row => row?.lease.workerId === workerId).length, 3);
  await first.createConversionJob({input: {titleId: "title-0", chapterId: "two", sourceFingerprint: {sha256: "a".repeat(64), size: 123}, sourcePageCount: 1, archiveName: "chapter.cbz", entries: ["001.png"]}});
  const index = replies.findIndex(row => row?.job.spec.input.titleId === "title-0"), accepted = replies[index], proof = {...requests[index], epoch: accepted.lease.epoch};
  const artifact = {sha256: "b".repeat(64), manifestSha256: "c".repeat(64), size: 100, pageCount: 1, segmentCount: 1};
  await first.submitConversionJob(accepted.job.jobId, {...proof, artifact});
  const probe = {...requests[index], claimId: "publication-probe"};
  assert.equal(await second.claimConversionJob(probe), null, "A free encoder does not permit overlapping publication for one title");
  await assert.rejects(first.reassignConversionTitleWorker("title-0", {workerId: accepted.lease.workerId === "ai" ? "pc" : "ai", expectedWorkerId: accepted.lease.workerId, requestId: "publication-handoff", reason: "owner-request"}), {status: 409});
  const publication = {epoch: accepted.lease.epoch, artifactSha256: artifact.sha256};
  await first.publishConversionJob(accepted.job.jobId, publication);
  assert.equal(await second.claimConversionJob(probe), null, "Publishing chapters are visible inside the MySQL pool lock");
  await first.completeConversionJob(accepted.job.jobId, {...publication, chapter: {id: "one", label: "Chapter 1", chapterNumber: "1", pageCount: 1, sourcePageCount: 1, expectedPageCount: 1,
    available: true, ingestStatus: "ready", ingestRevision: "webp-0123456789abcdef", ingestedPageCount: 1, expectedSegmentCount: 1, ingestedSegmentCount: 1, segmentsReady: true,
    ingestManifestPath: "/downloads/ingested/manga/title-0/one/webp-0123456789abcdef/manifest.json"}});
  assert.equal((await second.claimConversionJob(probe)).job.spec.input.chapterId, "two");
  const dynamic = createStore({...config, conversionWorkerLimits: undefined, conversionCapacity: 2});
  try {
    await dynamic.init(); await first.checkpointOwnedDownload(checkpoint(6, 1, "awaiting-conversion"));
    assert.ok((await dynamic.reserveConversionTitle("dynamic-title", {active: true, owner: owner(6)})).workerId);
  } finally {await dynamic.close?.();}
  const before = await first.getConversionTitleWorker("title-0");
  await first.reserveConversionTitle("title-0", {active: false, owner: owner(0)});
  assert.deepEqual(await second.getConversionTitleWorker("title-0"), before);
  const completedAt = new Date(Date.now() - 3600000).toISOString();
  for (let n = 0; n < 225; n++) await first.upsertRavenDownloadTask({taskId: `done-${n}`, titleName: `Done ${n}`, titleUrl: `https://fixture.invalid/series/done-${n}`, status: "completed", details: {completedAt}});
  await first.upsertRavenDownloadTask({taskId: "child-ingest", titleName: "Internal ingest", titleUrl: "https://fixture.invalid/internal", providerId: "raven-ingest", status: "completed", details: {kind: "library-ingest", completedAt}});
  const pace = await second.downloadTitleThroughput(); assert.deepEqual(pace.windows.map(w => w.titles), [225, 225]); assert.equal(pace.unknownCompletionTimes, 0);
  console.log(JSON.stringify({passed: true, balancedTitles: 6, activeConversions: 6, handoffRollback: true, replayAcrossBrokers: true, durableCompletions: 225}));
} finally {
  await first.close?.(); await second.close?.(); await inspector?.end();
  if (/^vault_pipeline_[a-f0-9]{32}$/.test(database)) await admin.query("DROP DATABASE IF EXISTS ??", [database]);
  await admin.end();
}
