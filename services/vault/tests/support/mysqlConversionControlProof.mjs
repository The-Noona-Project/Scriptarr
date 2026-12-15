import mysql from "mysql2/promise";
import {randomUUID} from "node:crypto";
import assert from "node:assert/strict";
import {createMysqlConversionRepository} from "../../lib/mysqlConversionRepository.mjs";
import {createConversionJobs} from "../../lib/conversionJobs.mjs";

const url = new URL(process.env.SCRIPTARR_TEST_MYSQL_URL), database = "vault_control_" + randomUUID().replaceAll("-", "");
const admin = mysql.createPool(url.href), pools = [];
try {
  await admin.query("CREATE DATABASE ??", [database]); url.pathname = "/" + database;
  const a = mysql.createPool(url.href), b = mysql.createPool(url.href); pools.push(a, b);
  const repository = createMysqlConversionRepository(a); await repository.init(); await createMysqlConversionRepository(b).init();
  await a.query("CREATE TABLE fixture_chapters (chapter_id VARCHAR(160) PRIMARY KEY)");
  const publisher = async (tx, _job, chapter) => {await tx.raw.query("INSERT INTO fixture_chapters VALUES (?)", [chapter.id]); return chapter;};
  const first = createConversionJobs({repository, managedCapacity: true, publishChapter: publisher}), second = createConversionJobs({repository: createMysqlConversionRepository(b), managedCapacity: true, publishChapter: publisher});
  const caps = n => ({format: "webp", profileVersion: 1, selfTestPassed: true, chapterConcurrency: n});
  let serial = 0;
  const control = async body => first.controlConversionWorker({...body, requestId: "control-" + ++serial, expectedRevision: (await second.getConversionPool()).control.revision});
  for (const [capacity, limits] of [[6, {ai: 3, pc: 3}], [7, {ai: 4, pc: 3}], [8, {ai: 4, pc: 4}]]) {
    await first.applyConversionPlan({requestId: "plan-" + capacity, expectedRevision: (await second.getConversionPool()).control.revision, capacity, workerLimits: limits, hostRoles: {core: "storage", ai: "worker", pc: "desktop"}});
    for (const [workerId, n] of Object.entries(limits)) await second.heartbeatConversionWorker({workerId, instanceId: workerId + "-instance", capabilities: caps(n)});
    for (const hostId of ["core", "ai", "pc"]) await first.recordConversionTelemetry({hostId, bootId: "fixture", sequence: ++serial, sampledAt: new Date().toISOString(), metrics: {cpuPercent: 10, availableMemoryBytes: 16 * 1024 ** 3, ioWaitPercent: 1, workerMemoryRatio: .2}});
    await control({action: "admit", capacity, workerLimits: limits});
    for (let i = 0; i < 20; i++) await first.createConversionJob({input: {titleId: "title-" + capacity + "-" + i, chapterId: "chapter-" + i, sourceFingerprint: {sha256: "a".repeat(64), size: 123}, sourcePageCount: 1, archiveName: "chapter.cbz", entries: ["001.png"]}});
    const inputs = Object.keys(limits).flatMap(workerId => Array.from({length: 10}, (_, i) => ({workerId, instanceId: workerId + "-instance", claimId: "claim-" + capacity + "-" + workerId + i, leaseToken: "T".repeat(40) + capacity + i, capabilities: caps(limits[workerId])})));
    const replies = await Promise.all(inputs.map((request, i) => (i % 2 ? first : second).claimConversionJob(request)));
    assert.equal(replies.filter(Boolean).length, capacity);
    for (const [worker, n] of Object.entries(limits)) assert.equal(replies.filter(r => r?.lease.workerId === worker).length, n);
    if (capacity === 6) {
      const acceptedIndex = replies.findIndex(reply => reply?.lease.workerId === "ai");
      const acceptedInput = inputs[acceptedIndex], request = {...acceptedInput, epoch: replies[acceptedIndex].lease.epoch}, id = replies[acceptedIndex].job.jobId;
      const drain = {action: "drain", workerId: "ai", requestId: "durable-drain", expectedRevision: (await first.getConversionPool()).control.revision};
      const receipt = await first.controlConversionWorker(drain); assert.deepEqual(await second.controlConversionWorker(drain), receipt);
      assert.equal(await second.claimConversionJob({...acceptedInput, claimId: "another"}), null);
      assert.deepEqual(await second.claimConversionJob(acceptedInput), replies[acceptedIndex]);
      assert.equal((await second.getConversionPool()).workers.find(w => w.workerId === "ai").state, "draining");
      const artifact = {sha256: "b".repeat(64), manifestSha256: "c".repeat(64), size: 100, pageCount: 1, segmentCount: 2}, fence = {epoch: request.epoch, artifactSha256: artifact.sha256};
      await first.submitConversionJob(id, {...request, artifact}); await second.publishConversionJob(id, fence);
      await a.query("CREATE TRIGGER fail_completion BEFORE UPDATE ON raven_conversion_jobs FOR EACH ROW BEGIN IF NEW.status_name='completed' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='isolated rollback'; END IF; END");
      const complete = {...fence, chapter: {id: "published"}};
      await assert.rejects(first.completeConversionJob(id, complete), /isolated rollback/);
      assert.equal((await a.query("SELECT COUNT(*) AS n FROM fixture_chapters"))[0][0].n, 0);
      assert.equal((await second.getConversionPool()).throughput.chapters, 0);
      await a.query("DROP TRIGGER fail_completion");
      await second.completeConversionJob(id, complete); await first.completeConversionJob(id, complete);
      await second.recordConversionTimings(id, {...request, timingsMs: {artifactUpload: 500}});
      assert.equal((await first.getConversionPool()).throughput.chapters, 1);
      assert.equal((await first.getConversionPool()).throughput.workers.ai.timingsMs.artifactUpload, 500);
      await control({action: "resume", workerId: "ai", drainId: "durable-drain"});
    }
    for (const job of await first.listConversionJobs()) if (["queued", "running"].includes(job.status)) await second.cancelConversionJob(job.jobId, {expectedEpoch: job.lease.epoch});
  }
  assert.equal((await second.getConversionPool()).capacity, 8);
  console.log(JSON.stringify({passed: true, capacities: [6, 7, 8], durableDrain: true, rollback: true, publicationCount: 1}));
} finally {
  for (const pool of pools) await pool.end();
  if (/^vault_control_[a-f0-9]{32}$/.test(database)) await admin.query("DROP DATABASE IF EXISTS ??", [database]);
  await admin.end();
}
