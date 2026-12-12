/** @file Reading-only reset scope, replay and stale-client fencing. */
import test from "node:test";
import assert from "node:assert/strict";
import {createStore} from "../lib/createStore.mjs";

test("reading reset preserves follows, saved titles, catalogue and durable downloads",async()=>{
  const store=createStore();await store.init();
  await store.setSetting("moon.following.reader",[{titleId:"title"}]);
  await store.setSetting("moon.savedTitles.reader",["saved"]);
  await store.setSetting("moon.reader.bookmarks.reader",[{mediaId:"title"}]);
  await store.setSetting("portal.delivery.receipt",{messageId:"sent"});
  await store.upsertProgress({discordUserId:"reader",mediaId:"title",positionRatio:.5});
  await store.markChapterRead({discordUserId:"reader",mediaId:"title",chapterId:"chapter"});
  await store.upsertJob({jobId:"run",kind:"bulk",ownerService:"scriptarr-raven",status:"paused"});
  const before=await store.previewReadingReset();assert.equal(before.counts.positions,1);
  const result=await store.executeReadingReset({operationId:"reading-reset-test",actorId:"owner"});
  assert.deepEqual(await store.executeReadingReset({operationId:"reading-reset-test"}),result);
  assert.deepEqual((await store.previewReadingReset()).counts,{positions:0,titleStates:0,chapterReads:0,bookmarks:0});
  assert.deepEqual((await store.getSetting("moon.following.reader")).value,[{titleId:"title"}]);
  assert.deepEqual((await store.getSetting("moon.savedTitles.reader")).value,["saved"]);
  assert.equal((await store.getJob("run")).status,"paused");
  assert.equal((await store.getSetting("portal.delivery.receipt")).value.messageId,"sent");
  for(const action of [()=>store.upsertProgress({discordUserId:"reader",mediaId:"title"}),
    ()=>store.markChapterRead({discordUserId:"reader",mediaId:"title",chapterId:"old"}),
    ()=>store.setSetting("moon.reader.bookmarks.reader",[{mediaId:"old"}])]) {
    await assert.rejects(action,{code:"READING_STATE_RESET",status:409});
  }
  await store.upsertProgress({discordUserId:"reader",mediaId:"fresh",positionRatio:.2,readingGeneration:result.generation});
  assert.equal((await store.getProgressByUser("reader")).length,1);
});
