/** @file Public dashboard projections never disclose source, staff notes, or participant identities. */
import test from "node:test";
import assert from "node:assert/strict";
import {readerRequestCard} from "../lib/readerTrackingRoutes.mjs";

test("request stages distinguish downloaded and complete reader-ready chapters",()=>{
  const request={id:1,requestedBy:"1",title:"Book",status:"downloading",requestType:"Manga",notes:"Owner notes",details:{privateNotes:"secret",selectedDownload:{titleUrl:"https://source.invalid"},waitlist:[{discordUserId:"2",preferences:{followWhenReady:true}}]}};
  const card={id:"book",title:"Book",chaptersDownloaded:30,chapterCount:40,ingestedChapterCount:12,ingestStatus:"running"};
  const view=readerRequestCard(request,"2",{status:"running",titleId:"book",percent:98},card);
  assert.equal(view.stage,"Preparing pages");assert.equal(view.progress.ready,12);assert.equal(view.progress.downloaded,30);
  assert.equal(view.canCancel,false);assert.equal(view.notes,"");assert.equal(view.followWhenReady,true);
  assert.equal(JSON.stringify(view).includes("source.invalid"),false);assert.equal(JSON.stringify(view).includes("secret"),false);
  assert.equal(readerRequestCard({...request,status:"completed"},"1",null,{...card,ingestedChapterCount:0}).stage,"Preparing pages");
  assert.equal(readerRequestCard({...request,status:"completed"},"1",null,{...card,chaptersDownloaded:40,ingestedChapterCount:40,ingestStatus:"ready"}).stage,"Ready");
  assert.equal(readerRequestCard(request,"1",{status:"failed",percent:100},card).progress.percent,null);
  assert.equal(readerRequestCard(request,"1",{status:"failed"},card).stage,"Needs attention");
});

test("request cards use the actual queue phase and expose safe repair information",()=>{
  const request={id:7,requestedBy:"1",title:"Test",status:"downloading"};
  const project=(phase,status="running",extra={})=>readerRequestCard(request,"1",{percent:98,status,details:{phase,expectedChapterCount:12,...extra}});
  assert.equal(project("awaiting-conversion").stage,"Waiting for conversion");
  assert.equal(project("converting").stage,"Converting");
  assert.equal(project("verifying").stage,"Verifying");
  assert.equal(project("downloading").progress.downloaded,null);
  assert.equal(project("downloading","running",{verifiedDownloads:6}).progress.downloaded,6);
  const bad={repairChapter:"36",failureCode:"source_invalid_image",message:"http://private",pageNumber:15};
  const card=project("downloading","failed",bad);
  assert.equal(card.stage,"Needs repair");assert.equal(card.repairChapter,"36");
  assert.doesNotMatch(JSON.stringify(card),/private|pageNumber|source_invalid_image/);
  assert.equal(project("downloading","failed",{...bad,repairChapter:"private"}).repairChapter,null);
  assert.equal(project("converting","queued",bad).stage,"Queued");
  assert.equal(project("downloading","running",bad).repairChapter,null);
  assert.equal(readerRequestCard({...request,status:"completed"},"1",null,{chapterCount:12,chaptersDownloaded:12,ingestedChapterCount:11,ingestStatus:"ready"}).stage,"Preparing pages");
});
