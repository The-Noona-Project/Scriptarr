/** @file Private activity and staff-note revision boundaries. */
import test from "node:test";
import assert from "node:assert/strict";
import {profileActivity} from "../lib/profileActivity.mjs";
import {preparePortalStateCommit} from "../lib/portalStateCommit.mjs";

test("activity scopes history to one user, bounds the page and zero fills the chart", async () => {
  const chapterReads = Array.from({length: 23}, (_, i) => ({
    mediaId: String(i % 2),
    chapterId: String(i),
    readAt: "2026-12-16T12:00:00Z",
  }));
  chapterReads.push({mediaId: "older", readAt: "2026-12-10T23:59:59Z"});
  const store = {
    getReadStateByUser: async (id) => {
      assert.equal(id, "reader");
      return {chapterReads};
    },
  };
  const result = await profileActivity({store}, "reader", {days: 7, page: 2}, Date.parse("2026-12-17T03:00:00Z"));
  assert.equal(result.entries.length, 3);
  assert.equal(result.series[5].count, 23);
  assert.equal(result.series[6].count, 0);
  assert.deepEqual(result.counts, {chapters: 23, titles: 2, activeDays: 1});
});

test("a stale note cannot overwrite another review, and arbitrary setting keys fail", () => {
  const key = "request-review.request-1";
  const {setting} = preparePortalStateCommit(key, 0, {note: "edition check"}, null);
  assert.equal(preparePortalStateCommit(key, 0, {note: "other"}, setting).committed, false);
  assert.throws(() => preparePortalStateCommit("request-review.../other", 0, {}, null));
});
