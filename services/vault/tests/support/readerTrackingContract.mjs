/** @file Shared reader tracking storage contract for memory and isolated MySQL. */
import assert from "node:assert/strict";
const chapter=id=>({id,chapterNumber:id,label:`Chapter ${id}`,pageCount:2,available:true,ingestStatus:"ready",ingestRevision:"webp-0123456789abcdef",ingestedPageCount:2,sourcePageCount:2,expectedSegmentCount:3,ingestedSegmentCount:3,segmentsReady:true});

/** Exercise the same public store contract against memory and isolated MySQL. */
export const proveReaderTracking = async store => {
  await store.upsertDiscordUser({discordUserId:"1",username:"Owner"});
  await store.upsertDiscordUser({discordUserId:"2",username:"Reader"});
  await store.upsertRavenTitle({id:"tracked-book",title:"Tracked book",mediaType:"manga",libraryTypeSlug:"manga"});
  const request=await store.createRequest({source:"moon",title:"Tracked book",requestedBy:"1",requestType:"Manga",details:{readerPreferences:{generation:"initial",followWhenReady:true},privateNotes:"private"}});
  await store.upsertRavenDownloadTask({taskId:"track-1",titleName:"Tracked book",status:"running",details:{
    pipeline:{phase:"awaiting-conversion",workerId:"private",downloadCompletedAt:"2026-12-14T10:00:00Z"},
    verifiedDownloads:12,imageRepair:{chapterNumber:"36",pageNumber:15},selectedDownload:{expectedChapters:[{}],token:"private"}}});
  const [task]=await store.readerRequestTasks(["track-1"]);
  assert.equal(task.details.phase,"awaiting-conversion");
  assert.equal(Number(task.details.verifiedDownloads),12);
  assert.equal(task.details.repairChapter,"36");
  assert.equal(JSON.stringify(task).includes("private"),false);
  const before=await store.listReaderRequests("2",{});assert.equal(before.requests.length,0);
  await Promise.all([1,2].map(()=>store.readerRequestAction("2",request.id,{action:"track",requestId:"same-action"})));
  const joined=await store.getRequest(request.id);assert.equal(joined.details.waitlist.length,1);
  assert.equal(joined.details.waitlist[0].preferences.followWhenReady,true);
  assert.equal((await store.listReaderRequests("2",{})).requests.length,1);
  await assert.rejects(store.readerRequestAction("2",request.id,{action:"preferences",followWhenReady:false,requestId:"same-action"}),/different options/);
  await store.readerRequestAction("2",request.id,{action:"untrack"});
  await store.readerRequestAction("2",request.id,{action:"track",requestId:"same-action"});
  assert.equal((await store.listReaderRequests("2",{})).requests.length,0,"replayed old tracking must not override a later untrack");
  await store.readerRequestAction("2",request.id,{action:"track",followWhenReady:false,requestId:"new-action"});
  assert.equal((await store.getRequest(request.id)).details.waitlist[0].preferences.followWhenReady,false);
  await assert.rejects(store.readerRequestAction("1",request.id,{action:"untrack"}),/cancellation/);
  await store.updateRequest(request.id,{status:"completed",detailsMerge:{titleId:"tracked-book"}});
  assert.equal((await store.listReaderRequests("2",{tab:"completed"})).requests.length,1);
  assert.equal((await store.listAutoFollowRequests()).length,1);
  await store.setSetting("moon.following.2",[{titleId:"tracked-book",title:"Old name",libraryTypeSlug:"manga"}]);
  await store.setSetting("moon.savedTitles.2",[{titleId:"tracked-book",title:"Tracked book",libraryTypeSlug:"manga"}]);
  await store.upsertRavenChapter("tracked-book",chapter("1"));
  await store.ensureReaderSeen("2","tracked-book",{reset:true});
  await store.upsertRavenChapter("tracked-book",chapter("2"));
  let updates=await store.readerUpdates("2",["tracked-book"]);assert.deepEqual(updates.map(r=>r.chapterId),["2"]);
  const snapshot=updates[0].sequence;
  await store.upsertRavenChapter("tracked-book",{...chapter("2"),ingestRevision:"webp-abcdef0123456789"});
  assert.equal((await store.readerUpdates("2",["tracked-book"])).length,1,"rebuild cannot create a new update");
  await store.upsertRavenChapter("tracked-book",chapter("3"));
  await store.markReaderUpdatesSeen("2",[{titleId:"tracked-book",sequence:snapshot}]);
  updates=await store.readerUpdates("2",["tracked-book"]);assert.deepEqual(updates.map(r=>r.chapterId),["3"],"new chapters survive marking an earlier snapshot seen");
  const chaptersBefore=JSON.stringify((await store.getRavenTitle("tracked-book")).chapters);
  await store.markReaderUpdatesSeen("2",[{titleId:"tracked-book",sequence:updates[0].sequence}]);
  assert.equal((await store.readerShelf("2",{tab:"updates"})).entries.length,0);
  assert.equal((await store.readerShelf("2",{tab:"following",q:"Tracked"})).entries.length,1);
  assert.equal((await store.readerShelf("2",{tab:"saved",type:"manga"})).entries.length,1);
  assert.equal(JSON.stringify((await store.getRavenTitle("tracked-book")).chapters),chaptersBefore);
  assert.equal((await store.getProgressByUser("2")).length,0);
  await assert.rejects(store.markReaderUpdatesSeen("2",[{titleId:"tracked-book",sequence:99999}]),/not available/);
  await store.upsertRavenChapter("tracked-book",{...chapter("4"),ingestedSegmentCount:1});
  assert.equal((await store.readerUpdates("2",["tracked-book"])).length,0,"incomplete segments cannot announce readiness");
  for(let n=10;n<70;n++)await store.upsertRavenChapter("tracked-book",chapter(String(n)));
  const many=await store.readerUpdates("2",["tracked-book"]);
  assert.equal(many.length,50);assert.equal(many[0].totalCount,60);
  await store.markReaderUpdatesSeen("2",[{titleId:"tracked-book",sequence:many[0].snapshotSequence}]);
  assert.equal((await store.readerUpdates("2",["tracked-book"])).length,0);
};
