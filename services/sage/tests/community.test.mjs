/** @file Community decisions without live members or Discord writes. */
import test from "node:test";
import assert from "node:assert/strict";
import {transition,access,community} from "../lib/community.mjs";
import {reconcileDispatch,verifiedSource,trustedMetadata} from "../lib/communityRequests.mjs";
const now=Date.now(),day=86400000;
const [owner,mod,other,helper,target,newUser]=Array.from({length:6},(_,i)=>"11111111111111111"+i);
const state=()=>({enabled:true,policy:{owner,existing:[target],deadline:now+14*day,rules:"one",channels:{roles:"test"}},
  members:{[owner]:{admin:true,staff:true},[mod]:{mod:true,staff:true},[other]:{mod:true,staff:true},[helper]:{staff:true},[target]:{reader:true},[newUser]:{}},
  syncedAt:now,strikes:[],jobs:{},appeals:{},bans:{},accepted:{}});
const issue=(s,n=1,actor=mod)=>transition(s,"issue",{target,actor,rule:"Respect",reason:"Abuse",evidence:"99999999999999999"+n},now);
test("Reader receipt alone is insufficient and grace is restricted to the snapshot",()=>{
  const s=state();
  assert.equal(access(s,target,now),"allowed");
  assert.equal(access(s,newUser,now),"reader");
  transition(s,"accept",{actor:newUser,rules:"one"},now);
  assert.equal(access(s,newUser,now),"reader");
  s.members[newUser].reader=true;
  assert.equal(access(s,newUser,now),"allowed");
  const later=now+14*day;
  transition(s,"sync",{members:s.members},later);
  assert.equal(access(s,target,later),"reader");
  assert.equal(access(s,helper,later),"allowed");
  assert.equal(Object.values(s.jobs).filter(j=>j.type==="expire").length,1);
});
test("helper flags only, third approval fenced by evidence and issuer, ban survives expiry until appeal",()=>{
  const s=state();
  assert.throws(()=>issue(s,1,helper));
  transition(s,"flag",{actor:helper,target,evidence:owner,reason:"Review"},now);
  issue(s);assert.throws(()=>issue(s));issue(s,2);
  const {id}=issue(s,3);
  assert.throws(()=>transition(s,"approve",{actor:mod,id},now));
  assert.throws(()=>transition(s,"approve",{actor:other,id},now+day));
  assert.equal(access(s,target,now),"allowed");
  transition(s,"approve",{actor:other,id},now);
  assert.throws(()=>transition(s,"approve",{actor:other,id},now));
  assert.equal(access(s,target,now+91*day),"banned");
  assert.equal(Object.values(s.jobs).filter(j=>j.type==="warning").length,2);
  transition(s,"appeal",{actor:target,reason:"Please review the evidence."},now);
  const decision={actor:owner,target,approve:true,id:s.appeals[target].id};
  assert.throws(()=>transition(s,"review",{...decision,actor:mod},now));
  for(const job of Object.values(s.jobs))job.done=now;
  transition(s,"review",decision,now);
  assert.equal(access(s,target,now),"banned");
  transition(s,"ack",{id:Object.values(s.jobs).find(j=>j.type==="unban").id,result:"lifted"},now);
  assert.equal(access(s,target,now),"reader");
});
test("revocation invalidates a third-strike proposal and 90-day strikes expire separately",()=>{
  const s=state();const first=issue(s);issue(s,2);const third=issue(s,3);
  transition(s,"revoke",{actor:mod,id:first.id,reason:"incorrect"},now);
  assert.throws(()=>transition(s,"approve",{actor:other,id:third.id},now));
  assert.equal(transition(s,"status",{actor:target},now+90*day).strikes.length,0);
});
test("concurrent commits recheck the previous decision",async()=>{
  let value=state();
  const vault={getSetting:async()=>({value}),commitPortalState:async(k,rev,next)=>{
    if(rev!==(value.revision||0))return {committed:false};
    value={...next,revision:rev+1};return {committed:true};
  }};
  const run=()=>community(vault,"issue",{target,actor:mod,rule:"Respect",reason:"test",evidence:owner});
  await Promise.allSettled([run(),run()]);assert.equal(value.strikes.length,1);
});
test("metadata eligibility and dispatch reconciliation fail closed",async()=>{
  const v={getSetting:async()=>({value:state()}),listRavenDownloadTasks:async()=>[{requestId:"a",titleUrl:"source",taskId:"t"}]};
  const meta={provider:"test",providerSeriesId:"1",title:"A",type:"Manga"};
  await assert.rejects(trustedMetadata(v,async()=>({ok:true,payload:meta}),{},meta));
  const source={providerId:"test",titleUrl:"source",nsfw:false,requestType:"Manga"};
  assert.throws(()=>verifiedSource(meta,source,[{...source,nsfw:true}]));
  assert.equal(verifiedSource(meta,source,[source]),source);
  const req={id:"a",details:{selectedDownload:source}};
  assert.equal((await reconcileDispatch(v,req)).payload.taskId,"t");
  assert.equal(await reconcileDispatch(v,{...req,id:"b"}),null);
});
