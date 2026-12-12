/** @file Isolated MySQL transaction/epoch proof; never accepts a production database name. */
import mysql from "mysql2/promise";
import assert from "node:assert/strict";
import {createStore} from "../../lib/createStore.mjs";

const url=new URL(process.env.SCRIPTARR_TEST_MYSQL_URL);
if(!/^library_qa_/.test(url.pathname.slice(1)))throw new Error("An explicitly isolated library_qa database is required.");
const config={driver:"mysql",mysql:{host:url.hostname,port:Number(url.port),user:decodeURIComponent(url.username),password:decodeURIComponent(url.password),database:url.pathname.slice(1)}};
const store=createStore(config),sql=mysql.createPool({...config.mysql,connectionLimit:1});
const progress=generation=>({discordUserId:"reader",mediaId:"title",chapterLabel:"Chapter 1",positionRatio:.5,readingGeneration:generation});
const checkpoint=sequence=>({sequence,task:{taskId:"owned",jobId:"owned",titleName:"Title",titleUrl:"https://example.invalid/title",requestType:"manga",requestedBy:"owner",status:"running",
  details:{bulkRunId:"run",bulkBatchId:"batch",bulkPlanId:"plan",checkpointSequence:sequence,selectedDownload:{chapterNumbers:["1"]}}},
  job:{jobId:"owned",kind:"download",ownerService:"scriptarr-raven",status:"running"},jobTask:{jobId:"owned",taskId:"owned-task",status:"running"}});
try {
  await store.init();
  await store.setSetting("moon.following.reader",[{titleId:"title"}]);await store.setSetting("moon.savedTitles.reader",["saved"]);
  await store.setSetting("portal.notification.receipt",{messageId:"sent"});
  await store.upsertProgress(progress("0"));await store.markChapterRead({...progress("0"),chapterId:"chapter"});
  await store.setSetting("moon.reader.bookmarks.reader",[{titleId:"title"}]);
  const reset=await store.executeReadingReset({operationId:"mysql-reading-reset"});
  assert.deepEqual(await store.executeReadingReset({operationId:"mysql-reading-reset"}),reset);
  assert.equal(await store.getReadingGeneration(),reset.generation);
  for(const action of [()=>store.upsertProgress(progress("0")),()=>store.markChapterRead({...progress("0"),chapterId:"old"}),
    ()=>store.setSetting("moon.reader.bookmarks.reader",[{titleId:"old"}],{readingGeneration:"0"})])await assert.rejects(action,{code:"READING_STATE_RESET"});
  assert.deepEqual((await store.getSetting("moon.following.reader")).value,[{titleId:"title"}]);
  assert.deepEqual((await store.getSetting("moon.savedTitles.reader")).value,["saved"]);
  assert.equal((await store.getSetting("portal.notification.receipt")).value.messageId,"sent");
  await store.upsertProgress(progress(reset.generation));await store.markChapterRead({...progress(reset.generation),chapterId:"chapter"});
  const before=await store.previewReadingReset();
  await sql.query("CREATE TRIGGER qa_fail_reset BEFORE DELETE ON media_chapter_reads FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='isolated reset fault'");
  try {await assert.rejects(()=>store.executeReadingReset({operationId:"mysql-reset-fault"}),/isolated reset fault/);}
  finally{await sql.query("DROP TRIGGER qa_fail_reset");}
  assert.deepEqual(await store.previewReadingReset(),before);
  assert.equal(await store.getSetting("moon.reader.reset.mysql-reset-fault"),null);
  await store.upsertJob({jobId:"run",kind:"bulk",ownerService:"scriptarr-raven",status:"running"});
  await sql.query("CREATE TRIGGER qa_fail_checkpoint BEFORE INSERT ON vault_job_tasks FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='isolated checkpoint fault'");
  try{await assert.rejects(()=>store.checkpointOwnedDownload(checkpoint(1)),/isolated checkpoint fault/);}
  finally{await sql.query("DROP TRIGGER qa_fail_checkpoint");}
  assert.equal(await store.getJob("owned"),null);assert.deepEqual(await store.listRavenDownloadTasks({taskId:"owned"}),[]);
  const first=checkpoint(1),receipt=await store.checkpointOwnedDownload(first);
  assert.deepEqual(await store.checkpointOwnedDownload(first),receipt);
  const bound=checkpoint(2);bound.task.details.selectedDownload.expectedChapters=[{chapterNumber:"1",url:"https://example.invalid/chapter/1"}];
  await store.checkpointOwnedDownload(bound);
  const changed=structuredClone(bound);changed.sequence=3;changed.task.details.checkpointSequence=3;changed.task.details.selectedDownload.expectedChapters[0].chapterNumber="2";
  await assert.rejects(()=>store.checkpointOwnedDownload(changed),{code:"CHECKPOINT_CONFLICT"});
  await assert.rejects(()=>store.checkpointOwnedDownload(first),{code:"CHECKPOINT_CONFLICT"});
  await Promise.all(["parallel-a","parallel-b"].map(async id=>{
    for(let sequence=1;sequence<=10;sequence++) {
      const body=checkpoint(sequence);body.task.taskId=id;body.task.jobId=id;body.job.jobId=id;body.jobTask.jobId=id;body.jobTask.taskId=id+"-task";
      assert.equal((await store.checkpointOwnedDownload(body)).committed,true);
    }
  }));
  await store.upsertJob({jobId:"run",kind:"bulk",ownerService:"scriptarr-raven",status:"cancelled"});
  const late=structuredClone(bound);late.sequence=3;late.task.details.checkpointSequence=3;
  await assert.rejects(()=>store.checkpointOwnedDownload(late),{code:"CHECKPOINT_CONFLICT"});
  await Promise.allSettled([store.executeReadingReset({operationId:"mysql-race-reset"}),store.upsertProgress(progress(reset.generation))]);
  assert.equal((await store.getProgressByUser("reader")).length,0);
  const result={passed:true,resetScope:true,resetRollback:true,staleWritesRejected:true,concurrentResetFenced:true,
    concurrentCheckpoints:true,checkpointRollback:true,lostAcknowledgementReplay:true,expectedChaptersBoundOnce:true,staleCheckpointRejected:true,cancelFence:true};
  console.log(JSON.stringify(result));
}finally{await sql.end();}
process.exit(0);
