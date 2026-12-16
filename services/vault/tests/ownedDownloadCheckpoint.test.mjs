/** @file Atomic checkpoint replay, ordering, ownership and rollback regressions. */
import test from "node:test";
import assert from "node:assert/strict";
import {withOwnedDownloadCheckpoint} from "../lib/ownedDownloadCheckpoint.mjs";
import {createStore} from "../lib/createStore.mjs";

const envelope=(sequence,status="running")=>({sequence,task:{taskId:"owned",jobId:"download-owned",titleName:"Title",titleUrl:"https://source/series/1",requestedBy:"owner",requestType:"manga",status,
  details:{bulkRunId:"run",bulkBatchId:"batch",bulkPlanId:"plan",checkpointSequence:sequence,selectedDownload:{chapterNumbers:["1"]}}},
  job:{jobId:"download-owned",kind:"download",ownerService:"scriptarr-raven",status},
  jobTask:{taskId:"download-owned-task",jobId:"download-owned",status}});

test("same checkpoint repairs a lost response without resetting progress and rejects stale ownership",async()=>{
  const store=createStore();await store.init();
  const first=envelope(1),receipt=await store.checkpointOwnedDownload(first);
  assert.equal(receipt.committed,true);
  assert.deepEqual(await store.checkpointOwnedDownload(first),receipt);
  await store.checkpointOwnedDownload(envelope(2,"completed"));
  await assert.rejects(()=>store.checkpointOwnedDownload(first),{code:"CHECKPOINT_CONFLICT"});
  const conflict=envelope(3);conflict.task.details.bulkPlanId="another";
  await assert.rejects(()=>store.checkpointOwnedDownload(conflict),{code:"CHECKPOINT_CONFLICT"});
  assert.equal((await store.listRavenDownloadTasks({taskId:"owned"}))[0].status,"completed");
});

test("ordinary pipeline handoffs are atomic and replayable without weakening frozen ownership", async () => {
  const store = createStore(); await store.init();
  const body = envelope(1); delete body.task.details.bulkRunId; delete body.task.details.bulkBatchId; delete body.task.details.bulkPlanId;
  await assert.rejects(store.checkpointOwnedDownload(body), {code: "CHECKPOINT_CONFLICT"});
  body.task.details.pipeline = {version: 1, taskId: "owned", phase: "awaiting-conversion"};
  const receipt = await store.checkpointOwnedDownload(body);
  assert.deepEqual(await store.checkpointOwnedDownload(structuredClone(body)), receipt);
  const changed = structuredClone(body); changed.sequence = 2; changed.task.details.checkpointSequence = 2; changed.task.titleUrl += "/another";
  await assert.rejects(store.checkpointOwnedDownload(changed), {code: "CHECKPOINT_CONFLICT"});
});

test("cancelled run cannot be advanced by an old running checkpoint",async()=>{
  const store=createStore();await store.init();
  await store.upsertJob({jobId:"run",kind:"bulk",ownerService:"scriptarr-raven",status:"cancelled"});
  await assert.rejects(()=>store.checkpointOwnedDownload(envelope(1)),{code:"CHECKPOINT_CONFLICT"});
  assert.equal((await store.listRavenDownloadTasks()).length,0);
});

test("expected chapters bind once, and failed work requires a new attempt",async()=>{
  const store=createStore();await store.init();
  await store.checkpointOwnedDownload(envelope(1));
  const bound=envelope(2);bound.task.details.selectedDownload.expectedChapters=[{chapterNumber:"1"}];
  await store.checkpointOwnedDownload(bound);
  await assert.rejects(()=>store.checkpointOwnedDownload(envelope(3)),{code:"CHECKPOINT_CONFLICT"});
  const failed=structuredClone(bound);failed.sequence=3;failed.task.details.checkpointSequence=3;failed.task.status="failed";
  await store.checkpointOwnedDownload(failed);
  const late=structuredClone(bound);late.sequence=4;late.task.details.checkpointSequence=4;
  await assert.rejects(()=>store.checkpointOwnedDownload(late),{code:"CHECKPOINT_CONFLICT"});
});

test("only confirmed deadlock rollbacks retry; ambiguous failures retain the same receipt boundary",async()=>{
  for(const code of ["ER_LOCK_DEADLOCK","ETIMEDOUT"]) {
    const store=createStore();await store.init();let transactions=0;
    const pool={query:async()=>[],transaction:async work=>{
      transactions++;
      if(transactions===1)throw Object.assign(new Error(code),{code});
      return work();
    }};
    const atomic=withOwnedDownloadCheckpoint(store,{pool});
    if(code==="ER_LOCK_DEADLOCK") {
      assert.equal((await atomic.checkpointOwnedDownload(envelope(1))).committed,true);
      assert.equal(transactions,2);
    } else {
      await assert.rejects(()=>atomic.checkpointOwnedDownload(envelope(1)),{code});
      assert.equal(transactions,1);
    }
  }
});
