/** @file Discord state revision guards, cache refresh and transactional conflicts. */
import test from "node:test";
import assert from "node:assert/strict";
import {createStore} from "../lib/createStore.mjs";
import {commitMysqlPortalState} from "../lib/portalStateCommit.mjs";

test("Discord CAS has exactly one winner and refreshes the cached revision on conflicts", async () => {
  const store = createStore({driver: "memory"}); await store.init();
  await store.setSetting("portal.trivia.state", {rounds: [{id: "legacy"}], scoreEvents: [{xp: 48}]});
  const results = await Promise.all([store.commitPortalState("portal.trivia.state", 0, {rounds: [{id: "first"}]}), store.commitPortalState("portal.trivia.state", 0, {rounds: [{id: "second"}]})]);
  assert.equal(results.filter(r => r.committed).length, 1);
  assert.equal((await store.getSetting("portal.trivia.state")).value.revision, 1);
  assert.equal(results.find(r => !r.committed).setting.value.revision, 1);
  await assert.rejects(store.commitPortalState("portal.discord", 0, {}), /Invalid/);
  await assert.rejects(store.commitPortalState("portal.trivia.state", -1, {}), /Invalid/);
  await store.close?.();
});

test("MySQL CAS locks before reading and rolls back failed writes", async () => {
  const calls = [];
  const connection = {beginTransaction: async () => calls.push("begin"), commit: async () => calls.push("commit"), rollback: async () => calls.push("rollback"), release: () => calls.push("release"),
    async query(sql) {calls.push(sql); if (sql.startsWith("SELECT")) return [[{setting_value: {revision: 4}, updated_at: new Date()}]]; if (sql.startsWith("UPDATE")) throw new Error("fault"); return [{}];}};
  const pool = {getConnection: async () => connection};
  const conflict = await commitMysqlPortalState(pool, "portal.trivia.state", 3, {});
  assert.equal(conflict.committed, false); assert.ok(calls.some(c => c.includes("FOR UPDATE"))); assert.equal(calls.includes("commit"), true);
  calls.length = 0;
  await assert.rejects(commitMysqlPortalState(pool, "portal.trivia.state", 4, {}), /fault/);
  assert.deepEqual(calls.slice(-2), ["rollback", "release"]);
});
