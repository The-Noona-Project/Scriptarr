/** @file Explicitly isolated SQL regression for request participation and first-ready updates. */
import test from "node:test";
import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {fileURLToPath} from "node:url";
test("MySQL reader tracking survives replay and preserves content",{skip:!process.env.SCRIPTARR_TEST_MYSQL_URL,timeout:120000},async()=>{
  const {stdout}=await promisify(execFile)(process.execPath,[fileURLToPath(new URL("./support/mysqlReaderTrackingProof.mjs",import.meta.url))],{env:process.env,timeout:110000});
  assert.equal(JSON.parse(stdout.trim()).passed,true);
});
