/** @file Retrieval boundaries, model isolation and recovery. */
import {test} from "node:test";
import assert from "node:assert/strict";
import {createAiWorkerBroker} from "../lib/aiWorkerBroker.mjs";
import {createKnowledge, catalogueDocument} from "../lib/aiKnowledge.mjs";
import {recommendNoonaTitles} from "../lib/noonaRecommendations.mjs";
import {createModerationRollout} from "../lib/moderationRollout.mjs";
const credentials = {primary:"a".repeat(48),publicGpu:"b".repeat(48),desktop:"c".repeat(48)};

test("private queries never leave primary, even during public GPU failover and stale receipt replay",async()=>{
  let now=100;
  const b=createAiWorkerBroker({...credentials,clock:()=>now});
  const ready=role=>b.poll(role,{ready:true}).job;
  b.setPaused(false);
  for (let i=0;i<=10;i++){
    b.metrics({availableMemoryBytes:8*1024**3,gpuPercent:2,gpuFreeMiB:6000});
    if(i<10) {assert.equal(b.poll("desktop",{ready:true}).paused,true); now+=30000;}
  }
  for(const role of Object.keys(credentials))ready(role);
  assert.equal(b.poll("desktop",{ready:true}).paused,true);
  const answer=b.run("search",{query:"private-message"});
  const background=b.run("embed-public",{texts:["public title"]},{timeout:30000});
  assert.equal(ready("desktop"),undefined);
  const amd=ready("publicGpu");
  assert.deepEqual(amd.data.texts,["public title"]);
  const job=ready("primary");
  assert.equal(job.data.query,"private-message");
  b.poll("primary",{ready:true,receipt:{...job,ok:true,result:1}});
  assert.equal(await answer,1);
  now+=9600;
  const pc=ready("desktop");
  assert.equal(pc.id,amd.id);
  assert.notEqual(pc.lease,amd.lease);
  b.poll("publicGpu",{ready:true,receipt:{...amd,ok:true,result:9}});
  b.poll("desktop",{ready:true,receipt:{...pc,ok:true,result:42}});
  assert.equal(await background,42);
  b.metrics({availableMemoryBytes:2**30,gpuPercent:85,gpuFreeMiB:1200});
  assert.equal(b.poll("desktop",{ready:true}).paused,true);
  b.setPaused(true);
  assert.equal(b.available("desktop"),false);
});

test("deny forged keys and non-TLS requests, enforce distinct identities",()=>{
  assert.throws(()=>createAiWorkerBroker({...credentials,desktop:credentials.primary}));
  const broker=createAiWorkerBroker(credentials);
  for(const [encrypted,token] of [[false,credentials.primary],[true,"x".repeat(48)]]){
    assert.equal(broker.handle({headers:{authorization:"Bearer "+token},socket:{encrypted}},{sendStatus:n=>n}),403);
  }
});

test("index excludes personal and restricted fields, activates only complete snapshots and rejects stale evidence",async()=>{
  const calls=[];
  let stored,broken=false;
  const row={id:"safe",title:"Book",summary:"Adventure https://hidden.local/page",tags:["Comedy"],sourceUrl:"source",requestedBy:"member"};
  const vault={getSetting:async()=>({value:stored}),setSetting:async(k,v)=>{stored=v;},getJob:async()=>null,
    listRavenTitleCards:async()=>({titles:[row,{...row,id:"blocked",tags:["Mature"]}],pageInfo:{total:2,hasMore:broken}})};
  const broker={setPaused(){},status:()=>({}),available:()=>true,run:async(op,data)=>{
    calls.push({op,data});
    if(op==="reuse")return data.ids.map(v=>v.id);
    if(op.startsWith("embed"))return data.texts.map(()=>Array(1024).fill(0.03125));
    return true;
  }};
  const service=createKnowledge({vault,broker,credentials});
  assert.equal(service.start(),true);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(stored.revisions.catalogue.count,1);
  const pub=calls.filter(c=>c.op==="embed-public");
  assert.equal(pub.length,1);
  assert.deepEqual(pub[0].data.texts,[catalogueDocument(row).text]);
  assert.doesNotMatch(JSON.stringify(pub),/member|hidden|source|Mature/);
  await assert.rejects(service.control({action:"publish",kind:"example",text:"@reader private message",confirmed:true}));
  assert.deepEqual(await service.search("catalogue","Book"),[]);
  broken=true;
  calls.length=0;
  service.start(true);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal((await service.status()).progress.phase,"retrying");
  assert.equal(calls.length,0);
});

test("semantic recommendations recheck private exclusions and readiness on bounded live records", async()=>{
  const rows=["good","unready","blocked","read","wrong"].map(id=>({id,title:id,status:"completed",mediaType:"manhwa",
    chapterCount:id==="wrong"?90:15,tags:id==="blocked"?["Horror"]:["Fantasy"]}));
  const vault={getSetting:async key=>({value:key.includes("tag-preferences")?{dislikedTags:["Horror"]}:null}),
    getReadState:async()=>({titleStates:[{titleId:"read",state:"read"}]}),
    listRavenTitleCards:async f=>{assert.ok(f.ids||f.q);return {titles:rows};},
    listReaderTargets:async()=>Object.fromEntries(rows.filter(r=>r.id!=="unready").map(r=>[r.id,{chapterId:"x"}]))};
  const result=await recommendNoonaTitles({vault,discordUserId:"one",query:"completed manhwa under 50 chapters",
    hits:rows.map(r=>({id:r.id,score:1}))});
  assert.deepEqual(result.cards.map(r=>r.id),["good"]);
});

test("moderation history keeps baseline through a model or knowledge change",async()=>{
  const jobs=new Map(),vault={getJob:async k=>jobs.get(k),upsertJob:async(k,v)=>jobs.set(k,structuredClone(v))};
  const rollout=createModerationRollout({vault});
  await rollout.observe("original",{policyVersion:"context-v2",model:"baseline"});
  await rollout.falsePositive("case");
  await rollout.observe("next",{policyVersion:"context-v2",model:"candidate"});
  assert.equal([...jobs.values()].find(v=>v.kind==="discord-moderation-history").result.observation.falsePositives,1);
  assert.equal((await rollout.status()).eligible,false);
});
