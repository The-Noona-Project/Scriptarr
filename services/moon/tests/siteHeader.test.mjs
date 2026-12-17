import test from "node:test";
import assert from "node:assert/strict";
import {activeSection, cardUrl, createPreviewLoader, currentType, resultsHref} from "../apps/shared/headerModel.js";

test("header recognizes title, compatibility and admin routes, including filter-only changes", () => {
  assert.equal(activeSection("/title/manhwa/123"), "library");
  assert.equal(activeSection("/admin/library"), "admin");
  assert.equal(activeSection("/browse"), "library");
  assert.equal(activeSection("/myrequests"), "requests");
  assert.equal(currentType("/library", "?type=manhwa"), "manhwa");
  assert.equal(currentType("/library", "?type=oel"), "oel");
  assert.equal(currentType("/title/manhua/123", ""), "manhua");
});

test("search is global, bounded, and safely encodes typed filters", () => {
  assert.equal(resultsHref("  abc&type=manga  "), "/library?q=abc%26type%3Dmanga");
  assert.equal(cardUrl("a & b"), "/api/moon-v3/user/library?view=card&pageSize=5&q=a%20%26%20b");
});

test("recent covers and counts share one on-demand read, expire and stay local to a user", async t => {
  t.mock.timers.enable({apis:["Date"], now:12345});
  let reads = 0;
  const request = async url => {
    reads++;
    assert.equal(url, "/api/moon-v3/user/library?view=card&pageSize=3&sort=recent");
    return {ok:true, payload:{titles:[1,2,3,4].map(i=>({id:String(i)})), counts:{byType:{manga:300,oel:3}},
      pageInfo:{cursor:"0",total:303,hasMore:true,nextCursor:"4"}}};
  };
  const first = createPreviewLoader(request);
  assert.equal(reads, 0);
  const [a,b] = await Promise.all([first(),first()]);
  assert.equal(a,b);
  assert.equal(a.titles.length,3);
  assert.equal(a.types[0].count,300);
  t.mock.timers.tick(59999);
  await first();
  assert.equal(reads,1);
  await createPreviewLoader(request)();
  t.mock.timers.tick(1);
  await first();
  assert.equal(reads,3);
});

test("denied and malformed previews are never rendered or cached", async () => {
  let attempts = 0;
  const load = createPreviewLoader(async () => ({ok: ++attempts > 1,payload:{titles:[]}}));
  await assert.rejects(load);
  await assert.rejects(load);
  assert.equal(attempts,2);
});
