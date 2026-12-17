/** @file Verify reader-visible milestones and phase-specific progress. */
import test from "node:test";
import assert from "node:assert/strict";
import {requestFraction,requestHistory,requestSummary} from "../apps/user-next/components/tracking/requestTimeline.mjs";

test("meters use chapter counts and never present the coordinator's 98 percent as reader progress",()=>{
  const progress={percent:98,total:100,downloaded:100,ready:16};
  assert.equal(requestFraction({stage:"Converting",progress}),.16);
  assert.equal(requestFraction({stage:"Waiting for conversion",progress}),null);
  assert.equal(requestFraction({stage:"Downloading",progress:{total:100}}),null);
  assert.equal(requestSummary({stage:"Needs repair",repairChapter:"36"}),"Chapter 36 needs repair. Your request is saved.");
  assert.equal(requestSummary({stage:"Needs repair"}),"Your request is saved.");
});
test("retries keep history, without invented approvals, dates, staff information or early completion",()=>{
  const history=[{type:"queued",at:"2026-01-02"},{type:"failed",at:"2026-01-03",message:"private"},
    {type:"queued",at:"2026-01-04"},{type:"staff",at:"2026-01-05"},{type:"completed"}];
  const rows=requestHistory({stage:"Converting",tab:"active",createdAt:"2026-01-01",downloadedAt:"2026-01-06"},history);
  assert.deepEqual(rows.map(r=>r.label),["Requested","Queued","Work interrupted","Queued","Downloaded","Converting","Verifying","Ready to read"]);
  assert.equal(rows.at(-1).pending,true);
  assert.equal(rows.find(r=>r.current).at,undefined);
  assert.doesNotMatch(JSON.stringify(rows),/private/);
});
