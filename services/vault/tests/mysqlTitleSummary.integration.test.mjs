/** @file MySQL summary regression, gated to an explicit isolated database URL. */
import test from "node:test";
import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {fileURLToPath} from "node:url";

test("MySQL summaries preserve ready counts, compact payloads and checkpoint cache invalidation", {
  skip:!process.env.SCRIPTARR_TEST_MYSQL_URL,timeout:120000
}, async () => {
  const {stdout}=await promisify(execFile)(process.execPath,[fileURLToPath(new URL("./support/mysqlTitleSummaryProof.mjs",import.meta.url))],
    {env:process.env,timeout:110000,maxBuffer:1024*1024});
  assert.equal(JSON.parse(stdout.trim()).passed,true);
});
