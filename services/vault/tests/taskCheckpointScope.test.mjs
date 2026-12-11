/** @file Download checkpoint reads stay scoped and invalidate pending or cached snapshots. */
import test from "node:test";
import assert from "node:assert/strict";
import {createStore} from "../lib/createStore.mjs";
import {createCachedStore} from "../lib/createCachedStore.mjs";

test("exact download-task reads isolate history and writes invalidate cached and pending results", async () => {
  const base = createStore({driver: "memory"}); await base.init();
  for (let i = 0; i < 220; i++) await base.upsertRavenDownloadTask({taskId: `task-${i}`, status: "completed"});
  let reads = 0;
  const original = base.listRavenDownloadTasks.bind(base);
  base.listRavenDownloadTasks = async filters => {reads++; return original(filters);};
  const store = createCachedStore(base);
  assert.deepEqual((await store.listRavenDownloadTasks({taskId: "task-1"})).map(x => x.taskId), ["task-1"]);
  assert.deepEqual(await store.listRavenDownloadTasks({taskId: "absent"}), []);
  assert.equal((await store.listRavenDownloadTasks()).length, 220);
  await store.listRavenDownloadTasks({taskId: "task-1"}); assert.equal(reads, 3);
  await store.upsertRavenDownloadTask({taskId: "task-1", status: "running"});
  assert.equal((await store.listRavenDownloadTasks({taskId: "task-1"}))[0].status, "running");
  assert.equal((await store.listRavenDownloadTasks()).length, 220);
  await store.deleteRavenDownloadTask("task-1");
  assert.deepEqual(await store.listRavenDownloadTasks({taskId: "task-1"}), []);
  assert.equal((await store.listRavenDownloadTasks()).length, 219);

  let release;
  base.listRavenDownloadTasks = async () => new Promise(resolve => {release = () => resolve([{taskId: "pending", status: "old"}]);});
  const pending = store.listRavenDownloadTasks({taskId: "pending"});
  while (!release) await new Promise(resolve => setTimeout(resolve, 0));
  await store.upsertRavenDownloadTask({taskId: "pending", status: "new"});
  base.listRavenDownloadTasks = original; release(); await pending;
  assert.equal((await store.listRavenDownloadTasks({taskId: "pending"}))[0].status, "new");
});
