/** @file Run transaction/epoch regressions only against an explicitly isolated test database. */
import test from "node:test";
import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {fileURLToPath} from "node:url";
test("MySQL reading reset and owned checkpoints are transactional and fenced",{skip:!process.env.SCRIPTARR_TEST_MYSQL_URL,timeout:120000},async()=>{
  const {stdout}=await promisify(execFile)(process.execPath,[fileURLToPath(new URL("./support/mysqlReadingReliabilityProof.mjs",import.meta.url))],{env:process.env,timeout:110000});
  assert.equal(JSON.parse(stdout.trim()).passed,true);
});
