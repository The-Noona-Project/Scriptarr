/** @file Concurrent artwork generation stays bounded and duplicate work is shared. */
import test from "node:test";
import assert from "node:assert/strict";
import {createCoverWorkQueue} from "../lib/coverWorkQueue.mjs";
test("two cold workers coalesce duplicate covers and release capacity after failure",async()=>{
  const run=createCoverWorkQueue(2);let active=0,max=0,calls=0;
  const work=async()=>{calls++;active++;max=Math.max(max,active);await new Promise(r=>setTimeout(r,5));active--;return "art";};
  const jobs=Array.from({length:20},(_,i)=>run(String(i%10),work));
  assert.deepEqual(await Promise.all(jobs),Array(20).fill("art"));assert.equal(calls,10);assert.equal(max,2);
  await assert.rejects(()=>run("failed",async()=>{throw new Error("fault");}),/fault/);
  assert.equal(await run("next",work),"art");
});
