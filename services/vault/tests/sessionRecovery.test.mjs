/** @file Session reads coalesce without weakening expiry or mutation invalidation. */
import test from "node:test";
import assert from "node:assert/strict";
import {createCachedStore} from "../lib/createCachedStore.mjs";
import {createStore} from "../lib/createStore.mjs";

test("concurrent cold sessions share one read and expire at the authoritative session deadline", async () => {
  let now = 0, reads = 0;
  const store = createCachedStore({sessionTtlMs: 50,
    async getSession() {reads++; await new Promise(resolve => setTimeout(resolve, 5)); return now < 50 ? {createdAt: new Date(0).toISOString(), discordUserId: "a"} : null;},
    async getUserByDiscordId() {return {discordUserId: "a"};}
  }, {ttlMs: 10000, now: () => now});
  assert.ok((await Promise.all(Array.from({length: 20}, () => store.getUserForSession("session")))).every(x => x.discordUserId === "a"));
  assert.equal(reads, 1); now = 60;
  assert.equal(await store.getUserForSession("session"), null); assert.equal(reads, 2);
});

test("logout fences pending session reads so they cannot repopulate a revoked session", async () => {
  let release, revoked = false;
  const store = createCachedStore({sessionTtlMs: 10000,
    async getSession() {if (revoked) return null; return new Promise(resolve => {release = () => resolve({createdAt: new Date().toISOString(), discordUserId: "a"});});},
    async getUserByDiscordId() {return {discordUserId: "a"};},
    async clearSession() {revoked = true; return {};}
  });
  const old = store.getUserForSession("session");
  while (!release) await new Promise(resolve => setTimeout(resolve, 0));
  await store.clearSession("session"); release(); await old;
  assert.equal(await store.getUserForSession("session"), null);
});

test("point reads are job scoped and batch filtering leaves discovery records intact", async () => {
  const store = createStore({driver: "memory"}); await store.init();
  await store.upsertJobTask("run", {taskId: "batch", taskKey: "bulk-batch", status: "running"});
  await store.upsertJobTask("run", {taskId: "plan", taskKey: "bulk-title-plan", status: "planned"});
  assert.equal((await store.getJobTask("run", "batch")).status, "running");
  assert.equal(await store.getJobTask("other-run", "batch"), null);
  assert.equal((await store.listJobTasks({jobId: "run", taskKey: "bulk-batch"})).length, 1);
  assert.equal((await store.listJobTasks({jobId: "run"})).length, 2);
  await store.upsertJobTask("run", {taskId: "batch", status: "completed"});
  assert.equal((await store.getJobTask("run", "batch")).status, "completed");
});

test("permission changes invalidate cached session users without extending the session", async () => {
  let role = "owner", reads = 0;
  const store = createCachedStore({sessionTtlMs: 10000,
    async getSession() {return {createdAt: new Date().toISOString(), discordUserId: "a"};},
    async getUserByDiscordId() {reads++; return {discordUserId: "a", role};},
    async assignUserGroups() {role = "member"; return {discordUserId: "a", role};}
  });
  assert.equal((await store.getUserForSession("session")).role, "owner");
  await store.assignUserGroups("a", []);
  assert.equal((await store.getUserForSession("session")).role, "member");
  assert.equal(reads, 2);
});
