/** @file Readiness regression on a fresh disposable MySQL schema; never accepts a production database. */
import mysql from "mysql2/promise";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {createStore} from "../../lib/createStore.mjs";

const url=new URL(process.env.SCRIPTARR_TEST_MYSQL_URL);
if(!/^library_qa_/.test(url.pathname.slice(1)))throw new Error("An explicitly isolated library_qa database URL is required.");
const database="library_qa_summary_"+randomUUID().replaceAll("-","");
const config={host:url.hostname,port:Number(url.port||3306),user:decodeURIComponent(url.username),password:decodeURIComponent(url.password)};
const sql=mysql.createPool({...config,connectionLimit:1});
let created=false;
try {
  await sql.query(`CREATE DATABASE \`${database}\``);created=true;
  const store=createStore({driver:"mysql",mysql:{...config,database}});await store.init();
  const data=mysql.createPool({...config,database,connectionLimit:1});
  try {
    const chapter=(id,status="ready",extra={})=>({id,label:id,chapterNumber:id.split("-").at(-1),available:true,
      pageCount:2,ingestStatus:status,ingestRevision:"webp-0123456789abcdef",ingestedPageCount:2,
      sourcePageCount:2,expectedSegmentCount:3,ingestedSegmentCount:3,segmentsReady:true,...extra});
    const cases=[
      {id:"summary-ready",chapters:[chapter("ready-1"),chapter("ready-2")],ready:2,status:"ready"},
      {id:"summary-mixed",chapters:[chapter("mixed-1"),chapter("mixed-2","pending"),chapter("mixed-3","failed")],ready:1,status:"failed"},
      {id:"summary-running",chapters:[chapter("running-1"),chapter("running-2","running")],ready:1,status:"running"},
      {id:"summary-incomplete",chapters:[chapter("incomplete-1","ready",{ingestedSegmentCount:2})],ready:0,status:"pending"},
      {id:"summary-legacy",chapters:[chapter("legacy-1","ready",{ingestRevision:"avif-0123456789abcdef"})],ready:1,status:"ready"},
      {id:"summary-empty",chapters:[],ready:0,status:"pending"}
    ];
    for(const item of cases){
      await store.upsertRavenTitle({id:item.id,title:item.id,mediaType:"manga",libraryTypeSlug:"manga"});
      await store.replaceRavenChapters(item.id,item.chapters);
      // Seed the aggregate saved by the real coordinator's publication checkpoint. No production data is used.
      await data.query("UPDATE raven_titles SET ingest_status=?,ingested_chapter_count=?,chapter_count=?,chapters_downloaded=? WHERE title_id=?",
        [item.status,item.ready,item.chapters.length,item.chapters.length,item.id]);
      store.clearCache();
      const before=await store.getRavenTitle(item.id),summary=await store.getRavenTitleSummary(item.id),cards=await store.listRavenTitleCards({ids:item.id});
      assert.equal(summary.title.ingestedChapterCount,item.ready,item.id+" summary count");
      assert.equal(summary.title.ingestStatus,item.status,item.id+" summary status");
      assert.equal(summary.title.ingestedChapterCount,before.ingestedChapterCount);
      assert.equal(summary.title.ingestedChapterCount,cards.titles[0].ingestedChapterCount);
      assert.equal(summary.title.userState.totalAvailableChapters,item.ready);
      for(const key of ["chapters","workingRoot","downloadRoot"])assert.equal(Object.hasOwn(summary.title,key),false);
      assert.deepEqual((await store.getRavenTitle(item.id)).chapters,before.chapters,"Summary reads must not mutate chapters");
    }
    assert.equal(await store.getRavenTitleSummary("summary-does-not-exist"),null);
    const id="summary-ready";
    assert.equal((await store.getRavenTitleSummary(id,{discordUserId:"summary-reader"})).title.ingestedChapterCount,2);
    await store.upsertRavenChapter(id,chapter("ready-2","failed"));
    for(const options of [{},{discordUserId:"summary-reader"}]){
      const summary=await store.getRavenTitleSummary(id,options);
      assert.equal(summary.title.ingestedChapterCount,1);assert.equal(summary.title.ingestStatus,"failed");
    }
  }finally{await data.end();}
  console.log(JSON.stringify({passed:true,cases:6,summaryFullCardParity:true,chapterRowsPreserved:true,cacheInvalidation:true}));
}catch(error){console.error(error.message);process.exitCode=1;}
finally{if(created)await sql.query(`DROP DATABASE \`${database}\``);await sql.end();}
// The service's long-lived pool is deliberately process-scoped, matching other isolated proofs.
process.exit(process.exitCode||0);
