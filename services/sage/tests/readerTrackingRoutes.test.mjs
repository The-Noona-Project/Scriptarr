/** @file Authenticated dashboard and explicit request participation HTTP regressions. */
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import {registerReaderTrackingRoutes} from "../lib/readerTrackingRoutes.mjs";

test("tracking is explicit, user-scoped and never grants request-owner actions",async t=>{
  const requests=new Map([["4",{id:"4",title:"Shared book",requestedBy:"1",requestType:"Manga",status:"pending",notes:"Private requester note",details:{selectedDownload:{titleUrl:"https://private.source"},waitlist:[]}}]]);
  let tracked=false;
  const vault={async getRequest(id){return requests.get(id);},async listRavenDownloadTasks(){return [];},
    async readerTracking(user,path){assert.equal(user,"2");if(path==="requests")return {requests:tracked?[requests.get("4")]:[],tabs:{active:tracked?1:0},pageInfo:{hasMore:false}};throw Error("Unexpected read");}};
  const reader={async requestAction(user,id,body){assert.equal(user,"2");assert.equal(id,"4");assert.equal(body.action,"track");tracked=true;requests.get(id).details.waitlist.push({discordUserId:user,preferences:{followWhenReady:true}});return requests.get(id);}};
  const app=express();app.use(express.json());
  registerReaderTrackingRoutes(app,{auth:(req,res,next)=>{if(req.get("X-Test-Reader")!=="2")return res.status(401).end();req.user={discordUserId:"2"};next();},vault,reader,cards:async()=>[],canRequest:()=>true});
  const server=app.listen(0,"127.0.0.1");await new Promise(resolve=>server.once("listening",resolve));t.after(()=>server.close());
  const base=`http://127.0.0.1:${server.address().port}/api/moon-v3/user`,headers={"X-Test-Reader":"2","Content-Type":"application/json"};
  assert.equal((await fetch(base+"/requests/dashboard")).status,401);
  assert.equal((await (await fetch(base+"/requests/dashboard",{headers})).json()).requests.length,0);
  assert.equal((await fetch(base+"/requests/4/detail",{headers})).status,404);
  const response=await fetch(base+"/requests/4/tracking",{method:"POST",headers,body:JSON.stringify({action:"track",requestId:"explicit"})});assert.equal(response.status,200);
  const entry=(await response.json()).request;assert.equal(entry.relationship,"tracking");assert.equal(entry.canCancel,false);assert.equal(entry.canEditNotes,false);assert.equal(entry.notes,"");
  const dashboard=await (await fetch(base+"/requests/dashboard",{headers})).json();assert.equal(dashboard.requests.length,1);
  const encoded=JSON.stringify(dashboard);assert(!encoded.includes("private.source"));assert(!encoded.includes("Private requester note"));
  assert.equal((await fetch(base+"/requests/4/detail",{headers})).status,200);
});
