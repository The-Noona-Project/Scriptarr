/** @file Owner authorization and reading generation boundaries. */
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import {registerReadingStateRoutes} from "../lib/registerReadingStateRoutes.mjs";
import {withReadingGeneration} from "../lib/readingGeneration.mjs";

test("only the owner can reset and the actor is taken from authentication",async()=>{
  const app=express();app.use(express.json());let calls=0;
  registerReadingStateRoutes(app,{root:handler=>async(req,res)=>{req.user={role:req.get("Test-Role"),discordUserId:"test-owner"};return handler(req,res);},
    vaultClient:{previewReadingReset:async()=>({counts:{positions:2}}),executeReadingReset:async body=>{calls++;return body;}}});
  const server=app.listen(0,"127.0.0.1");await new Promise(resolve=>server.once("listening",resolve));
  const base=`http://127.0.0.1:${server.address().port}/api/moon-v3/admin/reading-state/reset`;
  try {
    assert.equal((await fetch(base+"/preview",{headers:{"Test-Role":"admin"}})).status,403);
    assert.equal((await fetch(base,{method:"POST",headers:{"Content-Type":"application/json","Test-Role":"admin"},body:'{"operationId":"same-operation"}'})).status,403);
    const receipt=await fetch(base,{method:"POST",headers:{"Content-Type":"application/json","Test-Role":"owner"},body:'{"operationId":"same-operation","actorId":"forged"}'}).then(r=>r.json());
    assert.deepEqual(receipt,{operationId:"same-operation",actorId:"test-owner"});assert.equal(calls,1);
  }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});

test("image streams avoid generation reads and old mutations retain their supplied generation",async()=>{
  let reads=0;const middleware=withReadingGeneration((_req,_res,next)=>next(),{getReadingGeneration:async()=>{reads++;return "new-generation";}});
  const response=()=>({statusCode:200,json:value=>value});
  await middleware({method:"GET",path:"/api/moon-v3/user/reader/title/t/chapter/c/page/0",get:()=>undefined},response(),()=>{});assert.equal(reads,0);
  await middleware({method:"GET",path:"/api/moon-v3/user/reader/title/t/chapter/c/pages",get:()=>undefined},response(),()=>{});assert.equal(reads,0);
  const mutation={method:"PUT",path:"/api/moon-v3/user/reader/progress",get:()=>"old-generation"};
  await middleware(mutation,response(),()=>{});assert.equal(mutation.readingGeneration,"old-generation");assert.equal(reads,0);
  const res=response();await middleware({method:"GET",path:"/api/moon-v3/user/home",get:()=>undefined},res,()=>{});
  assert.equal(res.json({shelves:[]}).readingGeneration,"new-generation");assert.equal(reads,1);
});
