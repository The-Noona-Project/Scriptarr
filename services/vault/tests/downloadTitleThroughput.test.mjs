/** @file Completed-title pace survives local history pruning and excludes ambiguous timestamps. */
import test from "node:test";
import assert from "node:assert/strict";
import {createStore} from "../lib/createStore.mjs";
import {summarizeDownloadTitles} from "../lib/downloadTitleThroughput.mjs";

test("six-hour and daily rates use final durable completions, including more than 200 titles", async () => {
  const store = createStore(); await store.init();
  const completedAt = new Date(Date.now() - 3600000).toISOString();
  for (let n = 0; n < 250; n++) await store.upsertRavenDownloadTask({taskId: `task-${n}`, titleName: `Title ${n}`, status: "completed", details: {completedAt}});
  await store.upsertRavenDownloadTask({taskId: "still-converting", status: "running", details: {completedAt}});
  await store.upsertRavenDownloadTask({taskId: "child-ingest", status: "completed", providerId: "raven-ingest", details: {completedAt}});
  await store.upsertRavenDownloadTask({taskId: "child-kind", status: "completed", details: {kind: "library-ingest", completedAt}});
  await store.upsertRavenDownloadTask({taskId: "chapter-repair", status: "completed", details: {chapterRepair: {chapterIds: ["one"]}, completedAt}});
  const result = await store.downloadTitleThroughput();
  assert.deepEqual(result.windows.map(w => w.titles), [250, 250]);
  assert.deepEqual(result.windows.map(w => w.titlesPerDay), [1000, 250]);
});

test("timestamp boundaries and missing evidence are explicit instead of fabricated", () => {
  const now = Date.now(), ago = hours => new Date(now - hours * 3600000).toISOString();
  const result = summarizeDownloadTitles([{completedAt: ago(1)}, {completedAt: ago(8)}, {completedAt: ago(25)}, {}, {completedAt: ago(-1)}], now);
  assert.deepEqual(result.windows.map(w => w.titles), [1, 2]); assert.equal(result.unknownCompletionTimes, 1);
});
