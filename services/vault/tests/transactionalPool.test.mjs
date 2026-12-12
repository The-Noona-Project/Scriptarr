/** @file Composed store writes share a connection and outer commit. */
import test from "node:test";
import assert from "node:assert/strict";
import {transactionalPool} from "../lib/transactionalPool.mjs";
test("nested store operations share one transaction and roll back failures",async()=>{
  const log=[],connection={query:async sql=>log.push(sql),execute:async sql=>log.push(sql),beginTransaction:async()=>log.push("begin"),commit:async()=>log.push("commit"),rollback:async()=>log.push("rollback"),release:()=>log.push("release")};
  const pool=transactionalPool({getConnection:async()=>connection,query:async()=>assert.fail("escaped transaction")});
  await pool.transaction(async()=>{await pool.query("first");await pool.transaction(async()=>pool.query("second"));});
  assert.deepEqual(log,["begin","first","second","commit","release"]);log.length=0;
  await assert.rejects(()=>pool.transaction(async()=>{await pool.query("first");throw new Error("fault");}),/fault/);
  assert.deepEqual(log,["begin","first","rollback","release"]);
});
