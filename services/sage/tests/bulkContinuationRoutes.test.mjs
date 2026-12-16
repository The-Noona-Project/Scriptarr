/** @file Owner-only source-hold route and bounded runtime setting contracts. */
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import {registerBulkContinuationRoutes} from "../lib/registerBulkContinuationRoutes.mjs";
import {normalizeRavenDownloadRuntimeSettings,validateActiveTitleDownloads,validateActiveTitleDownloadsPerType} from "../lib/ravenDownloadRuntimeSettings.mjs";

test("runtime retains legacy defaults and validates eight global/four per-type source limits",()=>{
  assert.equal(normalizeRavenDownloadRuntimeSettings({activeTitleDownloads:4}).activeTitleDownloadsPerType,1);
  assert.equal(validateActiveTitleDownloads(8).ok,true);assert.equal(validateActiveTitleDownloads(9).ok,false);
  assert.equal(validateActiveTitleDownloadsPerType(2).ok,true);
  assert.equal(validateActiveTitleDownloadsPerType(3).ok,true);
  assert.equal(validateActiveTitleDownloadsPerType(4).ok,true);
  for(const bad of [0,5,1.5,"02",true])assert.equal(validateActiveTitleDownloadsPerType(bad).ok,false);
});

test("owner continuation ignores forged actor fields and requires a captured approval",async()=>{
  const app=express();app.use(express.json());let saved;
  registerBulkContinuationRoutes(app,{root:handler=>async(req,res)=>{req.user={role:req.get("Test-Role"),discordUserId:"real-owner"};return handler(req,res);},
    broker:{actOnRun:async(run,action,body)=>{saved={run,action,body};return {status:202,payload:{accepted:true}};}},config:{},serviceJson:async()=>({status:200,payload:{}})});
  const server=app.listen(0,"127.0.0.1");await new Promise(r=>server.once("listening",r));
  const url=`http://127.0.0.1:${server.address().port}/api/moon-v3/admin/downloads/bulk-runs/run/continue`;
  const post=(role,body)=>fetch(url,{method:"POST",headers:{"Content-Type":"application/json","Test-Role":role},body:JSON.stringify(body)});
  try {
    assert.equal((await post("admin",{})).status,403);assert.equal((await post("owner",{})).status,400);
    assert.equal((await post("owner",{requestId:"key",approvalId:"current",requestedBy:"forged",deferTaskIds:["failed"],deferReason:"Missing chapter"})).status,202);
    assert.equal(saved.body.requestedBy,"real-owner");assert.equal(saved.body.approvalId,"current");
  }finally{server.closeAllConnections();await new Promise(r=>server.close(r));}
});
