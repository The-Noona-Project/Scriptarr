import test from "node:test";
import assert from "node:assert/strict";
import {activityJobSummaries} from "../lib/activityJobSummaries.mjs";

test("history shares two scoped reads across concurrent views regardless of title count", async () => {
  const calls = [];
  const read = activityJobSummaries({
    async listJobs(filters) {
      calls.push(filters);
      return Array.from({length: 2500}, (_, jobId) => ({jobId, ...filters}));
    },
    listJobTasks() { assert.fail("history must never load per-job children"); }
  });
  const results = await Promise.all(Array.from({length: 15}, read));
  assert.equal(results[0].length,5000);
  assert.deepEqual(calls,[{ownerService:"scriptarr-raven",kind:"download"},{ownerService:"scriptarr-warden"}]);
  await read();
  assert.equal(calls.length,4);
});

test("history recovers after an unavailable store", async () => {
  let failed = false;
  const read = activityJobSummaries({async listJobs(){
    if(!failed){failed=true;throw Error("offline");}
    return [];
  }});
  await assert.rejects(read(),/offline/);
  assert.deepEqual(await read(),[]);
});
