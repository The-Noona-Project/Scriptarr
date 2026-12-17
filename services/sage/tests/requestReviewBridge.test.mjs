/** @file Edition-aware review, identity checks and task privacy. */
import test from "node:test";
import assert from "node:assert/strict";
import {requestCatalogue,existingEdition,annotateWork,workNotice} from "../lib/requestCatalogue.mjs";
import {createReviewBridge,reviewCard} from "../lib/requestReviewBridge.mjs";
const title="So I’m a Spider, So What?", m={provider:"meta",providerSeriesId:"5",type:"Manga",title,adultContent:false};
const request={title,id:77,status:"pending",revision:2,requestType:"Manga",details:{selectedMetadata:m,
  selectedDownload:{providerId:"source",titleName:title,requestType:"Manga",titleUrl:"exact",confidenceBand:"high",nsfw:false}}};
const base="https://reader.test";

test("complete guard reads beyond the first page, preserves edition and rejects incomplete results",async()=>{
  const rows=await requestCatalogue({listRavenTitleCards:async({cursor})=>cursor?
    {titles:[{id:"5",title:"Different name",sourceUrl:"exact",mediaType:"manga"}]}:
    {titles:[{id:"4",title:title+" 2"}],pageInfo:{hasMore:true,nextCursor:"1"}}});
  assert.equal(existingEdition(request,rows,base).linkUrl,base+"/title/manga/5");
  assert.equal(existingEdition(request,rows.slice(0,1),base),null);
  await assert.rejects(requestCatalogue({listRavenTitleCards:async()=>({titles:[],pageInfo:{hasMore:true}})}));
});

test("bulk downloads and active requests produce separate private, trackable notices",async()=>{
  const vault={listRequests:async()=>[request]};
  const active={titleName:"Other",requestType:"Manhwa",status:"running",pipeline:{phase:"converting"},workingRoot:"private"};
  const result=await annotateWork({results:[m,{title:"Other",type:"Manhwa"},{title:"Other",type:"Manga"}]},vault,async()=>[active],base);
  assert.equal(result.results[0].work.stage,"Awaiting review");
  assert.equal(result.results[0].work.requestId,"77");
  assert.equal(result.results[1].work.stage,"Converting");
  assert.equal(result.results[1].work.requestId,"");
  assert.equal(result.results[2].work,undefined);
  assert.doesNotMatch(JSON.stringify(result),/private|workingRoot|requestedBy/);
  assert.equal(workNotice({matchingTask:{...active,status:"queued"}},base).stage,"Queued");
  assert.equal(workNotice({matchingTask:{...active,pipeline:{phase:"downloading"}},matchingRequest:request},base).stage,"Downloading");
  assert.equal(workNotice({},base),null);
});

test("staff card binds role, website grant, channel, receipt and revision",async()=>{
  const actor="12345678901234567",member={staff:true,mod:false},state={enabled:true,policy:{guild:"g",channels:{requests:"c"}},
    bans:{},members:{[actor]:member},syncedAt:Date.now()};
  const ledger={cards:{"staff-77":{message:"m"}}}, user={adminGrants:{}};
  let approved=0,code;
  const vault={getRequest:async()=>request,getUserByDiscordId:async()=>user,getSetting:async key=>({value:key==="portal.community"?state:ledger})};
  const bridge=createReviewBridge({vault,settings:async()=>({appa:{moderation:{reportChannelId:"room"}}}),approve:async req=>{
    assert.equal(req.body.selectedDownload,undefined);approved++;}});
  const res={status(n){code=n;return this;},json(){}};
  const body={actor,guild:"g",id:"77",revision:2,message:"m",channel:"room",selectedDownload:{titleUrl:"forged"}};
  const check=async changes=>bridge({body:{...body,...changes},params:{action:"approve"}},res);
  await check();assert.equal(code,403);
  member.mod=true;await check();assert.equal(code,403);
  user.adminGrants.requests="write";await check({message:"stale"});assert.equal(code,403);
  await check({revision:1});assert.equal(code,409);
  assert.equal(approved,0);await check();assert.equal(approved,1);
  assert.equal(reviewCard({...request,details:{...request.details,dispatch:{}}}).pending,false);
});
